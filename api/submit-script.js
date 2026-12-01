// Vercel serverless function: POST /api/submit-script
// Accepts a script upload only from a logged-in Supabase user (no captcha).
// The script is saved as "pending" and appears publicly after you approve it in Supabase.
//
// Environment variables (Vercel > Project > Settings > Environment Variables):
//   SUPABASE_URL                e.g. https://xxxx.supabase.co
//   SUPABASE_PUBLISHABLE_KEY    your publishable key (sb_publishable_...)
//   SUPABASE_SERVICE_ROLE_KEY   SECRET. Only ever stored here, never in the website code or in chat.
//   ALLOWED_ORIGIN              (optional) https://scriptercrazy-web.github.io
//   DISCORD_CLIENT_ID           (optional) when set, uploads need a verified Discord (see api/scripts.js, fn=discord)
//   DISCORD_MIN_AGE_DAYS        (optional) minimum Discord account age, same value as in api/scripts.js
const MAX_PER_HOUR = 5;

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', process.env.ALLOWED_ORIGIN || '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  // when ALLOWED_ORIGIN is set, only our own website may call this
  const allowed = process.env.ALLOWED_ORIGIN;
  if (allowed && req.headers.origin && req.headers.origin !== allowed) return res.status(403).json({ error: 'Forbidden' });
  if (Number(req.headers['content-length'] || 0) > 200000) return res.status(413).json({ error: 'Request too large' });

  const { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, SUPABASE_SERVICE_ROLE_KEY } = process.env;
  if (!SUPABASE_URL || !SUPABASE_PUBLISHABLE_KEY || !SUPABASE_SERVICE_ROLE_KEY) {
    return res.status(500).json({ error: 'Server not configured' });
  }

  // 1) must be logged in
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token) return res.status(401).json({ error: 'Please log in first.' });
  let user;
  try {
    const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { Authorization: `Bearer ${token}`, apikey: SUPABASE_PUBLISHABLE_KEY } });
    if (!r.ok) return res.status(401).json({ error: 'Session expired. Please log in again.' });
    user = await r.json();
  } catch { return res.status(502).json({ error: 'Could not verify login.' }); }
  if (!user || !user.id) return res.status(401).json({ error: 'Please log in first.' });
  if (!user.email_confirmed_at) return res.status(403).json({ error: 'Please confirm your email before uploading.' });

  // 2) validate input
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
  body = body || {};
  const str = (v) => (typeof v === 'string' ? v.trim() : '');
  const name = str(body.name), info = str(body.info), description = str(body.description), script = str(body.script);
  const author = str(body.author).slice(0, 30) || 'Anonymous';
  // optional cover image: only a file this user uploaded to our own public storage bucket is accepted
  let coverUrl = null;
  const cover = str(body.cover);
  if (cover) {
    const prefix = `${SUPABASE_URL}/storage/v1/object/public/script-covers/${user.id}/`;
    if (cover.length <= 300 && cover.startsWith(prefix) && /^[A-Za-z0-9_.\-]+$/.test(cover.slice(prefix.length))) coverUrl = cover;
  }
  if (name.length < 3 || name.length > 80) return res.status(400).json({ error: 'Name must be 3-80 characters.' });
  if (info.length < 1 || info.length > 120) return res.status(400).json({ error: 'Information must be 1-120 characters.' });
  if (description.length > 1000) return res.status(400).json({ error: 'Description is too long (max 1000).' });
  if (script.length < 1 || script.length > 50000) return res.status(400).json({ error: 'Script must be 1-50000 characters.' });

  const sbHeaders = { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json' };

  // 3) Discord gate: only active when DISCORD_CLIENT_ID is set. The account must be linked, the Discord email
  //    verified and the user must be in our server (checked when linking, see api/scripts.js fn=discord).
  if (process.env.DISCORD_CLIENT_ID) {
    let okDiscord = false;
    try {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/discord_links?user_id=eq.${user.id}&select=email_verified,in_guild,account_created`, { headers: sbHeaders });
      if (!r.ok) return res.status(502).json({ error: 'Could not verify your Discord. Try again later.' });
      const row = (await r.json())[0];
      const minAge = Math.max(0, Number(process.env.DISCORD_MIN_AGE_DAYS) || 0);
      okDiscord = !!(row && row.email_verified && row.in_guild &&
        (!minAge || (row.account_created && Date.now() - new Date(row.account_created).getTime() >= minAge * 864e5)));
    } catch { return res.status(502).json({ error: 'Could not verify your Discord. Try again later.' }); }
    if (!okDiscord) return res.status(403).json({ error: 'Verify your Discord first: link your account and join our server.', code: 'discord' });
  }

  // 4) rate limit per user
  try {
    const since = new Date(Date.now() - 3600e3).toISOString();
    const r = await fetch(`${SUPABASE_URL}/rest/v1/user_scripts?user_id=eq.${user.id}&created_at=gte.${encodeURIComponent(since)}&select=id&limit=${MAX_PER_HOUR}`, { headers: sbHeaders });
    const rows = r.ok ? await r.json() : [];
    if (rows.length >= MAX_PER_HOUR) return res.status(429).json({ error: 'Too many uploads. Try again in an hour.' });
  } catch { /* if the check fails, continue */ }

  // scan for things that steal Roblox accounts or leak data (a human still decides)
  const flags = [];
  if (/ROBLOSECURITY|GetAuthTicket|CookiesService/i.test(script)) flags.push('cookie');
  if (/discord(app)?\.com\/api\/webhooks|webhook\.site|grabify|iplogger|requestbin/i.test(script)) flags.push('webhook');

  // owner and developers are trusted: their uploads go live right away
  let status = 'pending';
  try {
    const pr = await fetch(`${SUPABASE_URL}/rest/v1/profiles?user_id=eq.${user.id}&select=role`, { headers: sbHeaders });
    const prow = pr.ok ? await pr.json() : [];
    if (prow[0] && (prow[0].role === 'owner' || prow[0].role === 'developer') && !flags.length) status = 'approved';
  } catch { /* keep pending */ }

  // 5) save (if the cover_url column does not exist yet, save without the cover instead of failing)
  const row = { user_id: user.id, name, info, description, script, author, status, flags: flags.join(',') || null };
  const insert = (r) => fetch(`${SUPABASE_URL}/rest/v1/user_scripts`, { method: 'POST', headers: { ...sbHeaders, Prefer: 'return=minimal' }, body: JSON.stringify(r) });
  try {
    let r = await insert(coverUrl ? { ...row, cover_url: coverUrl } : row);
    if (!r.ok && coverUrl) r = await insert(row);
    if (!r.ok) return res.status(502).json({ error: 'Could not save the script.' });
  } catch { return res.status(502).json({ error: 'Could not save the script.' }); }

  return res.status(201).json({ ok: true, status });
};
