// NexScript in-game hub: browse and search scripts from inside a Roblox game (through an executor), without leaving the app.
//   GET /api/hub?feed=trending|newest|keyless|verified|game&page=1[&placeId=123]  -> { ok, results, more, credit }
//   GET /api/hub?q=<words>&page=1                                              -> same shape, search results
//   GET /api/hub?u=<nexscript username>                                        -> { ok, found, name, display, avatar }  (public profiles only)
//   GET /hub.lua                                                               -> the Lua hub:  loadstring(game:HttpGet("https://nexscript-official.vercel.app/hub.lua"))()
// All of them are served by api/push.js (action=hub / action=hublua) so they do not use up another Vercel function.
// vercel.json maps /api/hub and /hub.lua to them. No login is needed. Results are public ScriptBlox/Rscripts data.
// The Lua code downloads a script from /script/raw/<slug> (api/scripts.js fn=raw) only after the player taps Run,
// and refuses scripts that look like they steal cookies or send data to a webhook.
// Keys in a result: t title, g game, s slug, src ScriptBlox|RScripts, k 1 = no key system, v 1 = verified, p 1 = patched, u views.
const SITE = (process.env.SITE_ORIGIN || 'https://nexscript-official.vercel.app').replace(/\/+$/, '');
const SB_PROXY = 'https://scriptblox-proxy-pzq8.vercel.app';
const SLUG_OK = /^[A-Za-z0-9_-]{1,150}$/;

const clip = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);

async function ft(url, opts, ms) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms || 6000);
  try { return await fetch(url, Object.assign({}, opts || {}, { signal: ac.signal })); } finally { clearTimeout(t); }
}

const pickList = j => (j && j.result && j.result.scripts) || (j && j.scripts) || (j && j.data) || [];

const mapSB = s => ({
  t: clip(s.title || 'Untitled', 70), g: clip((s.game && s.game.name) || 'Universal', 40), s: clip(s.slug, 150), src: 'ScriptBlox',
  k: s.key ? 0 : 1, v: s.verified ? 1 : 0, p: s.isPatched ? 1 : 0, u: Number(s.views) || 0,
});
const mapRS = s => ({
  t: clip(s.title || 'Untitled', 70), g: clip((s.game && s.game.title) || 'Universal', 40), s: clip(s.slug, 150), src: 'RScripts',
  k: s.isKeySystem ? 0 : 1, v: s.creator && s.creator.isVerified ? 1 : 0, p: s.isPatched ? 1 : 0, u: Number(s.views) || 0,
});

// ScriptBlox: direct first, our proxy as backup. "trending" tries the official trending list on the first page.
async function sbGet(params, trending) {
  const qs = params.toString();
  const tries = [];
  if (trending) tries.push({ url: 'https://scriptblox.com/api/script/trending', one: true });
  tries.push({ url: 'https://scriptblox.com/api/script/fetch?' + qs }, { url: SB_PROXY + '/api/fetch?' + qs });
  const max = Number(params.get('max')) || 12;
  for (const x of tries) {
    try {
      const r = await ft(x.url, { headers: { Accept: 'application/json' } }, 6000);
      if (!r.ok) continue;
      const j = await r.json();
      const list = pickList(j);
      if (Array.isArray(list) && list.length) {
        const out = list.slice(0, x.one ? 14 : max).map(mapSB).filter(m => SLUG_OK.test(m.s));
        return { list: out, more: x.one ? false : !!(j.result && j.result.nextPage) || list.length >= max };
      }
    } catch (e) { /* next address */ }
  }
  return { list: [], more: false };
}

async function rsGet(path, params) {
  const key = process.env.RSCRIPTS_API_KEY;
  if (!key) return { list: [], more: false };
  try {
    const r = await ft('https://api.rscripts.net/v1/' + path + '?' + params.toString(), { headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' } }, 6000);
    if (!r.ok) return { list: [], more: false };
    const j = await r.json();
    const list = path === 'search' ? ((j.data && j.data.scripts) || []) : (j.data || []);
    const more = path === 'search' ? !!(j.meta && j.meta.pagination && j.meta.pagination.scripts && j.meta.pagination.scripts.hasNextPage) : !!(j.meta && j.meta.hasNextPage);
    return { list: (Array.isArray(list) ? list : []).slice(0, 8).map(mapRS).filter(m => SLUG_OK.test(m.s)), more };
  } catch (e) { return { list: [], more: false }; }
}

const FEEDS = {
  trending: { sort: 'views', rs: 'most-views', trending: true },
  newest: { sort: 'createdAt', rs: 'newest' },
  keyless: { sort: 'views', rs: 'most-views', sb: { key: '0' }, rsx: { noKeySystem: 'true' } },
  verified: { sort: 'views', rs: 'most-views', sb: { verified: '1' }, rsx: { verifiedOnly: 'true' } },
  game: { sort: 'views', onlySB: true },
};

function weave(a, b, cap) {
  const seen = new Set();
  const out = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    [a[i], b[i]].forEach(x => {
      if (!x) return;
      const id = x.src + ':' + x.s;
      if (seen.has(id)) return;
      seen.add(id);
      out.push(x);
    });
  }
  return out.slice(0, cap);
}

async function profile(req, res, G) {
  const name = String((req.query && req.query.u) || '').trim();
  if (!/^[A-Za-z0-9_.-]{2,30}$/.test(name)) { res.setHeader('Cache-Control', 'no-store'); return res.status(400).end(JSON.stringify({ ok: false, error: 'bad name' })); }
  if (G && !(await G.allowDb('hubu:' + G.clientIp(req), 20, 60000))) { res.setHeader('Cache-Control', 'no-store'); return res.status(429).end(JSON.stringify({ ok: false, error: 'slow down' })); }
  const SB = process.env.SUPABASE_URL, SRK = process.env.SUPABASE_SERVICE_ROLE_KEY;
  res.setHeader('Cache-Control', 'public, s-maxage=60');
  if (!SB || !SRK) return res.status(200).end(JSON.stringify({ ok: true, found: false }));
  try {
    const r = await ft(SB + '/rest/v1/profiles?username=eq.' + encodeURIComponent(name) + '&select=username,display_name,avatar_url,is_private&limit=1', { headers: { apikey: SRK, Authorization: 'Bearer ' + SRK } }, 6000);
    const rows = r.ok ? await r.json() : [];
    const p = Array.isArray(rows) ? rows[0] : null;
    // private profiles answer exactly like profiles that do not exist
    if (!p || p.is_private) return res.status(200).end(JSON.stringify({ ok: true, found: false }));
    const avatar = typeof p.avatar_url === 'string' && p.avatar_url.indexOf(SB + '/storage/') === 0 ? p.avatar_url : '';
    return res.status(200).end(JSON.stringify({ ok: true, found: true, name: clip(p.username, 30), display: clip(p.display_name || p.username, 30), avatar }));
  } catch (e) { return res.status(200).end(JSON.stringify({ ok: true, found: false })); }
}

async function search(req, res, G) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  const qs = req.query || {};
  if (qs.u) return profile(req, res, G);
  if (G && !(await G.allowDb('hub:' + G.clientIp(req), 60, 60000))) { res.setHeader('Cache-Control', 'no-store'); return res.status(429).end(JSON.stringify({ ok: false, error: 'slow down' })); }
  const page = Math.min(20, Math.max(1, parseInt(qs.page, 10) || 1));
  const done = (results, more) => {
    res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=120');
    return res.status(200).end(JSON.stringify({ ok: true, results: results.slice(0, 16), more: !!more, credit: 'Powered by ScriptBlox.com and Rscripts' }));
  };
  const bad = msg => { res.setHeader('Cache-Control', 'no-store'); return res.status(400).end(JSON.stringify({ ok: false, error: msg })); };

  if (qs.feed) {
    const f = FEEDS[String(qs.feed)];
    if (!f) return bad('unknown feed');
    const p = new URLSearchParams({ page: String(page), max: '12', sortBy: f.sort, order: 'desc' });
    if (f.sort === 'createdAt') p.set('order', 'desc');
    Object.keys(f.sb || {}).forEach(k => p.set(k, f.sb[k]));
    if (String(qs.feed) === 'game') {
      const pid = String(qs.placeId || '');
      if (!/^\d{1,20}$/.test(pid)) return bad('bad placeId');
      p.set('placeId', pid);
    }
    const sbp = sbGet(p, !!f.trending && page === 1);
    const rsp = f.onlySB ? Promise.resolve({ list: [], more: false }) : rsGet('scripts', new URLSearchParams(Object.assign({ page: String(page), limit: '8', sort: f.rs }, f.rsx || {})));
    const [a, b] = await Promise.all([sbp, rsp]);
    return done(weave(a.list, b.list, 16), a.more || b.more);
  }

  // plain search
  const q = clip(qs.q, 60).replace(/[^\p{L}\p{N}\s'+\-_.]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (q.length < 2) return bad('q too short');
  const [a, b] = await Promise.all([
    sbSearch(q, page),
    rsGet('search', new URLSearchParams({ q, page: String(page), limit: '6' })),
  ]);
  return done(weave(a.list, b.list, 16), a.more || b.more);
}

async function sbSearch(q, page) {
  const direct = 'https://scriptblox.com/api/script/search?' + new URLSearchParams({ q, page: String(page), max: '12' }).toString();
  const proxy = SB_PROXY + '/api/search?q=' + encodeURIComponent(q) + '&page=' + page;
  for (const url of [direct, proxy]) {
    try {
      const r = await ft(url, { headers: { Accept: 'application/json' } }, 6000);
      if (!r.ok) continue;
      const j = await r.json();
      const list = pickList(j);
      if (Array.isArray(list) && list.length) {
        return { list: list.slice(0, 12).map(mapSB).filter(m => SLUG_OK.test(m.s)), more: !!(j.result && j.result.nextPage) || list.length >= 12 };
      }
    } catch (e) { /* next address */ }
  }
  return { list: [], more: false };
}

async function lua(req, res) {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=600');
  return res.status(200).end(HUB_LUA.split('__BASE__').join(SITE));
}

// The Lua hub. String.raw keeps it exactly as written. Do not use backticks or a dollar-brace inside it.
const HUB_LUA = String.raw`-- NexScript Hub 2.0: browse and run NexScript scripts without leaving Roblox.
-- Run it from your executor:  loadstring(game:HttpGet("__BASE__/hub.lua"))()
-- Scripts come from ScriptBlox.com and Rscripts. NexScript only passes them on, so read a script before you run it.

local BASE = "__BASE__"
local VERSION = "2.0"

local env = nil
if getgenv then
	local okg, g = pcall(getgenv)
	if okg then env = g end
end
if env and env.__NEXSCRIPT_STOP then pcall(env.__NEXSCRIPT_STOP) end

local HttpService = game:GetService("HttpService")
local Players = game:GetService("Players")
local RunService = game:GetService("RunService")
local TweenService = game:GetService("TweenService")
local UserInputService = game:GetService("UserInputService")
local MarketplaceService = game:GetService("MarketplaceService")
local LocalPlayer = Players.LocalPlayer

-- blue palette
local C = {
	bg0 = Color3.fromRGB(6, 10, 24),
	bg1 = Color3.fromRGB(11, 17, 36),
	card = Color3.fromRGB(19, 29, 56),
	card2 = Color3.fromRGB(28, 42, 78),
	line = Color3.fromRGB(44, 66, 120),
	text = Color3.fromRGB(235, 242, 255),
	dim = Color3.fromRGB(140, 160, 200),
	accent = Color3.fromRGB(59, 130, 246),
	accent2 = Color3.fromRGB(96, 165, 250),
	cyan = Color3.fromRGB(34, 211, 238),
	indigo = Color3.fromRGB(99, 102, 241),
	good = Color3.fromRGB(74, 222, 128),
	warn = Color3.fromRGB(250, 204, 21),
	bad = Color3.fromRGB(248, 113, 113),
}

local conns = {}
local function track(c)
	table.insert(conns, c)
	return c
end

local function http(url)
	local ok, res = pcall(function() return game:HttpGet(url) end)
	if ok and type(res) == "string" then return res end
	return nil
end

local function decode(body)
	local ok, res = pcall(function() return HttpService:JSONDecode(body) end)
	if ok then return res end
	return nil
end

local function make(class, props, parent)
	local obj = Instance.new(class)
	for k, v in pairs(props) do obj[k] = v end
	if parent then obj.Parent = parent end
	return obj
end

local function round(parent, r)
	return make("UICorner", { CornerRadius = UDim.new(0, r) }, parent)
end

local function tween(obj, time, props, style)
	local ok, tw = pcall(function()
		return TweenService:Create(obj, TweenInfo.new(time, style or Enum.EasingStyle.Quad, Enum.EasingDirection.Out), props)
	end)
	if ok and tw then
		tw:Play()
		return tw
	end
	for k, v in pairs(props) do pcall(function() obj[k] = v end) end
	return nil
end

local function fmt(n)
	n = tonumber(n) or 0
	if n >= 1000000 then return string.format("%.1fM", n / 1000000) end
	if n >= 1000 then return string.format("%.1fK", n / 1000) end
	return tostring(math.floor(n))
end

-- saved on this device (favorites, recent, settings) when the executor can write files
local DATA_FILE = "NexScriptHub/data.json"
local canFS = (writefile and readfile and isfile) and true or false
local data = { user = "", favs = {}, recent = {}, hidePatched = false }

local function loadData()
	if not canFS then return end
	local ok, raw = pcall(function()
		if isfile(DATA_FILE) then return readfile(DATA_FILE) end
		return nil
	end)
	if ok and type(raw) == "string" then
		local d = decode(raw)
		if type(d) == "table" then
			if type(d.user) == "string" then data.user = d.user end
			if type(d.favs) == "table" then data.favs = d.favs end
			if type(d.recent) == "table" then data.recent = d.recent end
			if type(d.hidePatched) == "boolean" then data.hidePatched = d.hidePatched end
		end
	end
end

local function saveData()
	if not canFS then return end
	pcall(function()
		if makefolder and isfolder and not isfolder("NexScriptHub") then makefolder("NexScriptHub") end
		writefile(DATA_FILE, HttpService:JSONEncode(data))
	end)
end

-- download a picture and turn it into something an ImageLabel can show (only possible in executors with getcustomasset)
local function loadImage(url, name)
	local asset = getcustomasset or getsynasset
	if not (writefile and asset) then return nil end
	local body = http(url)
	if not body or #body < 64 then return nil end
	local ok = pcall(function()
		if makefolder and isfolder and not isfolder("NexScriptHub") then makefolder("NexScriptHub") end
		writefile("NexScriptHub/" .. name, body)
	end)
	if not ok then return nil end
	local ok2, res = pcall(asset, "NexScriptHub/" .. name)
	if ok2 and type(res) == "string" and res ~= "" then return res end
	return nil
end

loadData()

local function keyOf(r)
	return tostring(r.src) .. ":" .. tostring(r.s)
end

local function isFav(r)
	for _, f in ipairs(data.favs) do
		if keyOf(f) == keyOf(r) then return true end
	end
	return false
end

local function slim(r)
	return { t = r.t, g = r.g, s = r.s, src = r.src, k = r.k, v = r.v, p = r.p, u = r.u }
end

local function toggleFav(r)
	for i, f in ipairs(data.favs) do
		if keyOf(f) == keyOf(r) then
			table.remove(data.favs, i)
			saveData()
			return false
		end
	end
	table.insert(data.favs, 1, slim(r))
	while #data.favs > 60 do table.remove(data.favs) end
	saveData()
	return true
end

local function addRecent(r)
	for i, f in ipairs(data.recent) do
		if keyOf(f) == keyOf(r) then
			table.remove(data.recent, i)
			break
		end
	end
	table.insert(data.recent, 1, slim(r))
	while #data.recent > 12 do table.remove(data.recent) end
	saveData()
end

-- window size follows the screen: wide on PC and tablets, still comfortable on a phone
local camera = workspace.CurrentCamera
local vp = camera and camera.ViewportSize or Vector2.new(800, 450)
local W = math.clamp(math.floor(vp.X * 0.84), 300, 660)
local H = math.clamp(math.floor(vp.Y * 0.82), 250, 420)
local WIDE = W >= 500

local P = {
	display = LocalPlayer and LocalPlayer.DisplayName or "Player",
	name = LocalPlayer and LocalPlayer.Name or "Player",
	uid = LocalPlayer and LocalPlayer.UserId or 0,
	nex = nil,
	nexImg = nil,
	logo = nil,
}
P.rbx = "rbxthumb://type=AvatarHeadShot&id=" .. tostring(P.uid) .. "&w=150&h=150"

-- root gui
local holder = nil
if gethui then
	local okh, ui = pcall(gethui)
	if okh then holder = ui end
end
if not holder then
	local okc, core = pcall(function() return game:GetService("CoreGui") end)
	if okc then holder = core end
end
if not holder then holder = LocalPlayer:WaitForChild("PlayerGui") end

local gui = make("ScreenGui", { Name = "NexScriptHub", ResetOnSpawn = false, ZIndexBehavior = Enum.ZIndexBehavior.Sibling, IgnoreGuiInset = true })
if syn and syn.protect_gui then pcall(syn.protect_gui, gui) end
local okp = pcall(function() gui.Parent = holder end)
if not okp then gui.Parent = LocalPlayer:WaitForChild("PlayerGui") end

local spinners = {}
local pulses = {}

-- animated blue border: a stroke with a gradient that keeps turning
local function glowBorder(frame, thickness, transparency)
	local st = make("UIStroke", { Thickness = thickness, Transparency = transparency or 0, ApplyStrokeMode = Enum.ApplyStrokeMode.Border, Color = Color3.new(1, 1, 1) }, frame)
	local g = make("UIGradient", {
		Color = ColorSequence.new({
			ColorSequenceKeypoint.new(0, C.accent),
			ColorSequenceKeypoint.new(0.3, C.cyan),
			ColorSequenceKeypoint.new(0.55, C.indigo),
			ColorSequenceKeypoint.new(0.8, C.accent2),
			ColorSequenceKeypoint.new(1, C.accent),
		}),
	}, st)
	table.insert(spinners, g)
	return st
end

local logoImgs = {}
local function brandMark(parent, size, pos, anchor)
	local f = make("Frame", { Size = UDim2.new(0, size, 0, size), Position = pos, AnchorPoint = anchor or Vector2.new(0, 0), BackgroundColor3 = C.accent, BorderSizePixel = 0 }, parent)
	make("UICorner", { CornerRadius = UDim.new(0.28, 0) }, f)
	make("UIGradient", { Color = ColorSequence.new(C.accent, C.cyan), Rotation = 45 }, f)
	make("TextLabel", { Size = UDim2.new(1, 0, 1, 0), BackgroundTransparency = 1, Text = "N", TextColor3 = Color3.new(1, 1, 1), Font = Enum.Font.GothamBlack, TextScaled = true }, f)
	local img = make("ImageLabel", { Size = UDim2.new(1, 0, 1, 0), BackgroundTransparency = 1, Image = P.logo or "", ScaleType = Enum.ScaleType.Fit }, f)
	make("UICorner", { CornerRadius = UDim.new(0.28, 0) }, img)
	table.insert(logoImgs, img)
	return f
end

local function applyLogo()
	for _, img in ipairs(logoImgs) do
		pcall(function() img.Image = P.logo or "" end)
	end
end

-- round picture: a letter underneath, the real picture on top when it could be loaded
local function avatar(parent, size, pos, image, letter)
	local f = make("Frame", { Size = UDim2.new(0, size, 0, size), Position = pos, BackgroundColor3 = C.card2, BorderSizePixel = 0, ClipsDescendants = true }, parent)
	make("UICorner", { CornerRadius = UDim.new(1, 0) }, f)
	make("TextLabel", { Size = UDim2.new(1, 0, 1, 0), BackgroundTransparency = 1, Text = string.upper(string.sub(tostring(letter or "?"), 1, 1)), TextColor3 = C.text, Font = Enum.Font.GothamBold, TextScaled = true }, f)
	local img = make("ImageLabel", { Size = UDim2.new(1, 0, 1, 0), BackgroundTransparency = 1, Image = image or "", ScaleType = Enum.ScaleType.Crop }, f)
	make("UICorner", { CornerRadius = UDim.new(1, 0) }, img)
	make("UIStroke", { Thickness = 2, Color = C.accent2, Transparency = 0.2 }, f)
	return f, img
end

-- drag a frame by a handle; a tap that did not move calls onClick
local function makeDraggable(handle, target, onClick)
	local dragging, start, origin, moved = false, nil, nil, false
	track(handle.InputBegan:Connect(function(input)
		if input.UserInputType == Enum.UserInputType.MouseButton1 or input.UserInputType == Enum.UserInputType.Touch then
			dragging = true
			moved = false
			start = input.Position
			origin = target.Position
			track(input.Changed:Connect(function()
				if input.UserInputState == Enum.UserInputState.End then
					if dragging and not moved and onClick then onClick() end
					dragging = false
				end
			end))
		end
	end))
	track(UserInputService.InputChanged:Connect(function(input)
		if dragging and (input.UserInputType == Enum.UserInputType.MouseMovement or input.UserInputType == Enum.UserInputType.Touch) then
			local d = input.Position - start
			if math.abs(d.X) + math.abs(d.Y) > 8 then moved = true end
			if moved then
				target.Position = UDim2.new(origin.X.Scale, origin.X.Offset + d.X, origin.Y.Scale, origin.Y.Offset + d.Y)
			end
		end
	end))
end

local UI = {}
local S = { tab = "home", token = 0, selected = nil, open = false, order = 0, cache = {}, running = false }

-- the window: animated blue border, soft halo, body that clips everything inside
UI.win = make("Frame", {
	Name = "Window",
	Size = UDim2.new(0, W, 0, H),
	Position = UDim2.new(0.5, -W / 2, 0.5, -H / 2),
	BackgroundColor3 = C.bg1,
	BorderSizePixel = 0,
	Visible = false,
}, gui)
round(UI.win, 14)
glowBorder(UI.win, 2, 0)
UI.halo = make("Frame", { Size = UDim2.new(1, 16, 1, 16), Position = UDim2.new(0, -8, 0, -8), BackgroundTransparency = 1, ZIndex = 0 }, UI.win)
round(UI.halo, 20)
UI.haloStroke = glowBorder(UI.halo, 8, 0.85)
UI.body = make("Frame", { Size = UDim2.new(1, 0, 1, 0), BackgroundTransparency = 1, ClipsDescendants = true }, UI.win)
round(UI.body, 14)

local wash = make("Frame", { Size = UDim2.new(1, 0, 0, 96), BackgroundColor3 = C.accent, BackgroundTransparency = 0, BorderSizePixel = 0 }, UI.body)
make("UIGradient", { Rotation = 90, Transparency = NumberSequence.new({ NumberSequenceKeypoint.new(0, 0.72), NumberSequenceKeypoint.new(1, 1) }) }, wash)

-- top bar: logo, title, search, minimize, close
local titleW = WIDE and 150 or 54
UI.top = make("Frame", { Size = UDim2.new(1, 0, 0, 46), BackgroundTransparency = 1 }, UI.body)
brandMark(UI.top, 30, UDim2.new(0, 10, 0, 8))
if WIDE then
	make("TextLabel", { Size = UDim2.new(0, 100, 0, 18), Position = UDim2.new(0, 46, 0, 6), BackgroundTransparency = 1, Text = "NexScript", TextColor3 = C.text, TextXAlignment = Enum.TextXAlignment.Left, Font = Enum.Font.GothamBlack, TextSize = 16 }, UI.top)
	make("TextLabel", { Size = UDim2.new(0, 100, 0, 14), Position = UDim2.new(0, 46, 0, 24), BackgroundTransparency = 1, Text = "HUB  v" .. VERSION, TextColor3 = C.accent2, TextXAlignment = Enum.TextXAlignment.Left, Font = Enum.Font.GothamMedium, TextSize = 11 }, UI.top)
end
UI.drag = make("Frame", { Size = UDim2.new(0, titleW - 4, 1, 0), BackgroundTransparency = 1, Active = true }, UI.top)

local searchX = titleW + 6
UI.box = make("TextBox", {
	Size = UDim2.new(1, -(searchX + 128), 0, 30),
	Position = UDim2.new(0, searchX, 0, 8),
	BackgroundColor3 = C.card,
	Text = "",
	PlaceholderText = "Search scripts...",
	PlaceholderColor3 = C.dim,
	TextColor3 = C.text,
	ClearTextOnFocus = false,
	Font = Enum.Font.Gotham,
	TextSize = 13,
	TextXAlignment = Enum.TextXAlignment.Left,
}, UI.top)
round(UI.box, 8)
make("UIPadding", { PaddingLeft = UDim.new(0, 10), PaddingRight = UDim.new(0, 8) }, UI.box)

local function topBtn(text, x, w, bg)
	local b = make("TextButton", { Size = UDim2.new(0, w, 0, 30), Position = UDim2.new(1, x, 0, 8), BackgroundColor3 = bg, Text = text, TextColor3 = C.text, Font = Enum.Font.GothamBold, TextSize = 13, AutoButtonColor = true, BorderSizePixel = 0 }, UI.top)
	round(b, 8)
	return b
end
UI.goBtn = topBtn("Go", -120, 38, C.accent)
UI.minBtn = topBtn("", -78, 34, C.card)
UI.closeBtn = topBtn("X", -40, 32, C.card)
-- the "_" minimize mark, drawn as a bar so it is crisp on every screen
local bar = make("Frame", { Size = UDim2.new(0, 14, 0, 3), Position = UDim2.new(0.5, -7, 0.5, 5), BackgroundColor3 = C.text, BorderSizePixel = 0 }, UI.minBtn)
round(bar, 2)

-- tabs
UI.tabs = make("ScrollingFrame", {
	Size = UDim2.new(1, -16, 0, 34),
	Position = UDim2.new(0, 8, 0, 48),
	BackgroundTransparency = 1,
	BorderSizePixel = 0,
	ScrollBarThickness = 0,
	CanvasSize = UDim2.new(0, 0, 0, 0),
	AutomaticCanvasSize = Enum.AutomaticSize.X,
	ScrollingDirection = Enum.ScrollingDirection.X,
}, UI.body)
make("UIListLayout", { FillDirection = Enum.FillDirection.Horizontal, Padding = UDim.new(0, 6), SortOrder = Enum.SortOrder.LayoutOrder, VerticalAlignment = Enum.VerticalAlignment.Center }, UI.tabs)

-- content + status line
UI.content = make("ScrollingFrame", {
	Size = UDim2.new(1, -16, 1, -112),
	Position = UDim2.new(0, 8, 0, 86),
	BackgroundTransparency = 1,
	BorderSizePixel = 0,
	ScrollBarThickness = 3,
	ScrollBarImageColor3 = C.accent,
	CanvasSize = UDim2.new(0, 0, 0, 0),
	AutomaticCanvasSize = Enum.AutomaticSize.Y,
}, UI.body)
make("UIListLayout", { Padding = UDim.new(0, 8), SortOrder = Enum.SortOrder.LayoutOrder }, UI.content)
make("UIPadding", { PaddingRight = UDim.new(0, 6), PaddingBottom = UDim.new(0, 8) }, UI.content)

UI.status = make("TextLabel", {
	Size = UDim2.new(1, -20, 0, 20),
	Position = UDim2.new(0, 10, 1, -24),
	BackgroundTransparency = 1,
	Text = "",
	TextColor3 = C.dim,
	TextXAlignment = Enum.TextXAlignment.Left,
	TextTruncate = Enum.TextTruncate.AtEnd,
	Font = Enum.Font.Gotham,
	TextSize = 11,
}, UI.body)
local DEFAULT_STATUS = "Powered by ScriptBlox.com and Rscripts. Read a script before you run it."
local function say(text, bad)
	UI.status.Text = text or DEFAULT_STATUS
	UI.status.TextColor3 = bad and C.bad or C.dim
end
say()

-- content building blocks
local function clearContent()
	for _, c in ipairs(UI.content:GetChildren()) do
		if not (c:IsA("UIListLayout") or c:IsA("UIPadding")) then c:Destroy() end
	end
	S.order = 0
end

local function nextOrder()
	S.order = S.order + 1
	return S.order
end

local function addHeader(text)
	return make("TextLabel", { Size = UDim2.new(1, 0, 0, 22), BackgroundTransparency = 1, Text = text, TextColor3 = C.text, TextXAlignment = Enum.TextXAlignment.Left, Font = Enum.Font.GothamBold, TextSize = 15, LayoutOrder = nextOrder() }, UI.content)
end

local function addNote(text, color)
	return make("TextLabel", { Size = UDim2.new(1, 0, 0, 18), AutomaticSize = Enum.AutomaticSize.Y, BackgroundTransparency = 1, Text = text, TextColor3 = color or C.dim, TextWrapped = true, TextXAlignment = Enum.TextXAlignment.Left, TextYAlignment = Enum.TextYAlignment.Top, Font = Enum.Font.Gotham, TextSize = 12, LayoutOrder = nextOrder() }, UI.content)
end

local function addGrid()
	local grid = make("Frame", { Size = UDim2.new(1, 0, 0, 0), AutomaticSize = Enum.AutomaticSize.Y, BackgroundTransparency = 1, LayoutOrder = nextOrder() }, UI.content)
	make("UIGridLayout", {
		CellSize = WIDE and UDim2.new(0.5, -4, 0, 66) or UDim2.new(1, 0, 0, 66),
		CellPadding = UDim2.new(0, 8, 0, 8),
		SortOrder = Enum.SortOrder.LayoutOrder,
	}, grid)
	return grid
end

local function addButton(text, bg, onClick, w)
	local b = make("TextButton", { Size = UDim2.new(0, w or 160, 0, 34), BackgroundColor3 = bg or C.accent, Text = text, TextColor3 = Color3.new(1, 1, 1), Font = Enum.Font.GothamBold, TextSize = 13, AutoButtonColor = true, BorderSizePixel = 0, LayoutOrder = nextOrder() }, UI.content)
	round(b, 9)
	b.MouseButton1Click:Connect(onClick)
	return b
end

local function tagLabel(parent, text, color, order)
	local t = make("TextLabel", { AutomaticSize = Enum.AutomaticSize.X, Size = UDim2.new(0, 0, 0, 16), BackgroundColor3 = color, BackgroundTransparency = 0.82, Text = text, TextColor3 = color, Font = Enum.Font.GothamBold, TextSize = 10, LayoutOrder = order, BorderSizePixel = 0 }, parent)
	round(t, 5)
	make("UIPadding", { PaddingLeft = UDim.new(0, 6), PaddingRight = UDim.new(0, 6) }, t)
	return t
end

local openSheet

local function addCard(grid, r, order)
	local card = make("TextButton", { BackgroundColor3 = C.card, Text = "", AutoButtonColor = false, LayoutOrder = order, BorderSizePixel = 0 }, grid)
	round(card, 10)
	make("UIStroke", { Thickness = 1, Color = C.line, Transparency = 0.5 }, card)
	local stripe = make("Frame", { Size = UDim2.new(0, 3, 1, -16), Position = UDim2.new(0, 0, 0, 8), BackgroundColor3 = (r.p == 1) and C.bad or C.accent, BorderSizePixel = 0 }, card)
	round(stripe, 2)
	make("TextLabel", { Size = UDim2.new(1, -20, 0, 20), Position = UDim2.new(0, 12, 0, 6), BackgroundTransparency = 1, Text = tostring(r.t or "Untitled"), TextColor3 = C.text, TextXAlignment = Enum.TextXAlignment.Left, TextTruncate = Enum.TextTruncate.AtEnd, Font = Enum.Font.GothamBold, TextSize = 13 }, card)
	make("TextLabel", { Size = UDim2.new(1, -20, 0, 16), Position = UDim2.new(0, 12, 0, 26), BackgroundTransparency = 1, Text = tostring(r.g or "") .. "  -  " .. fmt(r.u) .. " views", TextColor3 = C.dim, TextXAlignment = Enum.TextXAlignment.Left, TextTruncate = Enum.TextTruncate.AtEnd, Font = Enum.Font.Gotham, TextSize = 11 }, card)
	local tags = make("Frame", { Size = UDim2.new(1, -20, 0, 16), Position = UDim2.new(0, 12, 0, 44), BackgroundTransparency = 1 }, card)
	make("UIListLayout", { FillDirection = Enum.FillDirection.Horizontal, Padding = UDim.new(0, 4), SortOrder = Enum.SortOrder.LayoutOrder }, tags)
	if r.v == 1 then tagLabel(tags, "VERIFIED", C.good, 1) end
	tagLabel(tags, r.k == 1 and "NO KEY" or "KEY", r.k == 1 and C.accent2 or C.warn, 2)
	if r.p == 1 then tagLabel(tags, "PATCHED", C.bad, 3) end
	if r.src == "RScripts" then tagLabel(tags, "RSCRIPTS", C.cyan, 4) end
	card.MouseButton1Click:Connect(function() openSheet(r) end)
	return card
end

-- script sheet: details + Run / Copy / Save / Close
local SW = math.min(W - 24, 440)
UI.sheetBg = make("TextButton", { Size = UDim2.new(1, 0, 1, 0), BackgroundColor3 = Color3.new(0, 0, 0), BackgroundTransparency = 0.4, Text = "", AutoButtonColor = false, Visible = false, ZIndex = 30, BorderSizePixel = 0 }, UI.body)
UI.sheet = make("Frame", { Size = UDim2.new(0, SW, 0, 218), AnchorPoint = Vector2.new(0.5, 0.5), Position = UDim2.new(0.5, 0, 0.5, 0), BackgroundColor3 = C.card, BorderSizePixel = 0, Active = true }, UI.sheetBg)
round(UI.sheet, 14)
glowBorder(UI.sheet, 1.5, 0.1)
UI.sTitle = make("TextLabel", { Size = UDim2.new(1, -24, 0, 40), Position = UDim2.new(0, 12, 0, 10), BackgroundTransparency = 1, Text = "", TextColor3 = C.text, TextWrapped = true, TextXAlignment = Enum.TextXAlignment.Left, TextYAlignment = Enum.TextYAlignment.Top, Font = Enum.Font.GothamBold, TextSize = 15 }, UI.sheet)
UI.sMeta = make("TextLabel", { Size = UDim2.new(1, -24, 0, 30), Position = UDim2.new(0, 12, 0, 52), BackgroundTransparency = 1, Text = "", TextColor3 = C.dim, TextWrapped = true, TextXAlignment = Enum.TextXAlignment.Left, TextYAlignment = Enum.TextYAlignment.Top, Font = Enum.Font.Gotham, TextSize = 12 }, UI.sheet)
UI.sMsg = make("TextLabel", { Size = UDim2.new(1, -24, 0, 20), Position = UDim2.new(0, 12, 0, 86), BackgroundTransparency = 1, Text = "", TextColor3 = C.good, TextXAlignment = Enum.TextXAlignment.Left, TextTruncate = Enum.TextTruncate.AtEnd, Font = Enum.Font.GothamMedium, TextSize = 12 }, UI.sheet)
UI.sBtns = make("Frame", { Size = UDim2.new(1, -24, 0, 84), Position = UDim2.new(0, 12, 0, 118), BackgroundTransparency = 1 }, UI.sheet)
make("UIGridLayout", { CellSize = UDim2.new(0.5, -4, 0, 38), CellPadding = UDim2.new(0, 8, 0, 8), SortOrder = Enum.SortOrder.LayoutOrder }, UI.sBtns)
local function sheetBtn(text, bg, order)
	local b = make("TextButton", { BackgroundColor3 = bg, Text = text, TextColor3 = Color3.new(1, 1, 1), Font = Enum.Font.GothamBold, TextSize = 13, AutoButtonColor = true, LayoutOrder = order, BorderSizePixel = 0 }, UI.sBtns)
	round(b, 9)
	return b
end
UI.bRun = sheetBtn("Run script", C.accent, 1)
UI.bCopy = sheetBtn("Copy loadstring", C.card2, 2)
UI.bSave = sheetBtn("Save", C.card2, 3)
UI.bClose = sheetBtn("Close", C.card2, 4)

local function sheetMsg(text, bad)
	UI.sMsg.Text = text
	UI.sMsg.TextColor3 = bad and C.bad or C.good
end

local function rawUrl(r)
	return BASE .. "/script/raw/" .. HttpService:UrlEncode(tostring(r.s)) .. "?source=" .. HttpService:UrlEncode(tostring(r.src or "ScriptBlox"))
end

local BAD = {
	"roblosecurity", "getauthticket", "cookiesservice",
	"discord.com/api/webhooks", "discordapp.com/api/webhooks",
	"webhook.site", "grabify", "iplogger", "requestbin",
}

local function looksBad(code)
	local low = string.lower(code)
	for _, p in ipairs(BAD) do
		if string.find(low, p, 1, true) then return p end
	end
	return nil
end

local function refreshSave()
	UI.bSave.Text = (S.selected and isFav(S.selected)) and "Saved (tap to remove)" or "Save"
end

openSheet = function(r)
	S.selected = r
	UI.sTitle.Text = tostring(r.t or "Untitled")
	local tags = {}
	if r.v == 1 then table.insert(tags, "verified") end
	table.insert(tags, r.k == 1 and "no key" or "key system")
	if r.p == 1 then table.insert(tags, "PATCHED") end
	UI.sMeta.Text = tostring(r.g or "") .. "\n" .. table.concat(tags, ", ") .. "  |  " .. tostring(r.src) .. "  |  " .. fmt(r.u) .. " views"
	sheetMsg("", false)
	refreshSave()
	UI.sheetBg.Visible = true
end

local function closeSheet()
	UI.sheetBg.Visible = false
	S.selected = nil
end

UI.bClose.MouseButton1Click:Connect(closeSheet)
UI.sheetBg.MouseButton1Click:Connect(closeSheet)

UI.bSave.MouseButton1Click:Connect(function()
	if not S.selected then return end
	local on = toggleFav(S.selected)
	refreshSave()
	sheetMsg(on and "Saved to your list." or "Removed from your list.", false)
	if S.tab == "saved" and S.rerender then S.rerender() end
end)

UI.bCopy.MouseButton1Click:Connect(function()
	local r = S.selected
	if not r then return end
	if setclipboard then
		setclipboard('loadstring(game:HttpGet("' .. rawUrl(r) .. '"))()')
		sheetMsg("Copied the loadstring line.", false)
	else
		sheetMsg("Your executor has no clipboard function.", true)
	end
end)

UI.bRun.MouseButton1Click:Connect(function()
	local r = S.selected
	if not r or S.running then return end
	S.running = true
	sheetMsg("Downloading...", false)
	task.spawn(function()
		local code = http(rawUrl(r))
		if not code or #code < 2 then
			S.running = false
			sheetMsg("Could not download that script.", true)
			return
		end
		local bad = looksBad(code)
		if bad then
			S.running = false
			sheetMsg("Blocked: it looks like it steals data (" .. bad .. ").", true)
			return
		end
		if not loadstring then
			S.running = false
			sheetMsg("Your executor has no loadstring.", true)
			return
		end
		local fn, err = loadstring(code)
		if not fn then
			S.running = false
			sheetMsg("The script has an error: " .. tostring(err), true)
			return
		end
		addRecent(r)
		S.running = false
		sheetMsg("Running: " .. tostring(r.t), false)
		task.spawn(function()
			local ok, e = pcall(fn)
			if not ok then sheetMsg("Script error: " .. tostring(e), true) end
		end)
	end)
end)

-- ---------- talking to NexScript ----------
local function fetchHub(qs)
	local body = http(BASE .. "/api/hub?" .. qs)
	if not body then return nil, "Could not reach NexScript. Try again." end
	local d = decode(body)
	if type(d) ~= "table" or d.ok ~= true or type(d.results) ~= "table" then return nil, "Unexpected answer from NexScript." end
	return d
end

-- shows your NexScript name and picture (public profiles only, nothing is verified or logged in)
local function linkUser(name)
	local body = http(BASE .. "/api/hub?u=" .. HttpService:UrlEncode(name))
	local d = body and decode(body)
	if type(d) ~= "table" or not d.found then return false end
	P.nex = { name = tostring(d.name), display = tostring(d.display or d.name) }
	P.nexImg = nil
	if type(d.avatar) == "string" and d.avatar ~= "" then P.nexImg = loadImage(d.avatar, "pp.png") end
	data.user = P.nex.name
	saveData()
	return true
end

-- ---------- views ----------
local VIEWS = {}
local render

local function fillGrid(grid, list, limit)
	local n = 0
	for _, r in ipairs(list) do
		if type(r) == "table" and r.s and not (data.hidePatched and r.p == 1) then
			if limit and n >= limit then break end
			n = n + 1
			addCard(grid, r, n)
		end
	end
	return n
end

local function feedView(title, qs, tk)
	local hdr = addHeader(title)
	local grid = addGrid()
	local note = addNote("Loading...")
	local moreBtn = nil
	local page = 1
	local count = 0
	local load
	load = function()
		local d, err = fetchHub(qs .. "&page=" .. page)
		if S.token ~= tk then return end
		if note then
			note:Destroy()
			note = nil
		end
		if not d then
			note = addNote(err or "Failed.", C.bad)
			return
		end
		local added = 0
		for _, r in ipairs(d.results) do
			if type(r) == "table" and r.s and not (data.hidePatched and r.p == 1) then
				count = count + 1
				added = added + 1
				addCard(grid, r, count)
			end
		end
		if count == 0 then note = addNote("Nothing here yet.") end
		if moreBtn then
			moreBtn:Destroy()
			moreBtn = nil
		end
		if d.more and added > 0 then
			moreBtn = addButton("Load more", C.card2, function()
				if moreBtn then moreBtn.Text = "Loading..." end
				page = page + 1
				task.spawn(load)
			end, 140)
		end
	end
	task.spawn(load)
	return hdr
end

local function homeSection(title, feed, tk)
	addHeader(title)
	local grid = addGrid()
	local note = addNote("Loading...")
	local function paint(list)
		if S.token ~= tk then return end
		if note then
			note:Destroy()
			note = nil
		end
		if fillGrid(grid, list, 6) == 0 then note = addNote("Nothing here yet.") end
	end
	if S.cache[feed] then
		paint(S.cache[feed])
		return
	end
	task.spawn(function()
		local d, err = fetchHub("feed=" .. feed .. "&page=1")
		if d then S.cache[feed] = d.results end
		if S.token ~= tk then return end
		if d then
			paint(d.results)
		elseif note then
			note.Text = err or "Failed."
			note.TextColor3 = C.bad
		end
	end)
end

local function profileCard()
	local card = make("Frame", { Size = UDim2.new(1, 0, 0, 82), BackgroundColor3 = C.card, BorderSizePixel = 0, LayoutOrder = nextOrder() }, UI.content)
	round(card, 12)
	glowBorder(card, 1.5, 0.4)
	avatar(card, 54, UDim2.new(0, 14, 0.5, -27), P.rbx, P.display)
	local right = P.nex and 62 or 14
	make("TextLabel", { Size = UDim2.new(1, -(76 + right), 0, 22), Position = UDim2.new(0, 78, 0, 12), BackgroundTransparency = 1, Text = "Welcome, " .. P.display, TextColor3 = C.text, TextXAlignment = Enum.TextXAlignment.Left, TextTruncate = Enum.TextTruncate.AtEnd, Font = Enum.Font.GothamBlack, TextSize = 16 }, card)
	local who = "@" .. P.name
	if P.nex then who = who .. "  -  NexScript: " .. P.nex.name else who = who .. "  -  link NexScript in Settings" end
	make("TextLabel", { Size = UDim2.new(1, -(76 + right), 0, 16), Position = UDim2.new(0, 78, 0, 36), BackgroundTransparency = 1, Text = who, TextColor3 = C.dim, TextXAlignment = Enum.TextXAlignment.Left, TextTruncate = Enum.TextTruncate.AtEnd, Font = Enum.Font.Gotham, TextSize = 12 }, card)
	make("TextLabel", { Size = UDim2.new(1, -(76 + right), 0, 16), Position = UDim2.new(0, 78, 0, 55), BackgroundTransparency = 1, Text = tostring(#data.favs) .. " saved  -  " .. tostring(#data.recent) .. " recent", TextColor3 = C.accent2, TextXAlignment = Enum.TextXAlignment.Left, Font = Enum.Font.GothamMedium, TextSize = 11 }, card)
	if P.nex then avatar(card, 42, UDim2.new(1, -54, 0.5, -21), P.nexImg, P.nex.display) end
end

VIEWS.home = function(tk)
	profileCard()
	homeSection("Trending now", "trending", tk)
	homeSection("Keyless picks", "keyless", tk)
	if #data.recent > 0 then
		addHeader("Recently run")
		fillGrid(addGrid(), data.recent, 6)
	end
end

VIEWS.game = function(tk)
	local pid = game.PlaceId
	if not pid or pid == 0 then
		addHeader("This game")
		addNote("You are not inside a game right now.")
		return
	end
	local hdr = feedView("Scripts for this game", "feed=game&placeId=" .. tostring(pid), tk)
	task.spawn(function()
		local ok, info = pcall(function() return MarketplaceService:GetProductInfo(pid) end)
		if ok and type(info) == "table" and info.Name and S.token == tk then hdr.Text = "Scripts for: " .. tostring(info.Name) end
	end)
end

VIEWS.trending = function(tk) feedView("Trending", "feed=trending", tk) end
VIEWS.newest = function(tk) feedView("Newest", "feed=newest", tk) end
VIEWS.keyless = function(tk) feedView("Keyless (no key system)", "feed=keyless", tk) end
VIEWS.verified = function(tk) feedView("Verified", "feed=verified", tk) end

VIEWS.search = function(tk)
	local q = S.query or ""
	if #q < 2 then
		addHeader("Search")
		addNote("Type in the search box above, then press Go.")
		return
	end
	feedView('Results for "' .. q .. '"', "q=" .. HttpService:UrlEncode(q), tk)
end

VIEWS.saved = function(tk)
	addHeader("Saved scripts")
	if #data.favs == 0 then
		addNote("Nothing saved yet. Open a script and tap Save.")
		return
	end
	fillGrid(addGrid(), data.favs, nil)
end

VIEWS.settings = function(tk)
	addHeader("NexScript account")
	if P.nex then
		addNote("Linked to " .. P.nex.name .. ". Your name and picture show on the welcome card.")
	else
		addNote("Type your NexScript username to show your name and picture here. This only reads your public profile. It does not log you in.")
	end
	local row = make("Frame", { Size = UDim2.new(1, 0, 0, 34), BackgroundTransparency = 1, LayoutOrder = nextOrder() }, UI.content)
	local tb = make("TextBox", { Size = UDim2.new(1, -96, 1, 0), BackgroundColor3 = C.card, Text = data.user or "", PlaceholderText = "NexScript username", PlaceholderColor3 = C.dim, TextColor3 = C.text, ClearTextOnFocus = false, Font = Enum.Font.Gotham, TextSize = 13, TextXAlignment = Enum.TextXAlignment.Left }, row)
	round(tb, 8)
	make("UIPadding", { PaddingLeft = UDim.new(0, 10) }, tb)
	local lb = make("TextButton", { Size = UDim2.new(0, 88, 1, 0), Position = UDim2.new(1, -88, 0, 0), BackgroundColor3 = C.accent, Text = "Link", TextColor3 = Color3.new(1, 1, 1), Font = Enum.Font.GothamBold, TextSize = 13, BorderSizePixel = 0 }, row)
	round(lb, 8)
	local msg = addNote("")
	lb.MouseButton1Click:Connect(function()
		local name = string.gsub(tb.Text, "%s", "")
		if name == "" then
			data.user = ""
			P.nex = nil
			P.nexImg = nil
			saveData()
			msg.Text = "Unlinked."
			msg.TextColor3 = C.dim
			return
		end
		msg.Text = "Looking..."
		msg.TextColor3 = C.dim
		task.spawn(function()
			local ok = linkUser(name)
			if S.token ~= tk then return end
			if ok then
				msg.Text = "Linked to " .. P.nex.name .. "."
				msg.TextColor3 = C.good
			else
				msg.Text = "No public profile with that name."
				msg.TextColor3 = C.bad
			end
		end)
	end)

	addHeader("Preferences")
	local tgl = nil
	tgl = addButton(data.hidePatched and "Hide patched scripts: ON" or "Hide patched scripts: OFF", data.hidePatched and C.accent or C.card2, function()
		data.hidePatched = not data.hidePatched
		saveData()
		tgl.Text = data.hidePatched and "Hide patched scripts: ON" or "Hide patched scripts: OFF"
		tgl.BackgroundColor3 = data.hidePatched and C.accent or C.card2
	end, 230)

	addHeader("Saved data")
	if canFS then
		addNote("Your saved scripts and recent list are kept on this device.")
	else
		addNote("Your executor cannot save files, so your list lasts until you close the hub.")
	end
	addButton("Clear saved and recent", C.card2, function()
		data.favs = {}
		data.recent = {}
		saveData()
		say("Cleared your saved and recent lists.")
	end, 200)

	addHeader("About")
	local exName = "unknown"
	if identifyexecutor then
		local okx, nx = pcall(identifyexecutor)
		if okx and nx then exName = tostring(nx) end
	end
	addNote("NexScript Hub v" .. VERSION .. "\nExecutor: " .. exName .. "\nPlace id: " .. tostring(game.PlaceId) .. "\n" .. BASE)
	addButton("Copy site link", C.card2, function()
		if setclipboard then
			setclipboard(BASE)
			say("Copied the NexScript link.")
		else
			say("This executor has no clipboard function.", true)
		end
	end, 160)
end

-- ---------- tabs ----------
UI.tabBtns = {}
local TABS = {
	{ "home", "Home" }, { "game", "This game" }, { "trending", "Trending" }, { "newest", "Newest" },
	{ "keyless", "Keyless" }, { "verified", "Verified" }, { "search", "Search" }, { "saved", "Saved" }, { "settings", "Settings" },
}

render = function(id)
	S.token = S.token + 1
	local tk = S.token
	S.tab = id
	clearContent()
	UI.content.CanvasPosition = Vector2.new(0, 0)
	for tid, b in pairs(UI.tabBtns) do
		local on = tid == id
		b.BackgroundColor3 = on and C.accent or C.card
		b.TextColor3 = on and Color3.new(1, 1, 1) or C.dim
	end
	local ok, err = pcall(VIEWS[id] or VIEWS.home, tk)
	if not ok then addNote("Something went wrong: " .. tostring(err), C.bad) end
end
S.rerender = function() render(S.tab) end

for i, t in ipairs(TABS) do
	local b = make("TextButton", { Size = UDim2.new(0, 0, 0, 28), AutomaticSize = Enum.AutomaticSize.X, BackgroundColor3 = C.card, Text = t[2], TextColor3 = C.dim, Font = Enum.Font.GothamMedium, TextSize = 12, AutoButtonColor = true, LayoutOrder = i, BorderSizePixel = 0 }, UI.tabs)
	round(b, 14)
	make("UIPadding", { PaddingLeft = UDim.new(0, 14), PaddingRight = UDim.new(0, 14) }, b)
	b.MouseButton1Click:Connect(function() render(t[1]) end)
	UI.tabBtns[t[1]] = b
end

local function doSearch()
	local q = string.gsub(UI.box.Text, "^%s+", "")
	q = string.gsub(q, "%s+$", "")
	if #q < 2 then
		say("Type at least 2 letters.", true)
		return
	end
	S.query = q
	say()
	render("search")
end
UI.goBtn.MouseButton1Click:Connect(doSearch)
track(UI.box.FocusLost:Connect(function(enter)
	if enter then doSearch() end
end))

-- ---------- floating logo (toggle), minimize, close ----------
UI.fab = make("TextButton", { Name = "Toggle", Size = UDim2.new(0, 52, 0, 52), Position = UDim2.new(0, 14, 0.5, -26), BackgroundColor3 = C.bg1, Text = "", AutoButtonColor = false, Visible = false, BorderSizePixel = 0, ZIndex = 40 }, gui)
round(UI.fab, 26)
glowBorder(UI.fab, 2.5, 0)
brandMark(UI.fab, 34, UDim2.new(0.5, 0, 0.5, 0), Vector2.new(0.5, 0.5))
UI.fabHit = make("TextButton", { Size = UDim2.new(1, 0, 1, 0), BackgroundTransparency = 1, Text = "", AutoButtonColor = false, ZIndex = 5 }, UI.fab)

local function setOpen(on)
	S.open = on
	UI.win.Visible = on
end

local function stop()
	for _, c in ipairs(conns) do pcall(function() c:Disconnect() end) end
	conns = {}
	pcall(function() gui:Destroy() end)
	if env then env.__NEXSCRIPT_STOP = nil end
end
if env then env.__NEXSCRIPT_STOP = stop end

makeDraggable(UI.drag, UI.win, nil)
makeDraggable(UI.fabHit, UI.fab, function()
	if S.ready then setOpen(not S.open) end
end)
UI.minBtn.MouseButton1Click:Connect(function() setOpen(false) end)
UI.closeBtn.MouseButton1Click:Connect(stop)
track(UserInputService.InputBegan:Connect(function(input, gp)
	if gp then return end
	if input.KeyCode == Enum.KeyCode.RightControl and S.ready then setOpen(not S.open) end
end))

-- border animation: the gradient keeps turning, the halo breathes
local t0 = os.clock()
local lastPrune = t0
track(RunService.Heartbeat:Connect(function()
	local now = os.clock()
	local rot = ((now - t0) * 60) % 360
	for _, g in ipairs(spinners) do g.Rotation = rot end
	UI.haloStroke.Transparency = 0.82 + 0.1 * math.sin(now * 2)
	if S.pulse then S.pulse(now) end
	if now - lastPrune > 3 then
		lastPrune = now
		for i = #spinners, 1, -1 do
			if not spinners[i].Parent then table.remove(spinners, i) end
		end
	end
end))

-- ---------- loading screen + welcome ----------
local function runLoader()
	local L = make("Frame", { Name = "Loader", Size = UDim2.new(0, W, 0, H), Position = UDim2.new(0.5, -W / 2, 0.5, -H / 2), BackgroundColor3 = C.bg0, BorderSizePixel = 0, ZIndex = 50 }, gui)
	round(L, 14)
	glowBorder(L, 2, 0)
	make("UIGradient", { Color = ColorSequence.new(C.bg1, C.bg0), Rotation = 90 }, L)
	local skip = make("TextButton", { Size = UDim2.new(1, 0, 1, 0), BackgroundTransparency = 1, Text = "", AutoButtonColor = false, ZIndex = 60 }, L)
	skip.MouseButton1Click:Connect(function() S.skip = true end)

	local A = make("Frame", { Size = UDim2.new(1, 0, 1, 0), BackgroundTransparency = 1 }, L)
	local logo = brandMark(A, 66, UDim2.new(0.5, 0, 0.32, 0), Vector2.new(0.5, 0.5))
	S.pulse = function(now)
		local s = 66 + 5 * math.sin(now * 3.2)
		logo.Size = UDim2.new(0, s, 0, s)
	end
	make("TextLabel", { Size = UDim2.new(1, 0, 0, 28), Position = UDim2.new(0, 0, 0.5, 0), BackgroundTransparency = 1, Text = "NexScript Hub", TextColor3 = C.text, Font = Enum.Font.GothamBlack, TextSize = 22 }, A)
	local stepText = make("TextLabel", { Size = UDim2.new(1, 0, 0, 18), Position = UDim2.new(0, 0, 0.5, 30), BackgroundTransparency = 1, Text = "Starting...", TextColor3 = C.dim, Font = Enum.Font.Gotham, TextSize = 12 }, A)
	local track0 = make("Frame", { Size = UDim2.new(0.56, 0, 0, 6), Position = UDim2.new(0.22, 0, 0.5, 58), BackgroundColor3 = C.card, BorderSizePixel = 0 }, A)
	round(track0, 3)
	local fill = make("Frame", { Size = UDim2.new(0.05, 0, 1, 0), BackgroundColor3 = C.accent, BorderSizePixel = 0 }, track0)
	round(fill, 3)
	make("UIGradient", { Color = ColorSequence.new(C.accent, C.cyan) }, fill)
	make("TextLabel", { Size = UDim2.new(1, 0, 0, 16), Position = UDim2.new(0, 0, 1, -24), BackgroundTransparency = 1, Text = "Tap to skip", TextColor3 = C.dim, Font = Enum.Font.Gotham, TextSize = 10 }, A)

	local function step(p, text)
		stepText.Text = text
		tween(fill, 0.4, { Size = UDim2.new(p, 0, 1, 0) })
	end

	local start = os.clock()
	local pending = 0
	local function bg(fn)
		pending = pending + 1
		task.spawn(function()
			pcall(fn)
			pending = pending - 1
		end)
	end

	step(0.2, "Loading the logo...")
	bg(function()
		P.logo = loadImage(BASE .. "/android-chrome-192x192.png", "logo.png")
		applyLogo()
	end)
	step(0.4, "Checking your profile...")
	if data.user ~= "" then bg(function() linkUser(data.user) end) end
	step(0.65, "Loading scripts...")
	bg(function()
		local d = fetchHub("feed=trending&page=1")
		if d then S.cache.trending = d.results end
	end)
	bg(function()
		local d = fetchHub("feed=keyless&page=1")
		if d then S.cache.keyless = d.results end
	end)
	local waited = 0
	while pending > 0 and waited < 8 and not S.skip do
		task.wait(0.1)
		waited = waited + 0.1
	end
	step(1, "Ready")
	while os.clock() - start < 1.5 and not S.skip do task.wait(0.05) end

	-- welcome
	S.skip = false
	A.Visible = false
	local B = make("Frame", { Size = UDim2.new(1, 0, 1, 0), BackgroundTransparency = 1 }, L)
	local both = P.nex ~= nil
	local ax = both and -78 or -35
	avatar(B, 70, UDim2.new(0.5, ax, 0.14, 0), P.rbx, P.display)
	if both then avatar(B, 70, UDim2.new(0.5, 8, 0.14, 0), P.nexImg, P.nex.display) end
	make("TextLabel", { Size = UDim2.new(1, -20, 0, 30), Position = UDim2.new(0, 10, 0.55, 0), BackgroundTransparency = 1, Text = "Welcome, " .. P.display, TextColor3 = C.text, TextTruncate = Enum.TextTruncate.AtEnd, Font = Enum.Font.GothamBlack, TextSize = 22 }, B)
	local sub = "@" .. P.name
	if both then sub = sub .. "  /  NexScript: " .. P.nex.name end
	make("TextLabel", { Size = UDim2.new(1, -20, 0, 18), Position = UDim2.new(0, 10, 0.55, 32), BackgroundTransparency = 1, Text = sub, TextColor3 = C.accent2, TextTruncate = Enum.TextTruncate.AtEnd, Font = Enum.Font.GothamMedium, TextSize = 13 }, B)
	make("TextLabel", { Size = UDim2.new(1, -20, 0, 16), Position = UDim2.new(0, 10, 0.55, 54), BackgroundTransparency = 1, Text = both and "Good to see you again." or "Tip: link your NexScript account in Settings.", TextColor3 = C.dim, Font = Enum.Font.Gotham, TextSize = 11 }, B)
	S.pulse = nil
	local shown = os.clock()
	while os.clock() - shown < 1.8 and not S.skip do task.wait(0.05) end

	-- reveal the hub with a small pop
	UI.win.Visible = true
	UI.win.Size = UDim2.new(0, W * 0.92, 0, H * 0.92)
	UI.win.Position = UDim2.new(0.5, -W * 0.46, 0.5, -H * 0.46)
	tween(UI.win, 0.3, { Size = UDim2.new(0, W, 0, H), Position = UDim2.new(0.5, -W / 2, 0.5, -H / 2) }, Enum.EasingStyle.Back)
	L:Destroy()
	S.ready = true
	UI.fab.Visible = true
	setOpen(true)
	render("home")
end

task.spawn(function()
	local ok, err = pcall(runLoader)
	if not ok then
		S.pulse = nil
		pcall(function()
			local l = gui:FindFirstChild("Loader")
			if l then l:Destroy() end
		end)
		S.ready = true
		UI.win.Size = UDim2.new(0, W, 0, H)
		UI.win.Position = UDim2.new(0.5, -W / 2, 0.5, -H / 2)
		UI.fab.Visible = true
		setOpen(true)
		render("home")
		say("Started without the intro: " .. tostring(err), true)
	end
end)
`;

module.exports = { search, lua, HUB_LUA };
