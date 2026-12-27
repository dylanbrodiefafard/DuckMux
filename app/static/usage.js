// Claude usage: the dock pill, the usage sheet, and a session's context view.
//
// Data: the server's overview carries `usage` (plan windows from
// host/duckmux-statusline, the newest reading of any host) and, per window, `claude`
// (that window's session: model, context, cost). A session's breakdown comes
// on demand from a script that reads its transcript ({t: "context"}).
//
// Uses app.js globals: $, el, send, say, overview, hosts, host, theme, hostColour,
// shortName, closeMenu.

let usage = null;            // {updated, host, five_hour: {pct, resets}, seven_day: {...}}
let usageView = null;        // null | "main" | {host, session, index, name}
let usageTimer = null;
let ctxSeq = 0;
const ctxCache = new Map();  // session -> {at, data}
const usageEl = $("usageview"), usageBody = $("usagebody"), pillEl = $("usage"), menuPillEl = $("menuusage");

const WINDOWS = [
  { key: "five_hour", short: "5h", label: "5-hour window" },
  { key: "seven_day", short: "wk", label: "Weekly" },
];
const CATS = [
  { key: "overhead", label: "System & tools", hint: "system prompt, tools, MCP, memory files" },
  { key: "prompt", label: "Your prompts" },
  { key: "reply", label: "Claude's replies", hint: "text and thinking" },
  { key: "call", label: "Tool calls", hint: "commands, file writes and edits" },
  { key: "result", label: "Tool output" },
  { key: "other", label: "Other", hint: "reminders, attachments, metadata" },
];
const SITE = "https://claude.ai/settings/usage";

// ---- formatting --------------------------------------------------------------
function fmtTok(n) {
  if (n == null) return "–";
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (n >= 1e4) return `${Math.round(n / 1e3)}k`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(Math.round(n));
}
function fmtIn(sec) {
  if (sec <= 0) return "now";
  const d = Math.floor(sec / 86400), h = Math.floor(sec % 86400 / 3600), m = Math.floor(sec % 3600 / 60);
  if (d) return `${d} d ${h} h`;
  if (h) return `${h} h ${m} m`;
  return `${Math.max(1, m)} m`;
}
function fmtAgo(sec) { return sec < 60 ? "just now" : `${fmtIn(sec)} ago`; }
function fmtClock(ts) {
  const d = new Date(ts * 1000), now = new Date();
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === now.toDateString()) return time;
  return `${d.toLocaleDateString([], { weekday: "short" })} ${time}`;
}
function nowSec() { return Date.now() / 1000; }
// Severity for a plan window: the fill carries it, the track is the same hue, lighter.
function level(pct) { return pct >= 90 ? "crit" : pct >= 75 ? "warn" : "ok"; }

// A window whose reset time has passed is back at zero, whatever the last reading said.
function windowNow(key) {
  const w = usage && usage[key];
  if (!w) return null;
  const left = w.resets - nowSec();
  return { pct: left <= 0 ? 0 : Math.min(100, w.pct), resets: w.resets, left, reset: left <= 0 };
}

function meter(pct, cls = "") {
  const m = el("span", { class: `meter ${level(pct)} ${cls}`, role: "presentation" });
  const fill = el("i");
  fill.style.width = `${Math.max(pct > 0 ? 2 : 0, Math.min(100, pct))}%`;
  m.append(fill);
  return m;
}

// ---- the pill ----------------------------------------------------------------
// In the menu always; in the dock (or the reading view's top) only once a window is at 75%.
function renderUsagePill() {
  const rows = WINDOWS.map((w) => [w, windowNow(w.key)]).filter(([, v]) => v);
  const worst = Math.max(0, ...rows.map(([, v]) => v.pct));
  pillEl.hidden = level(worst) === "ok" || readerOn();  // the reading view has it at the top
  menuPillEl.hidden = !rows.length;
  for (const pill of [pillEl, menuPillEl]) {
    pill.replaceChildren(...rows.map(([w, v]) =>
      el("span", { class: "urow" }, el("span", { class: "ulab" }, w.short), meter(v.pct, "thin"),
        el("span", { class: "unum" }, String(Math.round(v.pct))))));
    pill.setAttribute("aria-label", "Claude usage: " +
      rows.map(([w, v]) => `${w.label} ${Math.round(v.pct)}%`).join(", "));
    pill.title = rows.map(([w, v]) => `${w.label}: ${Math.round(v.pct)}%, resets ${fmtClock(v.resets)}`).join("\n");
    pill.dataset.level = level(worst);
  }
}

function usageUpdate(u) {
  usage = u || null;
  renderTop();
  if (usageView === "main") renderUsageMain();
}

// ---- the top of the reading view -----------------------------------------------
// The line is the context up to the auto-compact point, in the colours of the context view.
// Its length comes with every overview; its parts are asked for when the size has changed.
const topEl = $("readtop"), topPct = $("toppct"), topPlan = $("topplan"), topLine = $("topline");
let topAsk = { session: "", tokens: -1, at: 0 };
function hereClaude() { return ((overview[host] || {}).windows || []).find((w) => w.session && w.session === paneSession); }
function ctxPct(c) { return c.pct != null ? c.pct : (c.size ? c.tokens / c.size * 100 : 0); }

// The prompt cache: while it's warm, a message re-reads the conversation for next to nothing;
// once it has expired, all of it is written again. Claude Code reports when it expires (an
// hour after its last request). List prices in $ per million tokens: [read, one-hour write],
// from platform.claude.com/docs/en/about-claude/pricing, 2026-12-23. Other models: no price.
const CACHE_PRICE = {
  "Fable 5.2": [0.2, 16], "Opus 5.6": [0.2, 8], "Opus 5.5": [0.2, 8], "Sonnet 5.6": [0.1, 4], "Sonnet 5.5": [0.1, 4],
};
function cacheNow(w) {
  const c = w && w.claude;
  if (!c || !c.tokens || !c.cache_expires) return null;
  const left = c.cache_expires - nowSec(), warm = left > 0 || w.state === "working";
  const price = Object.entries(CACHE_PRICE).find(([name]) => c.model.startsWith(name))?.[1];
  const [read, write] = price ? price.map((p) => p * c.tokens / 1e6) : [];
  return { left, warm, read, write };
}
function fmtCost(usd) { return usd < 0.01 ? "<$0.01" : `≈$${usd.toFixed(2)}`; }
function cacheShort(k) {
  if (!k.warm) return k.write ? `cold ${fmtCost(k.write)}` : "cold";
  return k.left > 0 ? `warm ${fmtIn(k.left)}` : "warm";
}
function cacheCard(k, model) {
  const costs = k.write != null;
  const head = !k.warm ? `Cache expired ${fmtAgo(-k.left)}` : k.left > 0 ? `Cache warm for another ${fmtIn(k.left)}` : "Cache warm";
  const text = k.warm
    ? (costs ? `Going on costs ${fmtCost(k.read)} to re-read this conversation, ${fmtCost(k.write)} once it has expired. ` : "") + "Every message starts the time again."
    : (costs ? `The next message writes this conversation again for ${fmtCost(k.write)}; it was ${fmtCost(k.read)} while warm. ` : "The next message writes this conversation again. ") + "/clear starts fresh.";
  return el("section", { class: "ucard" }, el("div", { class: `cachehead ${k.warm ? "warm" : "cold"}` }, head), el("p", { class: "unote" }, text),
    ...(costs ? [el("p", { class: "unote" }, `Input only, at ${model} list prices.`)] : []));
}
setInterval(() => { if (document.visibilityState === "visible") renderTop(); }, 30000);  // the time left

function renderTop() {
  renderUsagePill();
  topEl.hidden = !readerOn();
  if (topEl.hidden) return;
  const w = hereClaude(), c = w && w.claude;
  $("topname").replaceChildren(...(w ? [winName(host, w, true), ...(w.topic ? [el("span", { class: "toptopic" }, w.topic)] : [])] : []));
  const pct = c ? Math.min(100, ctxPct(c)) : 0;
  topPct.textContent = c ? `${Math.round(pct)}%` : "";
  topPct.className = level(pct);
  const k = cacheNow(w), topCache = $("topcache");
  topCache.textContent = k ? cacheShort(k) : "";
  topCache.className = !k ? "" : !k.warm ? "cold" : k.left > 0 && k.left < 600 ? "warn" : "warm";
  $("topctx").setAttribute("aria-label", c ? `Context ${Math.round(pct)}% full, ${fmtTok(c.tokens)} tokens${k ? `, cache ${cacheShort(k)}` : ""}. Show what fills it.` : "Context");
  // The limits only once they matter; until then they're in the menu.
  const rows = WINDOWS.map((x) => [x, windowNow(x.key)]).filter(([, v]) => v && level(v.pct) !== "ok");
  topPlan.hidden = !rows.length;
  topPlan.replaceChildren(...rows.map(([x, v]) => el("span", { class: level(v.pct) }, `${x.short} ${Math.round(v.pct)}%`)));
  topPlan.setAttribute("aria-label", "Plan limits: " + rows.map(([x, v]) => `${x.label} ${Math.round(v.pct)}%`).join(", "));
  const known = c && ctxCache.get(w.session);
  const parts = known ? ctxParts(known.data).filter((p) => p.tokens > 0) : [{ tokens: 1, colour: "var(--blue)" }];
  const sum = parts.reduce((a, p) => a + p.tokens, 0);
  const seg = (grow, colour) => { const i = el("i"); i.style.flexGrow = String(grow); if (colour) i.style.background = colour; return i; };
  topLine.replaceChildren(...(pct > 0 ? parts.map((p) => seg(p.tokens / sum * pct, p.colour)) : []));
  if (pct < 100) { const free = seg(100 - pct); free.className = "free"; topLine.append(free); }
  if (c && c.tokens) askParts(w.session, c.tokens);
}
function askParts(session, tokens) {
  const same = topAsk.session === session;
  if (document.visibilityState !== "visible" || (same && (topAsk.tokens === tokens || Date.now() - topAsk.at < 15000))) return;
  if (sendRaw({ t: "context", id: 0, h: paneHarness, host, session }) !== false) topAsk = { session, tokens, at: Date.now() };
}
$("topctx").onclick = () => {
  const w = hereClaude();
  if (!w || !w.claude) { openUsage(); return; }
  showUsage();
  openContext({ host, ...w });
};
topPlan.onclick = () => openUsage();

// ---- the sheet: plan windows and sessions ------------------------------------
function claudeSessions() {
  const out = [];
  for (const h of hosts) {
    for (const w of (overview[h] || {}).windows || []) {
      if (w.claude && w.session) out.push({ host: h, ...w });
    }
  }
  const rank = { approve: 4, question: 3, done: 2, working: 1 };
  return out.sort((a, b) => (rank[b.state] || 0) - (rank[a.state] || 0) || b.claude.updated - a.claude.updated);
}

function openUsage() {
  usageView = "main";
  showUsage();
  renderUsageMain();
}
function showUsage() {
  closeMenu();
  textEl.blur(); secretEl.blur();
  usageEl.hidden = false;
  clearInterval(usageTimer);
  usageTimer = setInterval(() => { if (usageView === "main") renderUsageMain(); renderUsagePill(); }, 30000);
}
function closeUsage() {
  usageEl.hidden = true;
  usageView = null;
  clearInterval(usageTimer);
  usageBody.replaceChildren();
}
pillEl.onclick = menuPillEl.onclick = openUsage;
usageEl.addEventListener("click", (e) => { if (e.target === usageEl) closeUsage(); });
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || usageEl.hidden) return;
  if (usageView && usageView !== "main") { usageView = "main"; renderUsageMain(); } else closeUsage();
});

function sheetHead(title, sub, back) {
  const head = el("div", { class: "uhead" });
  if (back) {
    const b = el("button", { type: "button", class: "icon uback", "aria-label": "Back" }, "‹");
    b.onclick = back;
    head.append(b);
  }
  const t = el("div", { class: "utitle" }, el("h3", { class: "sheettitle" }, title));
  if (sub) t.append(el("div", { class: "usub" }, sub));
  const close = el("button", { type: "button", class: "icon", "aria-label": "Close" }, "✕");
  close.onclick = closeUsage;
  head.append(t, close);
  return head;
}

function renderUsageMain() {
  const kids = [el("div", { class: "grabber", "aria-hidden": "true" })];
  const age = usage ? nowSec() - usage.updated : null;
  kids.push(sheetHead("Claude usage", usage ? `Updated ${fmtAgo(age)} · from ${shortName(usage.host)}` : "No reading yet"));

  const plan = el("section", { class: "uplan", "aria-label": "Plan limits" });
  for (const w of WINDOWS) {
    const v = windowNow(w.key);
    if (!v) continue;
    const when = v.reset ? "Reset since the last reading" : `Resets in ${fmtIn(v.left)} · ${fmtClock(v.resets)}`;
    plan.append(el("div", { class: "uwin" },
      el("div", { class: "uwinrow" }, el("span", { class: "uwinlab" }, w.label),
        el("span", { class: "uwinpct" }, `${Math.round(v.pct)}%`)),
      meter(v.pct),
      el("div", { class: "uwhen" }, when)));
  }
  if (!plan.childElementCount) {
    plan.append(el("p", { class: "sheettext" },
      "Usage appears after the next Claude reply on any machine that `setup` has set up."));
  }
  if (usage && age > 1800) {
    plan.append(el("p", { class: "unote" }, "No Claude reply since then on any machine, so this may be behind."));
  }
  kids.push(plan);

  const sessions = claudeSessions();
  const counts = { working: 0, waiting: 0 };
  for (const s of sessions) {
    if (s.state === "working") counts.working++;
    else if (s.state === "approve" || s.state === "question" || s.state === "done") counts.waiting++;
  }
  const summary = sessions.length
    ? [`${sessions.length} session${sessions.length === 1 ? "" : "s"}`,
      counts.working && `${counts.working} working`, counts.waiting && `${counts.waiting} waiting on you`]
      .filter(Boolean).join(" · ")
    : "No Claude sessions running";
  kids.push(el("h4", { class: "usec" }, summary));
  const list = el("div", { class: "ulist" });
  for (const s of sessions) list.append(sessionRow(s));
  if (sessions.length) kids.push(list);

  const cost = sessions.reduce((a, s) => a + (s.claude.cost || 0), 0);
  const foot = el("div", { class: "ufoot" });
  if (cost) foot.append(el("span", {}, `≈ $${cost.toFixed(2)} at list price across these sessions`));
  const link = el("a", { href: SITE, target: "_blank", rel: "noopener noreferrer" }, "Per-model limits on claude.ai ↗");
  foot.append(link);
  kids.push(foot);
  usageBody.replaceChildren(...kids);
}

function ctxLimit(c) {
  // used_percentage is against the auto-compact point, not the full window.
  if (c.pct > 0 && c.tokens) return Math.round(c.tokens / (c.pct / 100));
  return c.size || 0;
}

function sessionRow(s) {
  const c = s.claude;
  const row = el("button", { type: "button", class: "urowbtn" });
  row.style.setProperty("--host", hostColour(s.host));
  const state = s.state ? el("span", { class: `state ${s.state}` }, STATE_LABEL[s.state] || s.state) : null;
  const k = cacheNow(s);
  const meta = [c.model, c.effort, k && cacheShort(k), c.cost != null && `$${c.cost.toFixed(2)}`,
    (c.lines[0] || c.lines[1]) && `+${c.lines[0]} −${c.lines[1]}`].filter(Boolean).join(" · ");
  const pct = ctxPct(c);
  row.append(
    el("span", { class: "utop" }, el("span", { class: "swatch" }),
      el("span", { class: "uname" }, `${shortName(s.host)} · ${winName(s.host, s)}`), state || "",
      el("span", { class: "utok" }, fmtTok(c.tokens))),
    el("span", { class: "umeta" }, meta),
    el("span", { class: "uctx" }, meter(pct, "thin ctx"), el("span", { class: "uctxpct" }, `${Math.round(pct)}%`)));
  row.setAttribute("aria-label", `${s.host} ${winName(s.host, s)}: ${fmtTok(c.tokens)} tokens, ` +
    `${Math.round(pct)}% of auto-compact. Show what fills the context.`);
  row.onclick = () => openContext(s);
  return row;
}

// ---- context view ------------------------------------------------------------
function openContext(s) {
  usageView = { host: s.host, session: s.session, harness: s.harness, index: s.index, name: s.name, state: s.state, claude: s.claude };
  const cached = ctxCache.get(s.session);
  // What's known shows at once; anything older than 20 s is read again behind it.
  renderContext(cached ? cached.data : null);
  if (cached && Date.now() - cached.at < 20000) return;
  if (!send({ t: "context", id: ++ctxSeq, h: s.harness, host: s.host, session: s.session })) {
    if (!cached) renderContext({ ok: false, error: "not connected" });
  }
}
function onContext(m) {
  const good = m.data && m.data.ok;
  if (good) { ctxCache.set(m.session, { at: Date.now(), data: m.data }); renderTop(); }
  if (m.id === ctxSeq && usageView && usageView.session === m.session && (good || !ctxCache.has(m.session))) renderContext(m.data);
}
function ctxParts(data) {
  return CATS.map((c, i) => {
    const tokens = c.key === "overhead" ? data.overhead : (data.categories.find((x) => x.key === c.key) || {}).tokens || 0;
    return { ...c, tokens, colour: theme().chart[i] };
  });
}

function renderContext(data) {
  const v = usageView;
  const back = () => { usageView = "main"; renderUsageMain(); };
  const kids = [el("div", { class: "grabber", "aria-hidden": "true" }),
    sheetHead(`${shortName(v.host)} · ${winName(v.host, v)}`,
      [v.claude.model, v.claude.effort, data && data.ok && `${data.calls} replies`,
        data && data.ok && data.compactions && `compacted ${data.compactions}×`].filter(Boolean).join(" · "), back)];
  if (!data) {
    kids.push(el("div", { class: "uloading", role: "status" }, "Reading the transcript…"),
      el("div", { class: "skel" }), el("div", { class: "skel short" }));
    usageBody.replaceChildren(...kids);
    return;
  }
  if (!data.ok) {
    kids.push(el("p", { class: "sheettext" }, `Couldn't read this session: ${data.error || "unknown error"}.`));
    usageBody.replaceChildren(...kids);
    return;
  }
  const s = data.session || {};
  const limit = ctxLimit({ tokens: (s.context || {}).tokens, pct: (s.context || {}).used_pct, size: (s.context || {}).size });
  const size = (s.context || {}).size || 0;
  const total = data.total;
  const pct = limit ? total / limit * 100 : 0;

  // Headline: one number, then what it is measured against.
  kids.push(el("div", { class: "uhero" },
    el("span", { class: "uheronum" }, fmtTok(total)), el("span", { class: "uherounit" }, "tokens in context"),
    el("div", { class: "usub" }, limit
      ? `${Math.round(pct)}% of the auto-compact point (≈${fmtTok(limit)})${size ? ` · ${fmtTok(size)} window` : ""}`
      : "")));

  const cache = cacheNow(v);
  if (cache) kids.push(cacheCard(cache, v.claude.model));

  // Composition: a thin segmented bar, free space to auto-compact as the track.
  const parts = ctxParts(data);
  const whole = Math.max(limit, total);
  const bar = el("div", { class: "segbar", role: "img",
    "aria-label": "Context by kind: " + parts.map((p) => `${p.label} ${fmtTok(p.tokens)}`).join(", ") });
  for (const p of parts) {
    if (p.tokens <= 0) continue;
    const seg = el("i", { title: `${p.label}: ≈${fmtTok(p.tokens)} (${Math.round(p.tokens / total * 100)}%)` });
    seg.style.flexGrow = String(p.tokens / whole);
    seg.style.background = p.colour;
    bar.append(seg);
  }
  if (whole > total) {
    const free = el("i", { class: "free", title: `Free before auto-compact: ${fmtTok(whole - total)}` });
    free.style.flexGrow = String((whole - total) / whole);
    bar.append(free);
  }
  const legend = el("ul", { class: "legend" });
  for (const p of parts) {
    if (p.tokens <= 0) continue;
    const sw = el("span", { class: "lsw", "aria-hidden": "true" });
    sw.style.background = p.colour;
    legend.append(el("li", { title: p.hint || "" }, sw, el("span", { class: "lname" }, p.label),
      el("span", { class: "lval" }, `${p.key === "overhead" ? "" : "≈"}${fmtTok(p.tokens)}`)));
  }
  kids.push(el("section", { class: "ucard" }, bar, legend));

  // Context over the session: one line, auto-compact as a reference line.
  if (data.series.length > 1) kids.push(el("section", { class: "ucard" },
    el("h4", { class: "usec" }, "Over this session"), lineChart(data.series, limit)));

  // What uses it: tool output by tool, then the biggest single items.
  if (data.tools.length) {
    const max = data.tools[0].tokens || 1;
    const tl = el("div", { class: "hbars" });
    for (const t of data.tools.slice(0, 5)) {
      tl.append(hbar(t.name, `${t.count}×`, t.tokens, max));
    }
    kids.push(el("section", { class: "ucard" }, el("h4", { class: "usec" }, "Tool output by tool"), tl));
  }
  if (data.top.length) {
    const max = data.top[0].tokens || 1;
    const tl = el("div", { class: "hbars items" });
    const tag = { prompt: "prompt", reply: "reply", other: "other" };
    for (const t of data.top) {
      const kind = t.tool ? `${t.tool}${t.kind === "call" ? " call" : ""}` : tag[t.kind] || t.kind;
      tl.append(hbar(kind, t.label, t.tokens, max, true));
    }
    kids.push(el("section", { class: "ucard" }, el("h4", { class: "usec" }, "Biggest items"), tl));
  }
  kids.push(el("p", { class: "unote" },
    "Totals are exact (from the API). ≈ figures share each step's measured growth over its items by text length."));
  usageBody.replaceChildren(...kids);
}

function hbar(tag, label, tokens, max, mono = false) {
  const fill = el("i");
  fill.style.width = `${Math.max(2, tokens / max * 100)}%`;
  return el("div", { class: "hbar" },
    el("div", { class: "hbartop" }, el("span", { class: "htag" }, tag),
      el("span", { class: `hlabel${mono ? " mono" : ""}`, title: label }, label),
      el("span", { class: "hval" }, `≈${fmtTok(tokens)}`)),
    el("div", { class: "htrack" }, fill));
}

// A small line chart of context size per reply. Pointer or touch shows the
// reading under it (crosshair + tooltip).
function lineChart(series, limit) {
  const W = 320, H = 96, P = { l: 4, r: 4, t: 8, b: 4 };
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("class", "lchart");
  svg.setAttribute("role", "img");
  const vals = series.map((p) => p[1]);
  const top = Math.max(limit || 0, ...vals) * 1.05;
  const x = (i) => P.l + (W - P.l - P.r) * (series.length === 1 ? 0 : i / (series.length - 1));
  const y = (v) => H - P.b - (H - P.t - P.b) * (v / top);
  svg.setAttribute("aria-label", `Context grew from ${fmtTok(vals[0])} to ${fmtTok(vals[vals.length - 1])} over ${series.length} replies`);
  const mk = (tag, attrs) => {
    const e = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    svg.append(e);
    return e;
  };
  mk("line", { x1: P.l, x2: W - P.r, y1: H - P.b, y2: H - P.b, class: "axis" });
  if (limit) mk("line", { x1: P.l, x2: W - P.r, y1: y(limit), y2: y(limit), class: "limit" });
  const d = series.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p[1]).toFixed(1)}`).join("");
  mk("path", { d: `${d}L${x(series.length - 1)},${H - P.b}L${x(0)},${H - P.b}Z`, class: "area" });
  mk("path", { d, class: "line" });
  const cross = mk("line", { y1: P.t, y2: H - P.b, class: "cross", visibility: "hidden" });

  const wrap = el("div", { class: "lwrap" });
  const tip = el("div", { class: "ltip", hidden: "" });
  // The reference line is named where it is drawn; the ends carry first and last value.
  const labels = el("div", { class: "llabels" },
    el("span", {}, `${fmtTok(vals[0])} at the start`), el("span", {}, `${fmtTok(vals[vals.length - 1])} now`));
  wrap.append(svg, tip, labels);
  if (limit) {
    const lab = el("span", { class: "llimit" }, `auto-compact ≈${fmtTok(limit)}`);
    lab.style.top = `${(y(limit) / H) * 96 - 14}px`;
    wrap.append(lab);
  }
  const show = (e) => {
    const r = svg.getBoundingClientRect();
    const fx = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    const i = Math.round(fx * (series.length - 1));
    const [ts, v] = series[i];
    cross.setAttribute("x1", x(i)); cross.setAttribute("x2", x(i));
    cross.setAttribute("visibility", "visible");
    const t = ts ? new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
    tip.textContent = `${fmtTok(v)} · reply ${i + 1}${t ? ` · ${t}` : ""}`;
    tip.hidden = false;
    tip.style.left = `${Math.min(r.width - 8, Math.max(8, fx * r.width))}px`;
  };
  const hide = () => { tip.hidden = true; cross.setAttribute("visibility", "hidden"); };
  svg.addEventListener("pointermove", show);
  svg.addEventListener("pointerdown", show);
  svg.addEventListener("pointerleave", hide);
  return wrap;
}

// Theme switches repaint chart colours.
function usageThemeChanged() {
  renderTop();
  if (usageView && usageView !== "main") {
    const c = ctxCache.get(usageView.session);
    if (c) renderContext(c.data);
  }
}
