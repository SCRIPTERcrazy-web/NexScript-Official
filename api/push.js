// Web Push for NexScript.
//   GET  /api/push?action=key                         -> { key }  (public VAPID key the browser needs to subscribe)
//   GET  /api/push?action=daily&slot=am|pm            -> outside scheduler only (Authorization: Bearer CRON_SECRET): sends the morning or afternoon greeting
//   GET  /api/push?action=follow                      -> outside scheduler only (same header, about every 2 hours): tells followers about new scripts of followed creators/games
//   GET  /api/push?action=hub&q=...                   -> public: script search for the in-game hub (see lib/hub.js; reached as /api/hub)
//   GET  /api/push?action=hublua                      -> public: the Lua loader of the in-game hub (see lib/hub.js; reached as /hub.lua)
//   POST /api/push { action:'test' }                  -> sends a test notification to the logged-in user
//   POST /api/push { kind:'post', id }                -> notifies the other members of a channel about a message you just sent
//   POST /api/push { kind:'friend'|'friend_accept', id } -> friend request / accepted
//   POST /api/push { kind:'script', id }              -> owner/developer only: tells the author their script was approved/rejected
// Needs: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT (mailto:...), SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
// Daily greeting also needs: CRON_SECRET (any long random string, also put in the Authorization header of the scheduler job) and supabase-push-daily.sql.
// Follow notifications also need: CRON_SECRET and supabase-tahap3.sql (table watch_follows).
// Blocked people: people who blocked the sender get no push for that message (needs the blocks part of supabase-tahap2.sql; without it nothing is filtered).
const G = require('../lib/guard.js');

const SB = process.env.SUPABASE_URL, SRK = process.env.SUPABASE_SERVICE_ROLE_KEY;
const PUB = process.env.VAPID_PUBLIC_KEY, PRIV = process.env.VAPID_PRIVATE_KEY;
const SUBJECT = process.env.VAPID_SUBJECT || 'mailto:admin@nexscript-official.vercel.app';
const CRON_SECRET = process.env.CRON_SECRET || '';

let wp = null;
function webpush() {
  if (!wp) { wp = require('web-push'); wp.setVapidDetails(SUBJECT, PUB, PRIV); }
  return wp;
}

// talks to the database with the server key (never sent to the browser)
async function db(path, opt) {
  opt = opt || {};
  const r = await fetch(SB + '/rest/v1/' + path, {
    method: opt.method || 'GET',
    headers: { apikey: SRK, Authorization: 'Bearer ' + SRK, 'Content-Type': 'application/json' },
    body: opt.body,
  });
  if (!r.ok) throw new Error('db ' + r.status);
  if (opt.method === 'DELETE') return null;
  return r.json().catch(() => null);
}

const clip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1).trimEnd() + '\u2026' : s; };
const chunks = (a, n) => { const o = []; for (let i = 0; i < a.length; i += n) o.push(a.slice(i, i + n)); return o; };
const UUID = /^[0-9a-f-]{36}$/i;
const SCRIPT_ID = /^[0-9A-Za-z_-]{1,64}$/;

// only our own storage may supply pictures for notifications
const ownPicture = u => (typeof u === 'string' && SB && u.indexOf(SB + '/storage/') === 0) ? u : undefined;
async function senderPicture(userId) {
  try { const r = await db('profiles?user_id=eq.' + userId + '&select=avatar_url'); return ownPicture(r && r[0] && r[0].avatar_url); } catch (e) { return undefined; }
}

// loads the push subscriptions of some users. "lang" only exists after supabase-push-daily.sql, so fall back without it.
async function loadSubs(ids) {
  let subs = [];
  for (const part of chunks(ids, 40)) {
    const q = 'push_subs?user_id=in.(' + part.join(',') + ')&select=id,user_id,endpoint,p256dh,auth';
    let rows;
    try { rows = await db(q + ',lang'); } catch (e) { rows = await db(q); }
    subs = subs.concat(rows || []);
  }
  return subs;
}

// sends one payload per subscription; mk(sub) builds the payload (so it can depend on the language of that device)
async function deliver(subs, mk, ttl, par, urgency) {
  const lib = webpush();
  let sent = 0;
  for (const part of chunks(subs, par || 20)) {
    await Promise.all(part.map(async s => {
      try {
        await lib.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(mk(s)), { TTL: ttl || 3600, urgency: urgency || 'normal' });
        sent++;
      } catch (e) {
        if (e && (e.statusCode === 404 || e.statusCode === 410)) { try { await db('push_subs?id=eq.' + s.id, { method: 'DELETE' }); } catch (x) { /* ignore */ } }
        else console.error('[push] send failed', e && e.statusCode);
      }
    }));
  }
  return sent;
}

async function sendTo(userIds, payload) {
  const ids = Array.from(new Set(userIds)).filter(x => UUID.test(x));
  if (!ids.length) return { sent: 0, total: 0 };
  const subs = await loadSubs(ids);
  const sent = await deliver(subs, () => payload);
  return { sent, total: subs.length };
}

// ids of the people who blocked this sender (empty if supabase-blocks.sql was not run)
async function blockersOf(senderId) {
  try {
    const rows = await db('user_blocks?blocked_id=eq.' + senderId + '&select=user_id&limit=1000');
    return new Set((rows || []).map(r => r.user_id));
  } catch (e) { return new Set(); }
}

async function notifyPost(user, id) {
  if (!Number.isInteger(id) || id <= 0) return { sent: 0, error: 'bad id' };
  const posts = await db('chat_posts?id=eq.' + id + '&select=id,channel_id,user_id,author,display_name,kind,body,media_path,created_at');
  const post = posts && posts[0];
  if (!post || post.user_id !== user.id) return { sent: 0, error: 'not yours' };
  if (Date.now() - new Date(post.created_at).getTime() > 120000) return { sent: 0, error: 'too old' };

  const chs = await db('chat_channels?id=eq.' + post.channel_id + '&select=id,name,space_id');
  const ch = chs && chs[0]; if (!ch) return { sent: 0 };
  const sps = await db('chat_spaces?id=eq.' + ch.space_id + '&select=id,name,kind');
  const sp = sps && sps[0]; if (!sp) return { sent: 0 };
  const members = (await db('chat_members?space_id=eq.' + sp.id + '&select=user_id,notify&limit=500')) || [];
  const blockers = await blockersOf(user.id);

  // who was @mentioned
  const names = Array.from(new Set((String(post.body || '').match(/@[A-Za-z0-9_]{3,20}/g) || []).map(x => x.slice(1)))).slice(0, 10);
  const mentioned = new Set();
  if (names.length) {
    const rows = await db('profiles?select=user_id,username&or=(' + names.map(n => 'username.ilike.' + n).join(',') + ')');
    (rows || []).forEach(r => mentioned.add(r.user_id));
  }

  const to = [], toMention = [];
  members.forEach(m => {
    if (m.user_id === user.id || m.notify === 'none' || blockers.has(m.user_id)) return;
    const hit = mentioned.has(m.user_id);
    if (m.notify === 'mentions' && !hit) return;
    (hit ? toMention : to).push(m.user_id);
  });

  // looks like a chat app: sender's picture on the left, "#channel - server" as the title, "name: message" as the text
  const who = post.display_name || post.author || 'Someone';
  const text = post.kind === 'image' ? '\uD83D\uDCF7 Photo' : clip(post.body, 140);
  const dm = sp.kind === 'dm';
  const title = dm ? who : sp.kind === 'group' ? sp.name : '#' + ch.name + ' \u00B7 ' + sp.name;
  const line = dm ? text : who + ': ' + text;
  const icon = await senderPicture(user.id);
  const image = post.kind === 'image' && post.media_path && SB ? SB + '/storage/v1/object/public/chat-media/' + encodeURI(post.media_path) : undefined;
  const base = { line, body: line, tag: 'ch:' + ch.id, url: '/?open=' + ch.id + '#/community', icon, image };
  const a = await sendTo(to, Object.assign({ title }, base));
  const b = await sendTo(toMention, Object.assign({}, base, { title: '@ ' + title }));
  return { sent: a.sent + b.sent };
}

async function notifyFriend(user, id, kind) {
  if (!Number.isInteger(id) || id <= 0) return { sent: 0, error: 'bad id' };
  const rows = await db('friendships?id=eq.' + id + '&select=id,requester,addressee,status');
  const f = rows && rows[0]; if (!f) return { sent: 0 };
  const me = await db('profiles?user_id=eq.' + user.id + '&select=username,display_name,avatar_url');
  const icon = ownPicture(me && me[0] && me[0].avatar_url);
  const name = (me && me[0] && (me[0].display_name || me[0].username)) || 'Someone';
  if (kind === 'friend' && f.requester === user.id && f.status === 'pending') {
    if ((await blockersOf(user.id)).has(f.addressee)) return { sent: 0 };
    return sendTo([f.addressee], { title: 'New friend request', body: name + ' wants to be your friend.', tag: 'fr:' + f.id, url: '/#/community', icon });
  }
  if (kind === 'friend_accept' && f.addressee === user.id && f.status === 'accepted') {
    if ((await blockersOf(user.id)).has(f.requester)) return { sent: 0 };
    return sendTo([f.requester], { title: 'Friend request accepted', body: name + ' is now your friend.', tag: 'fr:' + f.id, url: '/#/community', icon });
  }
  return { sent: 0 };
}

// ---------- script approved / rejected: the owner or a developer taps Approve/Reject in Review, the app then calls this ----------
// The language of each device comes from push_subs.lang (the app saves it); devices without it get Indonesian.
const SCRIPT_TXT = {
  approved: {
    en: n => ({ title: 'Script approved', body: '"' + n + '" is now live in Community Scripts.' }),
    id: n => ({ title: 'Script disetujui', body: '"' + n + '" sudah tayang di Script Komunitas.' }),
  },
  rejected: {
    en: n => ({ title: 'Script rejected', body: '"' + n + '" was not approved.' }),
    id: n => ({ title: 'Script ditolak', body: '"' + n + '" tidak disetujui.' }),
  },
};
async function notifyScript(user, rawId) {
  const id = String(rawId == null ? '' : rawId);
  if (!SCRIPT_ID.test(id)) return { sent: 0, error: 'bad id' };
  const me = await db('profiles?user_id=eq.' + user.id + '&select=role');
  const role = me && me[0] && me[0].role;
  if (role !== 'owner' && role !== 'developer') return { sent: 0, error: 'not allowed' };
  const rows = await db('user_scripts?id=eq.' + encodeURIComponent(id) + '&select=id,user_id,name,status');
  const s = rows && rows[0];
  if (!s || !UUID.test(String(s.user_id || '')) || !SCRIPT_TXT[s.status]) return { sent: 0 };
  const name = clip(s.name, 60);
  const subs = await loadSubs([s.user_id]);
  const T = SCRIPT_TXT[s.status];
  const sent = await deliver(subs, sub => {
    const t = (sub.lang === 'en' ? T.en : T.id)(name);
    return { title: t.title, body: t.body, line: t.body, tag: 'sc:' + s.id, url: '/myscripts' };
  });
  return { sent, total: subs.length };
}

// ---------- daily greetings: slot "am" (morning) and "pm" (afternoon) ----------
// Called by an outside scheduler (cron-job.org): GET /api/push?action=daily&slot=am|pm with "Authorization: Bearer <CRON_SECRET>".
// Each device gets a random message from the pool of that slot. {n} = the person's name.
const DAILY = {
  am: [
    { en: ['Good morning, {n}!', 'New scripts are waiting. Come take a look.'], id: ['Selamat pagi, {n}!', 'Ada script baru yang menunggu. Yuk lihat.'] },
    { en: ['Hey {n}, ready to hunt?', 'Fresh Roblox scripts just landed on NexScript.'], id: ['Hai {n}, siap berburu?', 'Script Roblox terbaru baru saja masuk di NexScript.'] },
    { en: ['Rise and shine, {n}!', 'Check what is trending today.'], id: ['Semangat pagi, {n}!', 'Cek apa yang lagi trending hari ini.'] },
    { en: ['Hi {n}!', 'Your daily dose of scripts is ready.'], id: ['Hai {n}!', 'Jatah script harianmu sudah siap.'] },
    { en: ['Good day, {n}!', 'Do not forget your daily spin and quests.'], id: ['Selamat pagi, {n}!', 'Jangan lupa putar harian dan misi hari ini.'] },
    { en: ['Morning, {n}!', 'Find a script for your favorite game today.'], id: ['Pagi, {n}!', 'Cari script buat game favoritmu hari ini.'] },
    { en: ['Hello {n}!', 'Keep your streak going. Open NexScript today.'], id: ['Halo {n}!', 'Jaga streak-mu. Buka NexScript hari ini.'] },
    { en: ['Hey {n}, new day, new scripts!', 'See what is new.'], id: ['Hei {n}, hari baru, script baru!', 'Lihat apa yang baru.'] },
    { en: ['Good morning, {n}!', 'Ask Nexa anything about Roblox scripting.'], id: ['Selamat pagi, {n}!', 'Tanya Nexa apa saja soal scripting Roblox.'] },
    { en: ['Hi {n}, we missed you!', 'Drop by and see what the community shared.'], id: ['Hai {n}, kangen nih!', 'Mampir dan lihat apa yang dibagikan komunitas.'] },
    { en: ['Morning, {n}! Big day?', 'Start it right with a fresh script.'], id: ['Pagi, {n}! Siap hari ini?', 'Mulai hari dengan script baru.'] },
    { en: ['Hey {n}, coffee and scripts?', 'Your morning mix is ready.'], id: ['Hei {n}, kopi sama script?', 'Paket pagimu sudah siap.'] },
    { en: ['Wake up, {n}!', 'Trending scripts changed overnight.'], id: ['Bangun, {n}!', 'Script trending berubah semalam.'] },
    { en: ['Good morning, {n}!', 'Any script you want to try today?'], id: ['Selamat pagi, {n}!', 'Ada script yang mau kamu coba hari ini?'] },
    { en: ['New day, {n}!', 'Claim your daily rewards before you forget.'], id: ['Hari baru, {n}!', 'Ambil hadiah harianmu sebelum lupa.'] },
    { en: ['Hey {n}!', 'Someone may have shared a cool script overnight.'], id: ['Hei {n}!', 'Mungkin ada yang bagi script keren semalam.'] },
    { en: ['Good morning, {n}!', 'Try the daily quiz and earn some XP.'], id: ['Selamat pagi, {n}!', 'Coba kuis harian dan kumpulkan XP.'] },
    { en: ['Rise up, {n}!', 'Your favorites are one tap away.'], id: ['Bangun yuk, {n}!', 'Favoritmu cuma sekali ketuk.'] },
    { en: ['Hello {n}!', 'Look for something new before the day gets busy.'], id: ['Halo {n}!', 'Cari yang baru sebelum hari makin sibuk.'] },
    { en: ['Morning {n}!', 'Nexa is ready to help with your scripts.'], id: ['Pagi {n}!', 'Nexa siap bantu soal script-mu.'] },
  ],
  pm: [
    { en: ['Hey, {n}, check this out!', 'Fresh scripts just dropped on NexScript.'], id: ['Hey, {n}, coba lihat ini!', 'Script baru baru saja masuk di NexScript.'] },
    { en: ['Psst {n}!', 'Something new is trending right now.'], id: ['Psst {n}!', 'Ada yang baru lagi trending sekarang.'] },
    { en: ['Afternoon, {n}!', 'Take a break and browse some scripts.'], id: ['Sore, {n}!', 'Istirahat dulu, yuk cari script.'] },
    { en: ['{n}, you around?', 'Come see what the community posted.'], id: ['{n}, lagi senggang?', 'Lihat apa yang dibagikan komunitas.'] },
    { en: ['Hey {n}, found something cool', 'Open NexScript and take a look.'], id: ['Hei {n}, nemu yang keren nih', 'Buka NexScript dan lihat.'] },
    { en: ['Still looking for a script, {n}?', 'Search for your favorite game now.'], id: ['Masih cari script, {n}?', 'Cari game favoritmu sekarang.'] },
    { en: ['Quick one, {n}!', 'Your daily spin is waiting.'], id: ['Sebentar aja, {n}!', 'Putaran harianmu menunggu.'] },
    { en: ['Hi {n}!', 'Ask Nexa to find a script for you.'], id: ['Hai {n}!', 'Minta Nexa carikan script buatmu.'] },
    { en: ['Hey {n}, do not miss out!', 'New scripts are added every day.'], id: ['Hei {n}, jangan sampai kelewatan!', 'Script baru ditambah tiap hari.'] },
    { en: ['Good afternoon, {n}!', 'Time for a quick quiz and some XP?'], id: ['Selamat sore, {n}!', 'Waktunya kuis singkat dan XP?'] },
    { en: ['{n}, got a free minute?', 'Check the scripts that are popular today.'], id: ['{n}, ada waktu luang?', 'Cek script yang lagi populer hari ini.'] },
    { en: ['Hey {n}!', 'Share your own script with the community.'], id: ['Hei {n}!', 'Bagikan script buatanmu ke komunitas.'] },
    { en: ['Hello {n}!', 'Your friends might be online in Community.'], id: ['Halo {n}!', 'Teman-temanmu mungkin lagi online di Komunitas.'] },
    { en: ['Check this out, {n}!', 'A verified script is waiting for you.'], id: ['Lihat ini, {n}!', 'Ada script verified yang menunggumu.'] },
    { en: ['Evening plans, {n}?', 'Find a script for your next game session.'], id: ['Rencana malam, {n}?', 'Cari script buat sesi main berikutnya.'] },
  ],
};

async function runDaily(slot) {
  slot = slot === 'pm' ? 'pm' : 'am';
  if (!PUB || !PRIV || !SB || !SRK) return { error: 'not_configured' };
  // people who switched the greeting off. If this fails the SQL was not run yet: send nothing rather than ignore their choice.
  let off;
  try { off = await db('profiles?daily_push=eq.false&select=user_id&limit=5000'); } catch (e) { return { error: 'run supabase-push-daily.sql first' }; }
  const skip = new Set((off || []).map(r => r.user_id));
  const CAP = 3000;
  let subs = [];
  for (let from = 0; from < CAP; from += 1000) {
    const q = 'push_subs?select=id,user_id,endpoint,p256dh,auth&order=id.asc&limit=1000&offset=' + from;
    let rows;
    try { rows = await db(q.replace('auth&', 'auth,lang&')); } catch (e) { rows = await db(q); }
    rows = rows || [];
    subs = subs.concat(rows.filter(r => !skip.has(r.user_id)));
    if (rows.length < 1000) break;
  }
  const uids = Array.from(new Set(subs.map(s => s.user_id)));
  const names = {};
  for (const part of chunks(uids, 40)) {
    try {
      const rows = await db('profiles?user_id=in.(' + part.join(',') + ')&select=user_id,username,display_name');
      (rows || []).forEach(r => { names[r.user_id] = r.display_name || r.username; });
    } catch (e) { /* greet without a name */ }
  }
  const pool = DAILY[slot];
  // a different tag every day and slot, so yesterday's greeting never piles up with today's
  const day = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10).replace(/-/g, '');
  const tag = 'daily-' + slot + '-' + day;
  const sent = await deliver(subs, s => {
    const lang = s.lang === 'en' ? 'en' : 'id';
    const nm = clip(names[s.user_id], 24) || (lang === 'en' ? 'friend' : 'teman');
    const m = pool[Math.floor(Math.random() * pool.length)][lang];
    return { title: m[0].replace('{n}', nm), body: m[1], line: m[1], tag, url: '/' };
  }, 21600, 50, 'high');
  return { slot, sent, total: subs.length };
}

// ---------- follows: new scripts from followed creators / games ----------
// Called by an outside scheduler (cron-job.org) about every 2 hours:
//   GET /api/push?action=follow   with "Authorization: Bearer <CRON_SECRET>"
// Needs supabase-tahap3.sql (table watch_follows). Each follow row remembers last_notified_at; only scripts posted after it count.
const FW_NAME = /^[A-Za-z0-9_.-]{1,40}$/;
const FW_GAME = /^[0-9]{1,20}$/;
const SLUG_OK = /^[A-Za-z0-9_-]{1,150}$/;

// newest scripts of one creator (ScriptBlox owner name) or one game (place id). Direct ScriptBlox first, our proxy as backup.
async function latestFor(kind, key) {
  const u = new URLSearchParams({ page: '1', max: '5', sortBy: 'createdAt', order: 'desc' });
  if (kind === 'creator') { if (!FW_NAME.test(key)) return []; u.set('owner', key); }
  else if (kind === 'game') { if (!FW_GAME.test(key)) return []; u.set('placeId', key); }
  else return [];
  const urls = ['https://scriptblox.com/api/script/fetch?' + u.toString(), 'https://scriptblox-proxy-pzq8.vercel.app/api/fetch?' + u.toString()];
  for (const url of urls) {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 6000);
    try {
      const r = await fetch(url, { headers: { Accept: 'application/json' }, signal: ac.signal });
      if (!r.ok) continue;
      const j = await r.json();
      const list = (j && j.result && j.result.scripts) || (j && j.scripts) || (j && j.data) || [];
      const out = (Array.isArray(list) ? list : []).map(s => ({
        slug: String(s.slug || ''), title: clip(s.title || 'Script', 80), at: new Date(s.createdAt).getTime() || 0,
      })).filter(s => SLUG_OK.test(s.slug) && s.at > 0);
      if (out.length) return out;
    } catch (e) { /* try the next address */ } finally { clearTimeout(t); }
  }
  return [];
}

async function runFollow() {
  if (!PUB || !PRIV || !SB || !SRK) return { error: 'not_configured' };
  const t0 = Date.now();
  let rows;
  try { rows = await db('watch_follows?select=user_id,kind,key,label,last_notified_at&limit=3000'); } catch (e) { return { error: 'run supabase-tahap3.sql first' }; }
  rows = rows || [];
  const groups = new Map();
  rows.forEach(r => { const k = r.kind + '|' + r.key; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); });
  const keys = Array.from(groups.keys()).slice(0, 60);
  const latest = {};
  for (const part of chunks(keys, 5)) {
    await Promise.all(part.map(async k => { const i = k.indexOf('|'); latest[k] = await latestFor(k.slice(0, i), k.slice(i + 1)); }));
  }
  // who has something new since their own mark
  const jobs = [];
  keys.forEach(k => {
    const list = latest[k] || [];
    groups.get(k).forEach(r => {
      const since = new Date(r.last_notified_at).getTime() || 0;
      const fresh = list.filter(s => s.at > since).sort((a, b) => b.at - a.at);
      if (fresh.length && UUID.test(String(r.user_id || ''))) jobs.push({ row: r, fresh });
    });
  });
  if (!jobs.length) return { checked: keys.length, notified: 0, sent: 0 };
  const todo = jobs.slice(0, 150);
  const subs = await loadSubs(Array.from(new Set(todo.map(j => j.row.user_id))));
  const byUser = {};
  subs.forEach(s => { (byUser[s.user_id] = byUser[s.user_id] || []).push(s); });
  let sent = 0, notified = 0;
  for (const j of todo) {
    if (Date.now() - t0 > 24000) break;
    const r = j.row, top = j.fresh[0], more = j.fresh.length - 1;
    const name = clip(r.label || r.key, 40);
    sent += await deliver(byUser[r.user_id] || [], sub => {
      const en = sub.lang === 'en';
      const title = r.kind === 'creator' ? (en ? 'New script from ' : 'Script baru dari ') + name : (en ? 'New script for ' : 'Script baru buat ') + name;
      const body = top.title + (more > 0 ? (en ? ' (+' + more + ' more)' : ' (+' + more + ' lagi)') : '');
      return { title, body, line: body, tag: 'fw:' + r.kind + ':' + clip(r.key, 30), url: '/script/' + top.slug };
    }, 21600, 20);
    notified++;
    // move this person's mark forward even if they have no push device, so the same script is never counted twice
    try {
      await db('watch_follows?user_id=eq.' + r.user_id + '&kind=eq.' + r.kind + '&key=eq.' + encodeURIComponent(r.key), { method: 'PATCH', body: JSON.stringify({ last_notified_at: new Date(top.at).toISOString() }) });
    } catch (e) { console.error('[push follow] mark failed', e && e.message); }
  }
  return { checked: keys.length, notified, sent };
}

// the scheduler must send "Authorization: Bearer <CRON_SECRET>"; returns true when the call may go on
function cronOk(req, res) {
  if (!CRON_SECRET) { res.status(503).json({ error: 'CRON_SECRET is not set.' }); return false; }
  if (String(req.headers.authorization || '') !== 'Bearer ' + CRON_SECRET) { res.status(401).json({ error: 'Unauthorized' }); return false; }
  return true;
}

module.exports = async function handler(req, res) {
  const originOk = G.cors(req, res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method === 'GET') {
    const act = req.query && req.query.action;
    if (act === 'key') return res.status(200).json({ key: PUB || null });
    if (act === 'hub') {
      try { return await require('../lib/hub.js').search(req, res, G); }
      catch (e) { console.error('[hub]', e && e.message); return res.status(500).json({ ok: false, error: 'hub failed' }); }
    }
    if (act === 'hublua') {
      try { return await require('../lib/hub.js').lua(req, res); }
      catch (e) { console.error('[hub lua]', e && e.message); return res.status(500).end('-- hub failed'); }
    }
    if (act === 'daily') {
      // only the scheduler may call this: it sends "Authorization: Bearer <CRON_SECRET>"
      if (!cronOk(req, res)) return;
      try { return res.status(200).json(await runDaily(req.query && req.query.slot)); }
      catch (e) { console.error('[push daily]', e && e.message); return res.status(500).json({ error: 'Daily run failed.' }); }
    }
    if (act === 'follow') {
      if (!cronOk(req, res)) return;
      try { return res.status(200).json(await runFollow()); }
      catch (e) { console.error('[push follow]', e && e.message); return res.status(500).json({ error: 'Follow run failed.' }); }
    }
    return res.status(404).json({ error: 'Not found' });
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!originOk) return res.status(403).json({ error: 'Forbidden' });
  if (!PUB || !PRIV || !SB || !SRK) return res.status(503).json({ error: 'Notifications are not configured yet.', code: 'not_configured' });

  const user = await G.getUser(req);
  if (!user) return res.status(401).json({ error: 'Please log in.', code: 'login' });
  if (!G.allow('push:' + user.id, 40, 60000)) return res.status(429).json({ error: 'Slow down.', code: 'rate' });

  const b = G.readBody(req);
  try {
    if (b.action === 'test') return res.status(200).json(await sendTo([user.id], { title: 'NexScript', body: 'Notifications are working.', tag: 'test', url: '/#/community' }));
    if (b.kind === 'post') return res.status(200).json(await notifyPost(user, Number(b.id)));
    if (b.kind === 'friend' || b.kind === 'friend_accept') return res.status(200).json(await notifyFriend(user, Number(b.id), b.kind));
    if (b.kind === 'script') return res.status(200).json(await notifyScript(user, b.id));
    return res.status(400).json({ error: 'Bad request' });
  } catch (e) {
    console.error('[push]', e && e.message);
    return res.status(500).json({ error: 'Could not send notifications.' });
  }
};
