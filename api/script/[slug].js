// api/script/[slug].js
// Halaman script dengan meta embed (Discord/WA/Telegram/Google). Sumber: ScriptBlox (lewat proxy) dan, kalau
// tidak ketemu di sana, RScripts. Keduanya dicek bersamaan supaya crawler tidak menunggu lama.
module.exports = async function handler(req, res) {
    const rawSlug = req.query.slug;
    if (!rawSlug) return res.status(400).send('Missing slug');
    let slug;
    try { slug = decodeURIComponent(Array.isArray(rawSlug) ? rawSlug[0] : rawSlug); } catch (e) { slug = String(Array.isArray(rawSlug) ? rawSlug[0] : rawSlug); }

    const esc = s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    const clip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1).trimEnd() + '\u2026' : s; };
    const slugify = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'universal';
    const origin = 'https://nexscript-official.vercel.app';
    const fallbackImage = origin + '/android-chrome-512x512.png';
    const httpsOnly = u => (typeof u === 'string' && /^https?:\/\//i.test(u)) ? u : null;

    const getJson = async (url, headers, ms) => {
        const ac = new AbortController();
        const t = setTimeout(() => ac.abort(), ms || 6000);
        try {
            const r = await fetch(url, { signal: ac.signal, headers: Object.assign({ 'User-Agent': 'Mozilla/5.0 (compatible; NexScriptBot/1.0)', 'Accept': 'application/json' }, headers || {}) });
            return r.ok ? await r.json() : null;
        } catch (e) { return null; } finally { clearTimeout(t); }
    };

    const fromScriptBlox = async () => {
        const json = await getJson(`https://scriptblox-proxy-pzq8.vercel.app/api/script?slug=${encodeURIComponent(slug)}`);
        const s = json && (json.script || (json.result && json.result.script) || json.result);
        if (!s || s.slug !== slug) return null;
        const gameName = (s.game && s.game.name) || '';
        let img = s.image;
        if (img && !/^https?:/i.test(img)) img = `https://scriptblox-proxy-pzq8.vercel.app/api/image?url=${encodeURIComponent(img)}`;
        return {
            source: 'ScriptBlox',
            title: s.title || '',
            gameName,
            code: s.script || '',
            image: httpsOnly(img),
            desc: `Download free ${s.title || slug}${gameName ? ' for ' + gameName : ''}. Verified and working script on NexScript!`,
        };
    };

    const fromRScripts = async () => {
        const key = process.env.RSCRIPTS_API_KEY;
        if (!key) return null;
        const json = await getJson(`https://api.rscripts.net/v1/scripts/${encodeURIComponent(slug)}`, { Authorization: `Bearer ${key}` });
        const f = json && json.data;
        if (!f || !f.slug) return null;
        const gameName = (f.game && f.game.title) || '';
        const own = clip(f.description, 180);
        return {
            source: 'RScripts',
            title: f.title || '',
            gameName,
            code: typeof f.script === 'string' ? f.script : '',
            image: httpsOnly(f.imageUrl) || httpsOnly(f.game && f.game.thumbnailUrl),
            desc: (own ? own + ' - ' : '') + `Free ${f.title || slug}${gameName ? ' for ' + gameName : ''} on NexScript. Copy and run it.`,
        };
    };

    let title = slug.replace(/-/g, ' ');
    let desc = 'Free Roblox script on NexScript. Copy and run it with your favorite executor.';
    let image = fallbackImage;
    let gameName = '';
    let scriptCode = '';
    let gameSlug = 'universal';
    let source = '';

    try {
        const [sb, rsc] = await Promise.all([fromScriptBlox(), fromRScripts()]);
        const hit = sb || rsc;
        if (hit) {
            source = hit.source;
            title = hit.title || title;
            gameName = hit.gameName;
            scriptCode = hit.code;
            desc = clip(hit.desc, 200);
            if (hit.image) image = hit.image;
            if (gameName) gameSlug = slugify(gameName);
        }
    } catch (e) { console.error('[api/script] lookup error:', e.message); }

    let html;
    try {
        const htmlRes = await fetch(origin + '/index.html', { headers: { 'User-Agent': 'NexScriptBot/1.0' } });
        if (!htmlRes.ok) throw new Error('HTTP ' + htmlRes.status);
        html = await htmlRes.text();
    } catch (e) {
        try { html = require('fs').readFileSync(require('path').join(process.cwd(), 'index.html'), 'utf8'); }
        catch (e2) { return res.status(500).send('Failed to load page'); }
    }

    html = html.replace(/<title>[\s\S]*?<\/title>/i, '')
        .replace(/<meta\s+name=["']description["'][^>]*>/gi, '')
        .replace(/<meta\s+property=["']og:[^"']+["'][^>]*>/gi, '')
        .replace(/<meta\s+name=["']twitter:[^"']+["'][^>]*>/gi, '')
        .replace(/<link\s+rel=["']canonical["'][^>]*>/gi, '');

    const canonicalUrl = `${origin}/s/${gameSlug}/script/${encodeURIComponent(slug)}`;
    // FIX XSS: ganti karakter < jadi \u003c di JSON stringify
    const safeData = JSON.stringify({ slug, title, gameName, scriptCode, image, source }).replace(/</g, '\\u003c');

    const meta = `
<title>${esc(title)} - NexScript</title>
<meta name="description" content="${esc(desc)}">
<meta property="og:type" content="article">
<meta property="og:site_name" content="NexScript">
<meta property="og:title" content="${esc(title)} - NexScript">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:image" content="${esc(image)}">
<meta property="og:url" content="${canonicalUrl}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(title)} - NexScript">
<meta name="twitter:description" content="${esc(desc)}">
<meta name="twitter:image" content="${esc(image)}">
<link rel="canonical" href="${canonicalUrl}">
<script>window.NEXSCRIPT_INITIAL_DATA=${safeData};</script>
`;
    html = html.replace('</head>', meta + '</head>');

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=600, stale-while-revalidate=3600');
    return res.status(200).send(html);
};
