// NexScript in-game hub: search scripts from inside a Roblox game (through an executor), without leaving the app.
//   GET /api/hub?q=<words>  -> { ok, results: [{ t, g, s, src, k, v, p, u }], credit }   (at most 12 results)
//   GET /hub.lua            -> the Lua loader:  loadstring(game:HttpGet("https://nexscript-official.vercel.app/hub.lua"))()
// Both are served by api/push.js (action=hub / action=hublua) so they do not use up another Vercel function.
// vercel.json maps /api/hub and /hub.lua to them. No login is needed. Results are public ScriptBlox/Rscripts data.
// The Lua code downloads a script from /script/raw/<slug> (api/scripts.js fn=raw) only after the player taps Run,
// and refuses scripts that look like they steal cookies or send data to a webhook.
// Keys in a result: t title, g game, s slug, src ScriptBlox|Rscripts, k 1 = no key system, v 1 = verified, p 1 = patched, u views.
const SITE = (process.env.SITE_ORIGIN || 'https://nexscript-official.vercel.app').replace(/\/+$/, '');
const SB_PROXY = 'https://scriptblox-proxy-pzq8.vercel.app';
const SLUG_OK = /^[A-Za-z0-9_-]{1,150}$/;

const clip = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);

async function ft(url, opts, ms) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms || 6000);
  try { return await fetch(url, Object.assign({}, opts || {}, { signal: ac.signal })); } finally { clearTimeout(t); }
}

async function fromScriptBlox(q) {
  try {
    const r = await ft(SB_PROXY + '/api/search?q=' + encodeURIComponent(q) + '&page=1', {}, 6000);
    if (!r.ok) return [];
    const j = await r.json();
    const list = (j.result && j.result.scripts) || j.scripts || j.data || [];
    return (Array.isArray(list) ? list : []).slice(0, 8).map(s => ({
      t: clip(s.title || 'Untitled', 70), g: clip((s.game && s.game.name) || 'Universal', 40), s: clip(s.slug, 150), src: 'ScriptBlox',
      k: s.key ? 0 : 1, v: s.verified ? 1 : 0, p: s.isPatched ? 1 : 0, u: Number(s.views) || 0,
    })).filter(x => SLUG_OK.test(x.s));
  } catch (e) { return []; }
}

async function fromRScripts(q) {
  const key = process.env.RSCRIPTS_API_KEY;
  if (!key) return [];
  try {
    const r = await ft('https://api.rscripts.net/v1/search?q=' + encodeURIComponent(q) + '&limit=5&page=1', { headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' } }, 6000);
    if (!r.ok) return [];
    const j = await r.json();
    const list = (j.data && j.data.scripts) || [];
    return (Array.isArray(list) ? list : []).slice(0, 5).map(s => ({
      t: clip(s.title || 'Untitled', 70), g: clip((s.game && s.game.title) || 'Universal', 40), s: clip(s.slug, 150), src: 'RScripts',
      k: s.isKeySystem ? 0 : 1, v: s.creator && s.creator.isVerified ? 1 : 0, p: s.isPatched ? 1 : 0, u: Number(s.views) || 0,
    })).filter(x => SLUG_OK.test(x.s));
  } catch (e) { return []; }
}

async function search(req, res, G) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  const q = clip(req.query && req.query.q, 60).replace(/[^\p{L}\p{N}\s'+\-_.]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (q.length < 2) { res.setHeader('Cache-Control', 'no-store'); return res.status(400).end(JSON.stringify({ ok: false, error: 'q too short' })); }
  if (G && !G.allow('hub:' + G.clientIp(req), 40, 60000)) { res.setHeader('Cache-Control', 'no-store'); return res.status(429).end(JSON.stringify({ ok: false, error: 'slow down' })); }
  const [a, b] = await Promise.all([fromScriptBlox(q), fromRScripts(q)]);
  const seen = new Set();
  const results = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    [a[i], b[i]].forEach(x => {
      if (!x) return;
      const id = x.src + ':' + x.s;
      if (seen.has(id)) return;
      seen.add(id);
      results.push(x);
    });
  }
  res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=120');
  return res.status(200).end(JSON.stringify({ ok: true, results: results.slice(0, 12), credit: 'Powered by ScriptBlox.com and Rscripts' }));
}

async function lua(req, res) {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=600');
  return res.status(200).end(HUB_LUA.split('__BASE__').join(SITE));
}

// The Lua loader. String.raw keeps it exactly as written. Do not use backticks or ${ inside it.
const HUB_LUA = String.raw`-- NexScript Hub: search NexScript scripts and run them without leaving Roblox.
-- Run it from your executor:  loadstring(game:HttpGet("__BASE__/hub.lua"))()
-- Scripts come from ScriptBlox.com and Rscripts. NexScript only passes them on, so read a script before you run it.

local BASE = "__BASE__"

if getgenv then
	local old = getgenv().__NEXSCRIPT_HUB
	if old then pcall(function() old:Destroy() end) end
end

local HttpService = game:GetService("HttpService")
local Players = game:GetService("Players")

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

local C = {
	bg = Color3.fromRGB(15, 23, 42),
	card = Color3.fromRGB(30, 41, 59),
	text = Color3.fromRGB(241, 245, 249),
	dim = Color3.fromRGB(148, 163, 184),
	accent = Color3.fromRGB(59, 130, 246),
	bad = Color3.fromRGB(252, 165, 165),
}

local holder = nil
if gethui then
	local okh, ui = pcall(gethui)
	if okh then holder = ui end
end
if not holder then
	local okc, core = pcall(function() return game:GetService("CoreGui") end)
	if okc then holder = core end
end
if not holder then holder = Players.LocalPlayer:WaitForChild("PlayerGui") end

local gui = make("ScreenGui", { Name = "NexScriptHub", ResetOnSpawn = false, ZIndexBehavior = Enum.ZIndexBehavior.Sibling })
if syn and syn.protect_gui then pcall(syn.protect_gui, gui) end
local okp = pcall(function() gui.Parent = holder end)
if not okp then gui.Parent = Players.LocalPlayer:WaitForChild("PlayerGui") end
if getgenv then getgenv().__NEXSCRIPT_HUB = gui end

local main = make("Frame", {
	Size = UDim2.new(0, 320, 0, 430),
	Position = UDim2.new(0.5, -160, 0.5, -215),
	BackgroundColor3 = C.bg,
	BorderSizePixel = 0,
	Active = true,
	Draggable = true,
}, gui)
make("UICorner", { CornerRadius = UDim.new(0, 12) }, main)

make("TextLabel", {
	Size = UDim2.new(1, -60, 0, 36),
	Position = UDim2.new(0, 12, 0, 4),
	BackgroundTransparency = 1,
	Text = "NexScript Hub",
	TextColor3 = C.text,
	TextXAlignment = Enum.TextXAlignment.Left,
	Font = Enum.Font.GothamBold,
	TextSize = 16,
}, main)

local closeBtn = make("TextButton", {
	Size = UDim2.new(0, 32, 0, 28),
	Position = UDim2.new(1, -40, 0, 8),
	BackgroundColor3 = C.card,
	Text = "X",
	TextColor3 = C.text,
	Font = Enum.Font.GothamBold,
	TextSize = 14,
}, main)
make("UICorner", { CornerRadius = UDim.new(0, 8) }, closeBtn)

local box = make("TextBox", {
	Size = UDim2.new(1, -96, 0, 34),
	Position = UDim2.new(0, 12, 0, 44),
	BackgroundColor3 = C.card,
	Text = "",
	PlaceholderText = "Search a game or feature",
	PlaceholderColor3 = C.dim,
	TextColor3 = C.text,
	ClearTextOnFocus = false,
	Font = Enum.Font.Gotham,
	TextSize = 14,
	TextXAlignment = Enum.TextXAlignment.Left,
}, main)
make("UICorner", { CornerRadius = UDim.new(0, 8) }, box)
make("UIPadding", { PaddingLeft = UDim.new(0, 10) }, box)

local goBtn = make("TextButton", {
	Size = UDim2.new(0, 72, 0, 34),
	Position = UDim2.new(1, -84, 0, 44),
	BackgroundColor3 = C.accent,
	Text = "Search",
	TextColor3 = Color3.new(1, 1, 1),
	Font = Enum.Font.GothamBold,
	TextSize = 14,
}, main)
make("UICorner", { CornerRadius = UDim.new(0, 8) }, goBtn)

local status = make("TextLabel", {
	Size = UDim2.new(1, -24, 0, 20),
	Position = UDim2.new(0, 12, 0, 84),
	BackgroundTransparency = 1,
	Text = "",
	TextColor3 = C.dim,
	TextXAlignment = Enum.TextXAlignment.Left,
	TextTruncate = Enum.TextTruncate.AtEnd,
	Font = Enum.Font.Gotham,
	TextSize = 12,
}, main)

local list = make("ScrollingFrame", {
	Size = UDim2.new(1, -24, 0, 196),
	Position = UDim2.new(0, 12, 0, 108),
	BackgroundTransparency = 1,
	BorderSizePixel = 0,
	ScrollBarThickness = 4,
	CanvasSize = UDim2.new(0, 0, 0, 0),
	AutomaticCanvasSize = Enum.AutomaticSize.Y,
}, main)
make("UIListLayout", { Padding = UDim.new(0, 6), SortOrder = Enum.SortOrder.LayoutOrder }, list)

local info = make("TextLabel", {
	Size = UDim2.new(1, -24, 0, 44),
	Position = UDim2.new(0, 12, 0, 312),
	BackgroundTransparency = 1,
	Text = "Tap a script to see it here.",
	TextColor3 = C.dim,
	TextWrapped = true,
	TextXAlignment = Enum.TextXAlignment.Left,
	TextYAlignment = Enum.TextYAlignment.Top,
	Font = Enum.Font.Gotham,
	TextSize = 13,
}, main)

local runBtn = make("TextButton", {
	Size = UDim2.new(0.5, -18, 0, 34),
	Position = UDim2.new(0, 12, 0, 360),
	BackgroundColor3 = C.accent,
	Text = "Run script",
	TextColor3 = Color3.new(1, 1, 1),
	Font = Enum.Font.GothamBold,
	TextSize = 14,
}, main)
make("UICorner", { CornerRadius = UDim.new(0, 8) }, runBtn)

local copyBtn = make("TextButton", {
	Size = UDim2.new(0.5, -18, 0, 34),
	Position = UDim2.new(0.5, 6, 0, 360),
	BackgroundColor3 = C.card,
	Text = "Copy loadstring",
	TextColor3 = C.text,
	Font = Enum.Font.GothamBold,
	TextSize = 14,
}, main)
make("UICorner", { CornerRadius = UDim.new(0, 8) }, copyBtn)

make("TextLabel", {
	Size = UDim2.new(1, -24, 0, 22),
	Position = UDim2.new(0, 12, 0, 402),
	BackgroundTransparency = 1,
	Text = "Powered by ScriptBlox.com and Rscripts. Read before you run.",
	TextColor3 = C.dim,
	TextXAlignment = Enum.TextXAlignment.Left,
	TextTruncate = Enum.TextTruncate.AtEnd,
	Font = Enum.Font.Gotham,
	TextSize = 11,
}, main)

local selected = nil
local busy = false

local function setStatus(text, bad)
	status.Text = text
	status.TextColor3 = bad and C.bad or C.dim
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

local function describe(r)
	local tags = {}
	if r.v == 1 then table.insert(tags, "verified") end
	table.insert(tags, r.k == 1 and "no key" or "key")
	if r.p == 1 then table.insert(tags, "PATCHED") end
	return tostring(r.g or "") .. "  |  " .. table.concat(tags, ", ")
end

local function clearList()
	for _, child in ipairs(list:GetChildren()) do
		if child:IsA("TextButton") then child:Destroy() end
	end
end

local function addRow(r, order)
	local btn = make("TextButton", {
		Size = UDim2.new(1, -6, 0, 48),
		BackgroundColor3 = C.card,
		Text = "",
		AutoButtonColor = true,
		LayoutOrder = order,
	}, list)
	make("UICorner", { CornerRadius = UDim.new(0, 8) }, btn)
	make("TextLabel", {
		Size = UDim2.new(1, -16, 0, 24),
		Position = UDim2.new(0, 8, 0, 2),
		BackgroundTransparency = 1,
		Text = tostring(r.t or "Untitled"),
		TextColor3 = C.text,
		TextXAlignment = Enum.TextXAlignment.Left,
		TextTruncate = Enum.TextTruncate.AtEnd,
		Font = Enum.Font.GothamBold,
		TextSize = 13,
	}, btn)
	make("TextLabel", {
		Size = UDim2.new(1, -16, 0, 18),
		Position = UDim2.new(0, 8, 0, 26),
		BackgroundTransparency = 1,
		Text = describe(r),
		TextColor3 = C.dim,
		TextXAlignment = Enum.TextXAlignment.Left,
		TextTruncate = Enum.TextTruncate.AtEnd,
		Font = Enum.Font.Gotham,
		TextSize = 11,
	}, btn)
	btn.MouseButton1Click:Connect(function()
		selected = r
		info.Text = tostring(r.t) .. "\n" .. describe(r) .. "  |  " .. tostring(r.src) .. "  |  " .. tostring(r.u or 0) .. " views"
		info.TextColor3 = C.text
	end)
end

local function doSearch()
	if busy then return end
	local q = string.gsub(box.Text, "^%s+", "")
	q = string.gsub(q, "%s+$", "")
	if #q < 2 then
		setStatus("Type at least 2 letters.", true)
		return
	end
	busy = true
	setStatus("Searching...")
	clearList()
	selected = nil
	info.Text = "Tap a script to see it here."
	info.TextColor3 = C.dim
	local body = http(BASE .. "/api/hub?q=" .. HttpService:UrlEncode(q))
	busy = false
	if not body then
		setStatus("Could not reach NexScript. Try again.", true)
		return
	end
	local data = decode(body)
	if type(data) ~= "table" or type(data.results) ~= "table" then
		setStatus("Unexpected answer from NexScript.", true)
		return
	end
	if #data.results == 0 then
		setStatus("No scripts found.")
		return
	end
	setStatus(#data.results .. " scripts found. Tap one.")
	for i, r in ipairs(data.results) do addRow(r, i) end
end

runBtn.MouseButton1Click:Connect(function()
	if not selected then
		setStatus("Pick a script first.", true)
		return
	end
	local r = selected
	setStatus("Downloading...")
	local code = http(rawUrl(r))
	if not code or #code < 2 then
		setStatus("Could not download that script.", true)
		return
	end
	local bad = looksBad(code)
	if bad then
		setStatus("Blocked: this script looks like it steals data (" .. bad .. ").", true)
		return
	end
	local fn, err = loadstring(code)
	if not fn then
		setStatus("The script has an error: " .. tostring(err), true)
		return
	end
	setStatus("Running: " .. tostring(r.t))
	task.spawn(function()
		local ok, e = pcall(fn)
		if not ok then setStatus("Script error: " .. tostring(e), true) end
	end)
end)

copyBtn.MouseButton1Click:Connect(function()
	if not selected then
		setStatus("Pick a script first.", true)
		return
	end
	if setclipboard then
		setclipboard('loadstring(game:HttpGet("' .. rawUrl(selected) .. '"))()')
		setStatus("Copied the loadstring line.")
	else
		setStatus("Your executor has no clipboard function.", true)
	end
end)

closeBtn.MouseButton1Click:Connect(function() gui:Destroy() end)
goBtn.MouseButton1Click:Connect(doSearch)
box.FocusLost:Connect(function(enterPressed)
	if enterPressed then doSearch() end
end)

setStatus("Search for a game or a feature.")
`;

module.exports = { search, lua, HUB_LUA };
