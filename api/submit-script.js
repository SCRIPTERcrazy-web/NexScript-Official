// Vercel serverless function: POST /api/submit-script
// Accepts a script upload only from a logged-in Supabase user (no captcha).
// The script is saved as "pending" and appears publicly after you approve it in Supabase.
//
// Env: SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, SUPABASE_SERVICE_ROLE_KEY (secret),
//      ALLOWED_ORIGIN (optional), DISCORD_CLIENT_ID (optional gate), DISCORD_MIN_AGE_DAYS (optional)
const crypto = require('crypto');
const MAX_PER_DAY = 5;
const STRIKES_TO_BAN = 2;

// Own captcha: GET gives a signed timestamp, POST must return it with a human-looking tap.
// It stops simple bots only; the tap numbers come from the browser and a written-for-us bot could fake them.
const sign = (uid, ts) => crypto.createHmac('sha256', process.env.SUPABASE_SERVICE_ROLE_KEY).update(`tap:${uid}:${ts}`).digest('hex').slice(0, 32);
function humanTap(uid, token) {
  const [ch, ms, dx, dy] = String(token || '').split('|');
  const [ts, sig] = String(ch || '').split('.');
  const age = Date.now() - Number(ts);
  if (!ts || sig !== sign(uid, ts) || !(age >= 1500 && age <= 600000)) return false;
  if (dx === undefined || dy === undefined || !(Number(ms) >= 350)) return false;
  return Math.abs(Number(dx)) >= 2 || Math.abs(Number(dy)) >= 2;
}

// Every hit goes to the reviewer and stops auto-approval (a human still decides).
const RULES = [
  ['cookie', /ROBLOSECURITY|GetAuthTicket|CookiesService|_\|WARNING:-DO-NOT-SHARE/i],
  ['webhook', /discord(app)?\.com\/api\/webhooks|webhook\.site|grabify|iplogger|requestbin|hooks\.slack\.com|api\.telegram\.org\/bot|pipedream\.net/i],
  ['robux-scam', /free\s*robux|robux\s*generator|robux\s*hack/i],
  ['ip-lookup', /ipify|ip-api\.com|ipinfo\.io|checkip\.|myip\.|whatismyip/i],
  ['password', /(password|passwd|2fa|auth\s*code)\s*[=:]/i],
  ['web-request', /\b(syn\.request|http_request|http\.request|request)\s*\(\s*\{|HttpPost|PostAsync/],
  ['system', /os\.execute|io\.popen|io\.open/],
  ['remote-code', /loadstring[\s\S]{0,200}HttpGet|HttpGet[\s\S]{0,200}loadstring/i],
  ['require-id', /\brequire\s*\(\s*\d{5,}/],
  ['game-ui', /CoreGui|gethui/],
  ['hidden-tricks', /getfenv|setfenv|debug\.getupvalue/],
  ['files', /writefile|delfile|appendfile/],
];
function scan(script) {
  const flags = RULES.filter(([, re]) => re.test(script)).map(([n]) => n);
  if (/UserId|DisplayName|LocalPlayer\.Name/.test(script) && /HttpPost|PostAsync|request\s*\(|HttpGet\s*\([^\n]*\.\./.test(script)) flags.push('player-data');
  const escapes = (script.match(/\\\d{2,3}/g) || []).length;
  if (escapes > 200 || /Luraph|IronBrew|MoonSec/i.test(script) || script.split('\n').some((l) => l.length > 3000)) flags.push('obfuscated');
  return flags;
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', process.env.ALLOWED_ORIGIN || '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST' && req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  const allowed = process.env.ALLOWED_ORIGIN;
  if (allowed && req.headers.origin && req.headers.origin !== allowed) return res.status(403).json({ error: 'Forbidden' });
  if (Number(req.headers['content-length'] || 0) > 200000) return res.status(413).json({ error: 'Request too large' });

  const { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, SUPABASE_SERVICE_ROLE_KEY } = process.env;
  if (!SUPABASE_URL || !SUPABASE_PUBLISHABLE_KEY || !SUPABASE_SERVICE_ROLE_KEY) return res.status(500).json({ error: 'Server not configured' });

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

  if (req.method === 'GET') {
    res.setHeader('Cache-Control', 'no-store');
    const ts = Date.now();
    return res.status(200).json({ challenge: `${ts}.${sign(user.id, ts)}` });
  }

  // 2) validate input
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
  body = body || {};
  const str = (v) => (typeof v === 'string' ? v.trim() : '');
  const name = str(body.name), info = str(body.info), description = str(body.description), script = str(body.script);
  const author = str(body.author).slice(0, 30) || 'Anonymous';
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

  if (!humanTap(user.id, body.captchaToken)) return res.status(400).json({ error: 'Human check failed. Please tap the button again.' });

  const sbHeaders = { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json' };

  // 3) Discord gate: only active when DISCORD_CLIENT_ID is set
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

  // 4) daily limit, and upload ban after repeated rejected stealer scripts
  const count = async (query) => {
    try {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/user_scripts?user_id=eq.${user.id}&${query}&select=id&limit=10`, { headers: sbHeaders });
      return r.ok ? (await r.json()).length : 0;
    } catch { return 0; }
  };
  const since = new Date(Date.now() - 864e5).toISOString();
  if (await count(`created_at=gte.${encodeURIComponent(since)}`) >= MAX_PER_DAY) return res.status(429).json({ error: 'Daily upload limit reached. Try again tomorrow.' });
  if (await count('status=eq.rejected&or=(flags.ilike.*cookie*,flags.ilike.*webhook*)') >= STRIKES_TO_BAN) return res.status(403).json({ error: 'Uploading is disabled for this account.' });

  const flags = scan(script);

  // owner and developers go live right away, unless something was flagged
  let status = 'pending';
  try {
    const pr = await fetch(`${SUPABASE_URL}/rest/v1/profiles?user_id=eq.${user.id}&select=role`, { headers: sbHeaders });
    const prow = pr.ok ? await pr.json() : [];
    if (prow[0] && (prow[0].role === 'owner' || prow[0].role === 'developer') && !flags.length) status = 'approved';
  } catch { /* keep pending */ }

  // 5) save (without the cover if that column does not exist yet)
  const row = { user_id: user.id, name, info, description, script, author, status, flags: flags.join(',') || null };
  const insert = (r) => fetch(`${SUPABASE_URL}/rest/v1/user_scripts`, { method: 'POST', headers: { ...sbHeaders, Prefer: 'return=minimal' }, body: JSON.stringify(r) });
  try {
    let r = await insert(coverUrl ? { ...row, cover_url: coverUrl } : row);
    if (!r.ok && coverUrl) r = await insert(row);
    if (!r.ok) return res.status(502).json({ error: 'Could not save the script.' });
  } catch { return res.status(502).json({ error: 'Could not save the script.' }); }

  return res.status(201).json({ ok: true, status });
};
