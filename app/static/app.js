"use strict";

// ---------------------------------------------------------------------------
// Shortcut buttons. Edited in Settings and kept per device (localStorage).
// ---------------------------------------------------------------------------
const DEFAULT_SHORTCUTS = `# Shortcut keys: one per line, "label = keys", in one scrolling row.
# In Claude Code the row starts with the keys for what Claude is doing:
# [ask] it needs an answer or approval, [working] it's busy, [idle] it waits
# for a message. The other two follow, then [ai], without repeats.
# [ai] is also the row for other AI tools, [shell] for everything else,
# and [all] keys always come last.
# Keys: <Esc> <Enter> <Tab> <S-Tab> <BS> <Del> <Up> <Down> <Left> <Right>
#   <Home> <End> <PgUp> <PgDn> <Space> <C-x> (Ctrl+x) <M-x> (Alt+x)
#   <Prefix> (the key that starts tmux commands) <lt> (a "<"). Other text is typed as is.
# "ctrl" / "alt": sticky modifier for the next key or letter you type.
# "insert:text": put text in the message box instead of sending it.
# Swipe left/right on the terminal to change window.

[ask]
1 = 1
2 = 2
3 = 3
↑ = <Up>
↓ = <Down>
⏎ = <Enter>
Esc = <Esc>

[working]
Esc = <Esc>
^B = <C-b>
^O = <C-o>
^T = <C-t>

[idle]
⇧Tab = <S-Tab>
/clear = insert:/clear
/ = insert:/
↑ = <Up>
Esc Esc = <Esc><Esc>

[ai]
Esc = <Esc>
⏎ = <Enter>
↑ = <Up>
↓ = <Down>
⇧Tab = <S-Tab>
^C = <C-c>
/ = insert:/

[shell]
Tab = <Tab>
↑ = <Up>
↓ = <Down>
^C = <C-c>
⌫ = <BS>
← = <Left>
→ = <Right>
^R = <C-r>
^D = <C-d>
| = insert:|
~ = insert:~
Ctrl = ctrl`;

// The defaults before the row followed Claude's state, without comments and blank lines:
// a saved copy of them that was never edited moves on to the new ones.
const OLD_DEFAULTS = "[ai];Esc = <Esc>;⏎ = <Enter>;↑ = <Up>;↓ = <Down>;1 = 1;2 = 2;3 = 3;⇧Tab = <S-Tab>;^C = <C-c>;" +
  "Esc Esc = <Esc><Esc>;^O = <C-o>;y = y;n = n;/ = insert:/;[shell];Tab = <Tab>;Ctrl = ctrl;↑ = <Up>;↓ = <Down>;" +
  "^C = <C-c>;Esc = <Esc>;← = <Left>;→ = <Right>;^R = <C-r>;^D = <C-d>;^L = <C-l>;^Z = <C-z>;Alt = alt;" +
  "[all];⇞ = <Prefix>[<PgUp>;q = q;^A = <Prefix>";
const SECTIONS = ["ask", "working", "idle", "ai", "shell", "all"];

const PREFIX = "\ue000";  // stands for the multiplexer's own, which differs per machine
const NAMED_KEYS = {
  esc: "\x1b", enter: "\r", cr: "\r", return: "\r", tab: "\t", "s-tab": "\x1b[Z", backtab: "\x1b[Z",
  bs: "\x7f", backspace: "\x7f", del: "\x1b[3~", delete: "\x1b[3~",
  up: "\x1b[A", down: "\x1b[B", right: "\x1b[C", left: "\x1b[D", home: "\x1b[H", end: "\x1b[F",
  pgup: "\x1b[5~", pageup: "\x1b[5~", pgdn: "\x1b[6~", pagedown: "\x1b[6~",
  space: " ", lt: "<", prefix: PREFIX,
};

function ctrlChar(ch) {
  const c = ch.toUpperCase().charCodeAt(0);
  if (c >= 64 && c <= 95) return String.fromCharCode(c - 64); // @, A-Z, [ \ ] ^ _
  if (ch === "?") return "\x7f";
  if (ch === " ") return "\x00";
  return null;
}

function parseKeys(value) {
  let out = "";
  for (const m of value.matchAll(/<([^<>]+)>|([^<]+)/g)) {
    if (m[2] !== undefined) { out += m[2]; continue; }
    const name = m[1].trim().toLowerCase();
    const mod = name.match(/^([cm])-(.)$/);
    if (mod) {
      if (mod[1] === "m") { out += "\x1b" + m[1].trim().slice(2); continue; }
      const c = ctrlChar(mod[2]);
      if (c === null) throw new Error(`can't type Ctrl with "${mod[2]}"`);
      out += c;
      continue;
    }
    if (!(name in NAMED_KEYS)) throw new Error(`unknown key <${m[1]}>`);
    out += NAMED_KEYS[name];
  }
  return out;
}

function parseShortcuts(src) {
  const sections = Object.fromEntries(SECTIONS.map((n) => [n, []]));
  const errors = [];
  let section = "all";
  src.split("\n").forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const head = line.match(/^\[(\w+)\]$/);
    if (head) {
      if (!(head[1].toLowerCase() in sections)) errors.push(`line ${i + 1}: sections are ${SECTIONS.map((n) => `[${n}]`).join(" ")}`);
      else section = head[1].toLowerCase();
      return;
    }
    const at = line.indexOf(" = ");
    if (at < 1) { errors.push(`line ${i + 1}: expected "label = keys"`); return; }
    const label = line.slice(0, at).trim();
    const value = line.slice(at + 3);
    const lower = value.trim().toLowerCase();
    if (lower === "ctrl" || lower === "alt") sections[section].push({ label, kind: "mod", data: lower });
    else if (value.startsWith("insert:")) sections[section].push({ label, kind: "insert", data: value.slice(7) });
    else {
      try { sections[section].push({ label, kind: "send", data: parseKeys(value) }); }
      catch (e) { errors.push(`line ${i + 1}: ${e.message}`); }
    }
  });
  return { sections, errors };
}

// The first version's defaults had no sections; treat an untouched copy as "use defaults".
function savedShortcuts() {
  const saved = store.get("shortcuts", null);
  if (!saved || (saved.startsWith("# One button per line") && !saved.includes("[ai]"))) return DEFAULT_SHORTCUTS;
  const keys = saved.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).join(";");
  if (keys === OLD_DEFAULTS) return DEFAULT_SHORTCUTS;
  return saved;
}

// Each machine its own colour: one from the settings (a colour of the theme, "#dark" or
// "#dark/#light"), else the next in line.
const HOST_COLOURS = ["blue", "green", "peach", "magenta", "yellow", "cyan"];
function hostColour(h) {
  const t = theme(), want = settings.colours?.[h] || HOST_COLOURS[Math.max(0, hosts.indexOf(h)) % HOST_COLOURS.length];
  if (want.startsWith("#")) { const [dark, light] = want.split("/"); return t.kind === "light" && light || dark; }
  return t.css[want] || t.xterm[want] || t.css.blue;
}

// Bundled web font first, so every device shows the same face; the system ones
// are fallbacks (and cover glyphs JetBrains Mono lacks).
const WEB_FONT = "JetBrains Mono Web";
const TERM_FONT = `"${WEB_FONT}", "JetBrains Mono", ui-monospace, "DejaVu Sans Mono", Menlo, monospace`;

let webgl = null, webglLosses = 0;  // see loadRenderer()

const store = {
  get: (k, d) => { try { return JSON.parse(localStorage.getItem("tw." + k)) ?? d; } catch { return d; } },
  set: (k, v) => localStorage.setItem("tw." + k, JSON.stringify(v)),
};

const $ = (id) => document.getElementById(id);
const screenEl = $("screen"), termEl = $("term"), statusEl = $("status"), textEl = $("text");
const touch = matchMedia("(pointer: coarse)").matches;

let hosts = store.get("hosts", []);  // last seen, so the page connects without asking first
let settings = store.get("settings", {});  // the server's: {mic, themes, colours, logout}
function applySettings() {
  micEl.hidden = !settings.mic;
  document.body.classList.toggle("nomic", !settings.mic);
  $("themenote").hidden = !settings.themes;
  $("logoutrow").hidden = !settings.logout;
}
let host = store.get("host", null);
let mode = store.get("mode", "phone");
let fontSize = store.get("font", touch ? 11 : 14);
// The last theme seen, so the page paints in it at once; the hosts' own setting
// (in the overview) wins as soon as it arrives.
let themeName = THEMES[store.get("theme", "")] ? store.get("theme") : DEFAULT_THEME;
let themeSeq = 0, themeBusy = 0;
function theme() { return THEMES[themeName]; }
let ws = null, retry = 0, retryTimer = null;

const banner = document.createElement("div");
banner.className = "banner";
banner.hidden = true;
screenEl.appendChild(banner);
let bannerTimer = null;
function say(text, ms) {
  clearTimeout(bannerTimer);
  banner.textContent = text;
  banner.hidden = !text;
  if (text && ms) bannerTimer = setTimeout(() => say(""), ms);
}

// ---------------------------------------------------------------------------
// Terminal
// ---------------------------------------------------------------------------
const term = new Terminal({
  fontSize,
  fontFamily: TERM_FONT,
  // tmux keeps the history (scroll with a drag or ⇞). No scrollback here also means
  // no scrollbar gutter eating into the width.
  scrollback: 0,
  cursorBlink: false,
  macOptionIsMeta: true,
  theme: theme().xterm,
  // Safety net for programs that hard-code colours (the themes themselves already
  // clear this): xterm.js nudges any text below 3:1 against its background.
  minimumContrastRatio: 3,
  // OSC 8 links (Claude Code's) open in a new tab.
  linkHandler: { activate: (_e, uri) => openLink(uri), allowNonHttpProtocols: false },
});
const fit = new FitAddon.FitAddon();
term.loadAddon(fit);
term.loadAddon(new WebLinksAddon.WebLinksAddon((_e, uri) => openLink(uri)));
term.open(termEl);
loadRenderer();
loadFont();
if (touch && term.textarea) {
  // Touching the terminal must never bring up the keyboard: typing goes through
  // the compose box. Taps still reach tmux as mouse clicks, and a hardware
  // keyboard still types into the terminal.
  term.textarea.setAttribute("inputmode", "none");
  term.textarea.readOnly = true;
}

function openLink(uri) {
  if (/^https?:\/\//i.test(uri)) window.open(uri, "_blank", "noopener,noreferrer");
}

// Typing while scrolled back would go to tmux copy mode, not the program: jump
// to the bottom first (the server finishes that before handling what follows).
function send(obj) {
  if (scrollState.scrolled && (obj.t === "paste" || obj.t === "in" && !obj.d.startsWith("\x1b[<")) && !obj.keepScroll) {
    scrollState = { ...scrollState, scrolled: false, pos: 0 };
    renderLatest();
    sendRaw({ t: "scroll", n: "bottom" });
  }
  return sendRaw(obj);
}
// What you type while a connection is being checked or made waits for it, so nothing
// goes into a dead socket (or into ssh before tmux is there to take it). So do actions: a
// notification opens the page on a connection that died while the phone slept.
const TYPED = new Set(["paste", "in", "bin", "action"]);
const HOLD_MS = 8000;
function sendRaw(obj) {
  delete obj.keepScroll;
  if (!ws || ws.readyState > WebSocket.OPEN) return false;
  if (TYPED.has(obj.t) && (!live || probe)) {
    if (obj.t === "action" || obj.t !== "bin" && !obj.d.startsWith("\x1b[<")) held.push({ obj, at: Date.now() }); // not mouse and wheel
    return true;
  }
  if (ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(obj));
  return true;
}

term.onData((d) => send({ t: "in", d }));
term.onBinary((d) => send({ t: "bin", d }));
term.onResize(({ cols, rows }) => { if (mode === "phone") send({ t: "resize", cols, rows }); });

// The page always matches the visible area: with the keyboard open, Android can
// leave the layout taller than what's on screen (covering the dock) or scroll the
// page. Size the body to the visual viewport instead.
function fitViewport() {
  const vv = window.visualViewport;
  if (!vv) return;
  document.documentElement.style.setProperty("--vvh", `${Math.round(vv.height)}px`);
  document.documentElement.style.setProperty("--vvtop", `${Math.round(vv.offsetTop)}px`);
  if (window.scrollY) window.scrollTo(0, 0);
}
if (window.visualViewport) {
  visualViewport.addEventListener("resize", fitViewport);
  visualViewport.addEventListener("scroll", fitViewport);
}

// Android's own way to hide the keyboard leaves the box focused, and the browser opens the
// keyboard for a focused box when you come back to the app. So let go of it when the keyboard
// closes. Leaving the app closes it too: then the box keeps the focus, and the keyboard
// comes back with you.
let fullHeight = 0, fullWidth = 0, kbOpen = false, kbTimer = null, backAt = 0;
const kbGone = () => fullHeight - visualViewport.height < 30;
function watchKeyboard() {
  const { width, height } = visualViewport;
  if (width !== fullWidth) { fullWidth = width; fullHeight = 0; kbOpen = false; }  // turned
  fullHeight = Math.max(fullHeight, height);
  // Behind the reading view the terminal keeps its size when the keyboard opens: tmux needn't
  // lay everything out again, and the server can read all of Claude's screen.
  document.documentElement.style.setProperty("--full", `${Math.round(fullHeight)}px`);
  if (fullHeight - height > 120) kbOpen = true;
  if (kbOpen && kbGone()) { clearTimeout(kbTimer); kbTimer = setTimeout(keyboardClosed, 250); }
}
function keyboardClosed() {
  if (!kbOpen || !kbGone() || document.visibilityState !== "visible" || !document.hasFocus()) return;
  // Just back: it may still be on its way up.
  const wait = backAt + 1000 - Date.now();
  if (wait > 0) { clearTimeout(kbTimer); kbTimer = setTimeout(keyboardClosed, wait); return; }
  kbOpen = false;
  if (document.activeElement?.matches("input, textarea")) document.activeElement.blur();
}
function cameBack() {
  if (document.visibilityState !== "visible") return;
  backAt = Date.now();
  if (kbOpen) { clearTimeout(kbTimer); kbTimer = setTimeout(keyboardClosed, 1000); }
}
if (window.visualViewport && touch) {
  visualViewport.addEventListener("resize", watchKeyboard);
  document.addEventListener("visibilitychange", cameBack);
  window.addEventListener("focus", cameBack);
  watchKeyboard();
}
fitViewport();

// WebGL draws the terminal on the GPU: sharper text, smoother scrolling, and
// box-drawing and block characters drawn as exact shapes. If the browser has no
// WebGL, or the GPU drops the context (phones do when backgrounded for long),
// xterm.js falls back to its DOM renderer.
function loadRenderer() {
  if (typeof WebglAddon === "undefined") return;
  try {
    const addon = new WebglAddon.WebglAddon();
    addon.onContextLoss(() => {
      addon.dispose();
      if (webgl === addon) webgl = null;
      // Try again shortly; the DOM renderer covers until then, and for good
      // if the GPU keeps dropping it.
      if (++webglLosses <= 3) setTimeout(loadRenderer, 1000);
    });
    term.loadAddon(addon);
    webgl = addon;
  } catch {
    webgl = null;
  }
}

// The bundled JetBrains Mono (static/vendor/fonts). xterm.js measures the cell
// size when the font is set, so wait for the web font, then set it again: that
// re-measures, rebuilds the glyph atlas and refits the grid.
function loadFont() {
  if (!document.fonts) return;
  const faces = ["400 14px", "700 14px", "italic 400 14px", "italic 700 14px"]
    .map((f) => document.fonts.load(`${f} "${WEB_FONT}"`));
  Promise.allSettled(faces).then(() => {
    term.options.fontFamily = "monospace";
    term.options.fontFamily = TERM_FONT;
    if (webgl) webgl.clearTextureAtlas();
    refit();
  });
}

function refit() {
  if (mode !== "phone") return;
  try { fit.fit(); } catch { /* not visible yet */ }
}
new ResizeObserver(() => refit()).observe(screenEl);

// ---------------------------------------------------------------------------
// Drag to scroll: a vertical drag becomes mouse-wheel events for tmux, which
// scrolls the pane's history (copy mode; it leaves again at the bottom).
// ---------------------------------------------------------------------------
function screenRect() {
  const el = termEl.querySelector(".xterm-screen") || termEl;
  return el.getBoundingClientRect();
}

// Touch on the terminal. A vertical drag scrolls the pane's history line for
// line under your finger, and a flick keeps it gliding (touch the screen to stop
// it). A sideways swipe changes tmux window, a long press opens Copy at that line,
// a tap is a tmux click. Touching also dismisses the compose keyboard; otherwise
// Android brings the keyboard back when the finger lifts.
const LONG_PRESS_MS = 450;
let drag = null, fling = null;
let appScroll = false;      // full-screen / mouse-aware app in the pane: it gets wheel events
let scrollState = { scrolled: false, pos: 0, history: 0 };

function cellHeight() { return screenRect().height / term.rows; }

termEl.addEventListener("touchstart", (e) => {
  if (drag) clearTimeout(drag.timer);
  drag = null;
  const caught = stopFling();
  if (composing()) document.activeElement.blur();
  if (e.touches.length !== 1) return;
  const t = e.touches[0];
  drag = { x0: t.clientX, y0: t.clientY, x: t.clientX, y: t.clientY, active: false, long: false,
           caught, samples: [{ y: t.clientY, at: e.timeStamp }] };
  drag.timer = setTimeout(() => {
    if (!drag || drag.active || drag.horiz) return;
    drag.long = true;
    if (navigator.vibrate) navigator.vibrate(10);
    openCopy(rowTextAt(drag.y));
  }, LONG_PRESS_MS);
}, { capture: true, passive: true });

termEl.addEventListener("touchmove", (e) => {
  if (!drag || e.touches.length !== 1) return;
  const t = e.touches[0];
  if (drag.long) { e.preventDefault(); return; }
  const dx = t.clientX - drag.x0, dy0 = t.clientY - drag.y0;
  if (Math.hypot(dx, dy0) > 10) clearTimeout(drag.timer);
  if (mode !== "phone") return; // desktop mode: the page scrolls and pans
  if (!drag.active && !drag.horiz && Math.abs(dx) > 14 && Math.abs(dx) > 1.5 * Math.abs(dy0)) drag.horiz = true;
  if (drag.horiz) { e.preventDefault(); e.stopPropagation(); drag.dx = dx; return; }
  const dy = t.clientY - drag.y;
  if (!drag.active && Math.abs(dy0) < 8) return;
  drag.active = true;
  e.preventDefault();
  e.stopPropagation();
  drag.y = t.clientY;
  drag.samples.push({ y: t.clientY, at: e.timeStamp });
  if (drag.samples.length > 6) drag.samples.shift();
  scrollBy(dy, t.clientX, t.clientY); // finger down = earlier text, like any phone list
}, { capture: true, passive: false });

function endTouch(e) {
  if (!drag) return;
  clearTimeout(drag.timer);
  if (drag.horiz && e.type === "touchend" && Math.abs(drag.dx || 0) > 60) {
    turnPage(drag.dx < 0);
  }
  if (drag.active && e.type === "touchend") startFling(drag.samples, e.timeStamp);
  // A drag, swipe, long press or catching a glide is not a tap: no click, no focus.
  if (drag.active || drag.long || drag.horiz || drag.caught) { e.preventDefault(); e.stopPropagation(); }
  drag = null;
}
// Swipe left = next tmux window, right = previous (like turning a page).
function turnPage(next) {
  const list = (overview[host] || {}).windows || [], at = list.findIndex((w) => w.index === currentWindow(host));
  if (at < 0 || list.length < 2) return;
  goTo(host, list[(at + (next ? 1 : -1) + list.length) % list.length].index);
  toast(next ? "Next window ›" : "‹ Previous window");
}
termEl.addEventListener("touchend", endTouch, { capture: true, passive: false });
termEl.addEventListener("touchcancel", endTouch, { capture: true, passive: false });
termEl.addEventListener("contextmenu", (e) => e.preventDefault());

// Momentum: carry on at the release speed, slowing like a native list.
function startFling(samples, now) {
  const recent = samples.filter((s) => now - s.at < 100);
  if (recent.length < 2) return;
  const first = recent[0], last = recent[recent.length - 1];
  const v = (last.y - first.y) / Math.max(16, last.at - first.at); // px per ms
  if (Math.abs(v) < 0.25) return;
  fling = { v, at: performance.now(), x: drag.x, y: drag.y };
  const step = (ts) => {
    if (!fling) return;
    const dt = Math.min(48, ts - fling.at);
    fling.at = ts;
    scrollBy(fling.v * dt, fling.x, fling.y);
    fling.v *= Math.exp(-dt / 325);
    const atBottom = fling.v < 0 && !appScroll && !scrollState.scrolled && !pending.inflight && !pending.lines;
    if (Math.abs(fling.v) < 0.03 || atBottom) { fling = null; return; }
    fling.raf = requestAnimationFrame(step);
  };
  fling.raf = requestAnimationFrame(step);
}
function stopFling() {
  if (!fling) return false;
  cancelAnimationFrame(fling.raf);
  fling = null;
  return true;
}

// Pixels to lines. tmux scrolls by whole lines, so the remainder is carried.
let pxCarry = 0, wheelCarry = 0;
const WHEEL_LINES = 3;
const pending = { lines: 0, inflight: false };
function scrollBy(px, x, y) {
  pxCarry += px;
  const cell = cellHeight();
  const lines = Math.trunc(pxCarry / cell);
  if (!lines) return;
  pxCarry -= lines * cell;
  if (appScroll) {
    // Apps scroll several lines per wheel notch (Claude Code: about 3).
    wheelCarry += lines;
    const notches = Math.trunc(wheelCarry / WHEEL_LINES);
    if (notches) { wheelCarry -= notches * WHEEL_LINES; wheel(notches, x, y); }
    return;
  }
  pending.lines += lines;
  flushScroll();
}
// One request at a time; lines that pile up meanwhile go in the next one, so a
// fast drag never queues a backlog of round trips.
function flushScroll() {
  if (pending.inflight || !pending.lines) return;
  if (pending.lines < 0 && !scrollState.scrolled) { pending.lines = 0; return; } // already at the bottom
  const n = pending.lines;
  pending.lines = 0;
  if (send({ t: "scroll", n })) pending.inflight = true;
}
function onScrolled(m) {
  pending.inflight = false;
  scrollState = m;
  renderLatest();
  flushScroll();
}
function scrollToBottom() {
  stopFling();
  pending.lines = 0; pxCarry = 0;
  if (!scrollState.scrolled) return;
  send({ t: "scroll", n: "bottom" });
  scrollState = { ...scrollState, scrolled: false, pos: 0 };
  renderLatest();
}

// While scrolled back: a pill to jump to the latest output, with how far back you are.
const latestEl = document.createElement("button");
latestEl.type = "button";
latestEl.id = "latest";
latestEl.hidden = true;
screenEl.appendChild(latestEl);
latestEl.addEventListener("pointerdown", (e) => e.preventDefault());
latestEl.onclick = scrollToBottom;
function renderLatest() {
  latestEl.hidden = !scrollState.scrolled;
  if (scrollState.scrolled) latestEl.textContent = `↓ Latest · ${scrollState.pos} lines up`;
}

// The text of the terminal row under a screen position.
function rowTextAt(y) {
  const rect = screenRect();
  const row = Math.floor((y - rect.top) / (rect.height / term.rows));
  const buf = term.buffer.active;
  const line = buf.getLine(buf.viewportY + Math.max(0, Math.min(term.rows - 1, row)));
  return line ? line.translateToString(true).trim() : "";
}

// Mouse-wheel events, one per line, for apps that handle scrolling themselves.
function wheel(notches, x, y) {
  const rect = screenRect();
  const col = Math.max(1, Math.min(term.cols, Math.floor((x - rect.left) / (rect.width / term.cols)) + 1));
  const row = Math.max(1, Math.min(term.rows, Math.floor((y - rect.top) / (rect.height / term.rows)) + 1));
  const ev = `\x1b[<${notches > 0 ? 64 : 65};${col};${row}M`;
  send({ t: "in", d: ev.repeat(Math.min(Math.abs(notches), 50)) });
}

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------
function setStatus(state) {
  statusEl.className = "dot" + (state === "ok" ? " ok" : state === "wait" ? " wait" : "");
  statusEl.setAttribute("aria-label", state === "ok" ? "connected" : state === "wait" ? "connecting" : "disconnected");
}

let live = false;        // tmux has drawn on this connection
let liveAt = 0;
let held = [];           // typed while not live: [{obj, at}]
let probe = null;        // timer: waiting for the server to answer a ping
let lastHeard = 0;       // last message from the server
let startedAt = 0, openTimer = null, noteTimer = null;
let shown = "";          // the host and mode on screen
const OPEN_MS = 6000;

// Reconnecting to the same machine keeps the last screen (dimmed), the input mode and
// what you typed; it's replaced when tmux draws. Another machine starts clean.
function connect() {
  clearTimeout(retryTimer); clearTimeout(openTimer); endProbe();
  if (!host) return;
  if (ws) { ws.onopen = ws.onmessage = ws.onclose = null; ws.close(); }
  live = false;
  if (shown !== `${host} ${mode}`) {
    shown = `${host} ${mode}`;
    held = [];
    term.reset();
    paneCmd = ""; paneHarness = ""; panePath = ""; override = null; claudeState = ""; paneSession = ""; readerPeek = false; paneSecret = false; suspectAt = 0; lineOpen = false;
    appScroll = false;
    scrollState = { scrolled: false, pos: 0, history: 0 }; renderLatest();
    applyInputMode();
    updateReader();
  }
  lostActions();
  refit();
  stopFling(); pending.lines = 0; pending.inflight = false; pxCarry = 0;
  screenEl.classList.add("stale");
  setStatus("wait");
  // A reconnect normally takes a blink: only say something if it doesn't.
  clearTimeout(noteTimer);
  noteTimer = setTimeout(() => { if (!live) say(`Connecting to ${host}…`); }, 700);
  const q = new URLSearchParams({ host, mode, cols: term.cols, rows: term.rows });
  if (pendingWindow !== null) q.set("win", pendingWindow);
  const sock = new WebSocket(`${location.protocol === "http:" ? "ws" : "wss"}://${location.host}/ws?${q}`);
  sock.binaryType = "arraybuffer";
  ws = sock;
  startedAt = Date.now();
  openTimer = setTimeout(() => dropped(sock), OPEN_MS);
  sock.onopen = () => {
    clearTimeout(openTimer);
    lastHeard = Date.now();
    pendingWindow = null;
    // The size may have changed while connecting (the keyboard closing, say): the
    // server only knows the size from when the connection started, so always send it.
    refit();
    if (mode === "phone") send({ t: "resize", cols: term.cols, rows: term.rows });
    send({ t: "visible", v: document.visibilityState === "visible" });
  };
  sock.onmessage = (ev) => {
    lastHeard = Date.now();
    if (probe) { endProbe(); if (live) flushHeld(); }
    if (typeof ev.data !== "string") {
      if (!live) { term.write("\x1bc"); goLive(); }  // a full reset, drawn together with what follows
      term.write(new Uint8Array(ev.data), checkPrompt);
      outputSeen();
      return;
    }
    const m = JSON.parse(ev.data);
    if (m.t === "size" && mode === "desktop") term.resize(m.cols, m.rows);
    else if (m.t === "capture") showCapture(m);
    else if (m.t === "pane") onPane(m);
    else if (m.t === "scrolled") onScrolled(m);
    else if (m.t === "suggest") onSuggest(m);
    else if (m.t === "doing") onDoing(m);
    else if (m.t === "overview") { onOverview(m.hosts); usageUpdate(m.usage); }
    else if (m.t === "context") onContext(m);
    else if (m.t === "action") onActionDone(m);
    else if (m.t === "theme") onThemeDone(m);
    else if (m.t === "read") onRead(m);
    else if (m.t === "step") onStep(m);
    else if (m.t === "said") onSaid(m);
    else if (m.t === "complete") onComplete(m);
    else if (m.t === "dirs") onDirs(m);
    else if (m.t === "exit") say(`${host}: session ended. Reconnecting…`);
  };
  sock.onclose = () => dropped(sock);
}

function goLive() {
  live = true; liveAt = Date.now();
  clearTimeout(noteTimer);
  screenEl.classList.remove("stale");
  setStatus("ok"); say("");
  flushHeld();
}

function dropped(sock) {
  if (ws !== sock) return;
  clearTimeout(openTimer); clearTimeout(noteTimer); endProbe();
  sock.onopen = sock.onmessage = sock.onclose = null;
  sock.close();
  ws = null;
  // A connection that lasted starts the waits over; one that dies at once (machine off) doesn't.
  if (live && Date.now() - liveAt > 3000) retry = 0;
  live = false;
  giveBackHeld();
  screenEl.classList.add("stale");
  setStatus("down");
  if (document.visibilityState !== "visible") return;  // coming back to the page reconnects
  const delay = Math.min(10000, 250 * 2 ** retry++);
  if (delay >= 1000) say(`${host}: disconnected. Retrying in ${Math.round(delay / 1000)} s…`);
  if (retry === 3) loadHosts().catch(() => {});  // maybe the login ran out
  retryTimer = setTimeout(connect, delay);
}

function flushHeld() {
  const list = held;
  held = [];
  for (const { obj, at } of list) if (Date.now() - at < HOLD_MS) ws.send(JSON.stringify(obj));
    else if (obj.t === "action") onActionDone({ id: obj.id, ok: false, error: "connection lost, try again" });
}
// Actions whose answer can't come any more; those still held go out on the next connection.
function lostActions() {
  const waiting = new Set(held.map(({ obj }) => obj.id));
  for (const id of [...actionWaits.keys()]) if (!waiting.has(id)) onActionDone({ id, ok: false, error: "connection lost, try again" });
}
// The connection is gone: a message goes back in the box (never a password), keys are dropped.
function giveBackHeld() {
  const texts = held.filter(({ obj }) => obj.t === "paste" && obj.enter && !obj.secret && obj.d).map(({ obj }) => obj.d);
  const lost = held.filter(({ obj }) => obj.t !== "action").length;
  held = [];
  lostActions();
  if (texts.length && !textEl.value) setBox(texts.join("\n"));
  if (lost) toast(texts.length ? "Not sent: connection lost" : "Connection lost, try again");
}

// Phones drop sockets while asleep without telling the page. Ask the server, and
// reconnect if it doesn't answer in time.
function endProbe() { clearTimeout(probe); probe = null; }
function check(ms) {
  if (!ws) { connect(); return; }
  if (ws.readyState !== WebSocket.OPEN) { if (Date.now() - startedAt > 2000) connect(); return; }
  if (probe) return;
  sendRaw({ t: "ping" });
  probe = setTimeout(() => { probe = null; connect(); }, ms);
}
document.addEventListener("visibilitychange", () => {
  const visible = document.visibilityState === "visible";
  // The server skips "Claude is waiting" pushes for a window you're looking at.
  send({ t: "visible", v: visible });
  if (visible) { retry = 0; check(1000); }
});
window.addEventListener("online", () => { retry = 0; check(1000); });
// Changing networks with the page open kills the socket just as quietly.
setInterval(() => {
  if (document.visibilityState === "visible" && live && Date.now() - lastHeard > 9000) check(4000);
}, 5000);

// Ask what the pane runs now instead of at the server's next poll.
let pokeTimer = null, pokeAgain = false, quietTimer = null;
function poke() {
  if (pokeTimer) { pokeAgain = true; return; }
  pokeAgain = false;
  pokeTimer = setTimeout(() => { pokeTimer = null; if (pokeAgain) poke(); }, 250);
  if (live && !probe) sendRaw({ t: "poll" });
}
// Output that stops outside Claude usually means a program ended or asks something.
function outputSeen() {
  clearTimeout(quietTimer);
  quietTimer = setTimeout(() => { if (!AI_COMMANDS.has(paneCmd)) poke(); }, 120);
}

// Host button (bottom left) opens a bottom sheet: machines, Copy, Settings.
const menuEl = $("menu"), hostBtn = $("hostbtn");
const shortName = (h) => h.replace(/-linux$/, "");

// The menu lists every tmux window on every machine, with what runs there and
// Claude's state (from the claude-tmux-state hook). Tap one to go there.
let overview = {};          // host -> { ok, web_window, windows: [{index, name, cmd, path, state, age, msg}] }
let overviewAt = 0;
let pendingWindow = null;   // window the next connection opens on
const STATE_LABEL = { approve: "needs approval", question: "asks you", done: "waiting", working: "working" };
// A window's name is its folder, or what you called it. Its number only tells apart two of a
// kind with the same name; where the topic of a Claude session shows as well, that does too.
function winName(h, w, withTopic = false) {
  const agent = (x) => !!x.runs;
  const twin = ((overview[h] || {}).windows || []).some((x) => x.index !== w.index && x.name === w.name && agent(x) === agent(w) && (!withTopic || (x.topic || "") === (w.topic || "")));
  return twin ? `${w.index}:${w.name}` : w.name;
}
const NEEDS_YOU = new Set(["approve", "question", "done"]);

function tidyPath(p) { return (p || "").replace(/^(\/home\/[^/]+|\/Users\/[^/]+|\/root)(?=\/|$)/, "~"); }
function ago(sec) {
  if (sec < 60) return `${Math.round(sec)}s`;
  if (sec < 3600) return `${Math.round(sec / 60)}m`;
  return `${Math.round(sec / 3600)}h`;
}
function currentWindow(h) { return (overview[h] || {}).web_window; }

function onOverview(hostsInfo) {
  const before = overview;
  overview = hostsInfo || {};
  overviewAt = Date.now();
  // A heads-up when another window starts needing you while you're on the page.
  for (const [h, o] of Object.entries(overview)) {
    for (const w of o.windows || []) {
      const old = ((before[h] || {}).windows || []).find((x) => x.index === w.index);
      const mine = h === host && w.index === currentWindow(h);
      if (!mine && !w.dialog && (w.state === "approve" || w.state === "question") && (!old || old.state !== w.state) && Object.keys(before).length) {
        toast(`${shortName(h)} · ${winName(h, w)} — ${agentLabel(w.harness)} ${STATE_LABEL[w.state]}`);
        if (navigator.vibrate) navigator.vibrate([30, 60, 30]);
      }
    }
  }
  renderBadge();
  renderPrompts();
  clearNotifications();
  if (!menuEl.hidden) renderHosts();
  // Follow a switch made anywhere (another page, a PC). Not while
  // our own switch is still running, or the old value would flip it back.
  const t = (overview[host] || {}).theme;
  if (!themeBusy && THEMES[t] && t !== themeName) applyTheme(t);
}

// Windows needing you, other than the one on screen.
function waitingElsewhere() {
  const out = [];
  for (const [h, o] of Object.entries(overview)) {
    for (const w of o.windows || []) {
      if (NEEDS_YOU.has(w.state) && !(h === host && w.index === currentWindow(h))) out.push({ h, w });
    }
  }
  return out;
}
function renderBadge() {
  const list = waitingElsewhere();
  const badge = $("badge");
  badge.hidden = !list.length;
  badge.textContent = String(list.length);
  badge.classList.toggle("urgent", list.some(({ w }) => w.state === "approve" || w.state === "question"));
  hostBtn.title = list.length ? `${list.length} session(s) waiting for you` : "Machines, copy, settings";
}

let expectWin = null, expectUntil = 0;  // just switched: reports about another window are old news
function goTo(h, index, guess) {
  closeMenu();
  const w = guess || ((overview[h] || {}).windows || []).find((x) => x.index === index);
  if (h !== host) {
    host = h; store.set("host", h);
    pendingWindow = index ?? null;
    renderHosts(); connect();
  } else if (index !== undefined && index !== currentWindow(h)) {
    // If this connection turns out to be dead, the next one opens on that window.
    if (!send({ t: "window", i: index }) || !live || probe) pendingWindow = index;
  } else return;
  if (index === undefined) return;
  if (overview[h]) overview[h].web_window = index;
  renderBadge();
  // The session list already says what runs there: switch the input over right away.
  expectWin = index; expectUntil = Date.now() + 4000;
  if (w) setPane({ cmd: w.cmd, path: w.path, harness: w.runs, claude: w.state, session: w.session, app_scroll: !!w.runs, secret: false }, true);
  renderPrompts();
}

// Claude's windows by what they need, then the shells, then the machines.
const MENU_GROUPS = [
  { key: "needs", label: "Needs you", has: (w) => w.state === "approve" || w.state === "question" },
  { key: "busy", label: "Working", has: (w) => w.state === "working" },
  { key: "quiet", label: "Quiet", has: (w) => w.session || w.runs },
  { key: "shells", label: "Shells", has: () => true },
];
let menuOrder = "", menuOrderAt = 0;
function renderHosts() {
  document.documentElement.style.setProperty("--host", hostColour(host));
  $("hostname").textContent = host ? shortName(host) : "…";
  const groups = MENU_GROUPS.map((g) => ({ ...g, rows: [] }));
  for (const h of hosts) for (const w of (overview[h] || {}).windows || []) groups.find((g) => g.has(w)).rows.push([h, w]);
  for (const g of groups) if (g.key !== "shells") g.rows.sort((a, b) => (b[1].state === "done") - (a[1].state === "done") || a[1].age - b[1].age);
  const order = JSON.stringify(groups.map((g) => g.rows.map(([h, w]) => [h, w.index])));
  if (order !== menuOrder) { menuOrder = order; menuOrderAt = Date.now(); }
  const list = $("menuhosts"), top = list.scrollTop;
  list.replaceChildren(
    ...groups.filter((g) => g.rows.length).flatMap((g) => [
      el("h3", { class: `menuhead ${g.key}` }, g.label), ...g.rows.map(([h, w]) => windowCard(h, w, g.key === "shells"))]),
    el("h3", { class: "menuhead" }, "Machines"), ...hosts.map(machineRow));
  list.scrollTop = top;
}
function windowCard(h, w, shell) {
  const age = w.age + (Date.now() - overviewAt) / 1000, c = w.claude, k = cacheNow(w);
  const asks = w.state === "approve" || w.state === "question";
  const line = shell ? null : el("span", { class: asks ? "winmsg" : "winmsg doing" }, asks ? w.msg || STATE_LABEL[w.state] : doingText(w));
  if (line && !asks) line._win = w;
  const row = el("button", { type: "button", class: `winrow${asks ? " need" : ""}`, "aria-current": String(h === host && w.index === currentWindow(h)) },
    el("span", { class: "wintop" },
      el("span", { class: "winname" }, winName(h, w, true)),
      w.topic && !shell ? el("span", { class: "wintopic" }, w.topic)
        : el("span", { class: "winpath" }, shell && w.cmd !== w.name && !SHELLS.has(w.cmd) ? `${w.cmd} · ${tidyPath(w.path)}` : tidyPath(w.path)),
      el("span", { class: "winhost" }, el("i", { class: "swatch" }), shortName(h))),
    ...(line ? [line] : []));
  if (!shell && (c || w.state)) {
    const pct = c ? Math.min(100, ctxPct(c)) : 0;
    row.append(el("span", { class: "winmeta" },
      ...(c ? [meter(pct, "thin"), el("span", {}, `${Math.round(pct)}%`)] : [el("span", { class: "grow" })]),
      ...(k ? [el("span", { class: k.warm ? "warm" : "cold" }, cacheShort(k))] : []),
      ...(w.state && w.state !== "working" ? [el("span", { class: `state ${w.state}` }, `${STATE_LABEL[w.state]} ${ago(age)}`)] : [])));
  }
  row.style.setProperty("--host", hostColour(h));
  row.onclick = () => {
    // The list just changed under the finger: that tap was meant for another window.
    if (!row._held && Date.now() - menuOrderAt > 450) goTo(h, w.index);
    row._held = false;
  };
  onHold(row, () => { row._held = true; windowActions(h, w, overview[h].windows); });
  return row;
}
function machineRow(h) {
  const o = overview[h] || {}, down = o.ok === false;
  const row = el("div", { class: "machine" },
    el("button", { type: "button", class: "hosthead", "aria-current": String(h === host), onclick: () => { if (h === host) closeMenu(); else goTo(h); } },
      el("i", { class: "swatch" }), el("span", {}, h), ...(down ? [el("span", { class: "sub" }, "unreachable")] : [])),
    ...(o.ok ? [el("button", { type: "button", class: "addrow", "aria-label": `New window on ${h}`, onclick: () => newWindowSheet(h) }, "+ New window")] : []));
  row.style.setProperty("--host", hostColour(h));
  return row;
}
// Press and hold: fires after 500 ms unless the finger moves (scrolling the list).
function onHold(el, fn) {
  let timer = null, x = 0, y = 0;
  el.addEventListener("pointerdown", (e) => {
    x = e.clientX; y = e.clientY;
    timer = setTimeout(() => { timer = null; if (navigator.vibrate) navigator.vibrate(15); fn(); }, 500);
  });
  el.addEventListener("pointermove", (e) => {
    if (timer && Math.hypot(e.clientX - x, e.clientY - y) > 10) { clearTimeout(timer); timer = null; }
  });
  ["pointerup", "pointercancel", "pointerleave"].forEach((ev) => el.addEventListener(ev, () => { clearTimeout(timer); timer = null; }));
  el.addEventListener("contextmenu", (e) => e.preventDefault());
}

// ---------------------------------------------------------------------------
// Window actions: a second bottom sheet, built per use.
// ---------------------------------------------------------------------------
const actionsEl = $("actions"), actionsBody = $("actionsbody");
let actionSeq = 0;
const actionWaits = new Map();
actionsEl.addEventListener("click", (e) => { if (e.target === actionsEl) closeActions(); });
function closeActions() { actionsEl.hidden = true; actionsBody.replaceChildren(); }

function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") e.className = v; else if (k.startsWith("on")) e[k] = v; else e.setAttribute(k, v);
  }
  e.append(...kids);
  return e;
}
function sheet(title, ...content) {
  actionsBody.replaceChildren(el("div", { class: "grabber", "aria-hidden": "true" }), el("h3", { class: "sheettitle" }, title), ...content);
  closeMenu();
  actionsEl.hidden = false;
}

function act(msg) {
  const id = ++actionSeq;
  return new Promise((resolve) => {
    if (!send({ t: "action", id, ...msg })) { resolve({ ok: false, error: "not connected" }); return; }
    actionWaits.set(id, resolve);
  });
}
function onActionDone(m) {
  const resolve = actionWaits.get(m.id);
  actionWaits.delete(m.id);
  if (resolve) resolve(m);
}
function failed(what, r) { say(`${what} failed: ${r.error || "unknown error"}`, 4000); }

function windowActions(h, w, windows) {
  const label = `${shortName(h)} · ${winName(h, w)}`;
  const pos = windows.findIndex((x) => x.index === w.index);
  const left = windows[pos - 1], right = windows[pos + 1];
  const move = async (other) => {
    closeActions();
    const r = await act({ op: "move", host: h, i: w.index, to: other.index });
    if (!r.ok) failed("Move", r);
  };
  sheet(label,
    el("p", { class: "sheettext" }, ...(w.topic ? [w.topic, el("br")] : []), tidyPath(w.path)),
    el("div", { class: "sheetactions" },
      el("button", { type: "button", onclick: () => renameSheet(h, w) }, "Rename"),
      el("button", { type: "button", onclick: () => move(left), ...(left ? {} : { disabled: "" }) }, "‹ Move left"),
      el("button", { type: "button", onclick: () => move(right), ...(right ? {} : { disabled: "" }) }, "Move right ›")),
    el("button", { type: "button", class: "danger wide", onclick: () => closeSheet(h, w) }, "Close window…"));
}

function renameSheet(h, w) {
  const input = el("input", { type: "text", class: "sheetinput", value: w.name, maxlength: "50",
    autocapitalize: "off", autocorrect: "off", spellcheck: "false", enterkeyhint: "done" });
  const save = async () => {
    const name = input.value.trim();
    if (!name || name === w.name) { closeActions(); return; }
    closeActions();
    const r = await act({ op: "rename", host: h, i: w.index, name });
    if (!r.ok) failed("Rename", r);
  };
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); save(); } });
  sheet(`Rename ${shortName(h)} · ${winName(h, w)}`, input,
    el("div", { class: "sheetactions" },
      el("button", { type: "button", onclick: closeActions }, "Cancel"),
      el("button", { type: "button", class: "primary", onclick: save }, "Rename")));
  input.focus(); input.select();
}

function closeSheet(h, w) {
  const agent = w.runs, name = agentLabel(agent);
  const where = `${tidyPath(w.path)}`;
  sheet(`Close ${shortName(h)} · ${winName(h, w)}?`,
    el("p", { class: "sheettext" }, agent
      ? `${name} is running there (${where}). It will be stopped before the window closes${HARNESS_UI[agent]?.resume ? `; the conversation can be resumed later with ${HARNESS_UI[agent].resume}` : ""}.`
      : `Everything running in this window (${w.cmd || "shell"} in ${where}) will be ended.`),
    el("div", { class: "sheetactions" },
      el("button", { type: "button", onclick: closeActions }, "Cancel"),
      el("button", { type: "button", class: "danger", onclick: async () => {
        closeActions();
        say(`Closing ${w.name}…`);
        const r = await act({ op: "close", host: h, i: w.index });
        say("");
        if (r.ok) toast("Window closed"); else failed("Close", r);
      } }, "Close window")));
}

// New window: a shell, a shell in the current folder, or an agent in a folder.
function folderChoices(h) {
  const seen = new Set();
  for (const w of (overview[h] || {}).windows || []) if (w.path) seen.add(tidyPath(w.path));
  seen.add("~");
  return [...seen];
}
async function createWindow(h, kind, path) {
  closeActions();
  say(`Opening a new window on ${shortName(h)}…`);
  const r = await act({ op: "new", host: h, kind, path });
  say("");
  if (!r.ok) { failed("New window", r); return; }
  goTo(h, r.index ?? undefined);
}
// The + in the dock: another agent in the folder of the one on screen. Its own process
// stays in the folder it was started in, so that is the project, wherever its commands went.
const anotherBtn = $("another");
anotherBtn.addEventListener("pointerdown", (e) => e.preventDefault());
anotherBtn.onclick = async () => {
  if (!inAgent() || !panePath) return;
  anotherBtn.disabled = true;  // a double tap opens one
  try { await createWindow(host, paneHarness, panePath); } finally { anotherBtn.disabled = false; }
};
let startKind = store.get("startkind", "");  // the agent picked last, where there are several
function newWindowSheet(h) {
  const kinds = harnesses.filter((x) => x.start);
  if (!kinds.some((k) => k.name === startKind)) startKind = kinds[0]?.name || "";
  const here = h === host && panePath ? tidyPath(panePath) : null;
  const shellRow = el("div", { class: "sheetactions" },
    el("button", { type: "button", onclick: () => createWindow(h, "shell", "~") }, "Shell"));
  if (here && here !== "~") {
    shellRow.append(el("button", { type: "button", onclick: () => createWindow(h, "shell", here) }, `Shell in ${here}`));
  }
  const chips = el("div", { class: "folderchips" });
  const input = el("input", { type: "text", class: "sheetinput", placeholder: "~/project", autocapitalize: "off",
    autocorrect: "off", spellcheck: "false", enterkeyhint: "go" });
  const showChips = (items) => {
    chips.replaceChildren(...items.map((f) => el("button", { type: "button", class: "chip", onclick: () => createWindow(h, startKind, f) }, f)));
  };
  showChips(folderChoices(h));
  dirTarget = { h, input, showChips };
  input.addEventListener("input", () => {
    const q = input.value.trim();
    if (!q) { showChips(folderChoices(h)); return; }
    requestDirs(h, q);
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && input.value.trim()) { e.preventDefault(); createWindow(h, startKind, input.value.trim()); }
  });
  const pick = kinds.length < 2 ? [] : [el("div", { class: "folderchips" }, ...kinds.map((k) => el("button", { type: "button", class: "chip",
    "aria-pressed": String(k.name === startKind), onclick: () => { startKind = k.name; store.set("startkind", startKind); newWindowSheet(h); } }, k.label)))];
  sheet(`New window on ${shortName(h)}`, shellRow,
    ...(kinds.length ? [...pick, el("h4", { class: "sheetsub" }, `${agentLabel(startKind)} in…`), chips, input] : []));
}

let dirTarget = null, dirId = 0, dirTimer = null;
function requestDirs(h, q) {
  clearTimeout(dirTimer);
  dirTimer = setTimeout(() => send({ t: "dirs", id: ++dirId, host: h, q }), 150);
}
function onDirs(m) {
  if (m.id !== dirId || !dirTarget || actionsEl.hidden) return;
  dirTarget.showChips(m.items.length ? m.items : [dirTarget.input.value.trim()]);
}

function openMenu() { textEl.blur(); secretEl.blur(); renderHosts(); menuOrderAt = 0; $("menuhosts").scrollTop = 0; menuEl.hidden = false; askDoing(); }

// What each Claude is at, or the start of its last reply; asked for while the menu is open.
let doing = {};  // session -> {now: {n, s} or {t} or {you}, reply}
function doingText(w) {
  const d = doing[w.session] || {}, now = d.now || {};
  const text = w.state !== "working" ? d.reply || (now.you && `You: ${now.you}`) : now.n ? stepName(now) : now.you ? `You: ${now.you}` : now.t;
  return text || "\u00a0";  // the line keeps its height, so nothing moves under your finger
}
function askDoing() { if (!menuEl.hidden && document.visibilityState === "visible") sendRaw({ t: "doing" }); }
setInterval(askDoing, 4000);
function onDoing(m) {
  doing = { ...doing, ...m.sessions };
  for (const line of $("menuhosts").querySelectorAll(".doing")) line.textContent = doingText(line._win);
}
function closeMenu() { menuEl.hidden = true; }
hostBtn.addEventListener("pointerdown", (e) => e.preventDefault());
hostBtn.onclick = openMenu;
menuEl.addEventListener("click", (e) => { if (e.target === menuEl) closeMenu(); });

// ---------------------------------------------------------------------------
// Shortcut bar, with sticky Ctrl / Alt
// ---------------------------------------------------------------------------
const keysEl = $("keys");
let shortcuts = parseShortcuts(savedShortcuts()).sections;
const armed = { ctrl: false, alt: false };

// In Claude Code: first the keys for what Claude is doing, then the rest, so a state
// that lags (Esc doesn't report one) never hides a key.
function rowKeys() {
  if (inputMode() === "shell") return [...shortcuts.shell, ...shortcuts.all];
  const order = !paneHarness ? []
    : claudeState === "approve" || claudeState === "question" ? ["ask", "idle", "working"]
      : claudeState === "working" ? ["working", "idle", "ask"] : ["idle", "working", "ask"];
  const seen = new Set();
  return [...order, "ai", "all"].flatMap((n) => shortcuts[n]).filter((sc) => {
    const id = `${sc.kind} ${sc.data}`;
    return !seen.has(id) && seen.add(id);
  });
}

let keysShown = "", keysAt = 0;
function renderKeys() {
  const row = rowKeys(), sig = JSON.stringify(row);
  if (sig === keysShown) return;
  keysShown = sig; keysAt = Date.now();
  keysEl.replaceChildren();
  for (const sc of row) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = sc.label;
    b._shortcut = sc;
    if (sc.kind === "mod") b.classList.toggle("armed", armed[sc.data]);
    keysEl.appendChild(b);
  }
  keysEl.scrollLeft = 0;
}

function disarm() {
  armed.ctrl = armed.alt = false;
  keysEl.querySelectorAll("button.armed").forEach((b) => b.classList.remove("armed"));
}

// Applies armed Ctrl/Alt to a key sequence: a single character, or an arrow /
// Home / End key (CSI 1;<mod><letter>).
function modified(seq) {
  if (!armed.ctrl && !armed.alt) return seq;
  const csi = seq.match(/^\x1b\[([A-DFH])$/);
  if (csi) return `\x1b[1;${1 + (armed.alt ? 2 : 0) + (armed.ctrl ? 4 : 0)}${csi[1]}`;
  if ([...seq].length === 1) {
    let out = seq;
    if (armed.ctrl) out = ctrlChar(seq) ?? seq;
    if (armed.alt) out = "\x1b" + out;
    return out;
  }
  return seq;
}

// Keep focus in the compose box so the phone keyboard stays open.
keysEl.addEventListener("pointerdown", (e) => { if (e.target.closest("button")) e.preventDefault(); });
keysEl.addEventListener("click", (e) => {
  const b = e.target.closest("button");
  const s = b && b._shortcut;
  // The row just changed under the finger: that tap was meant for another key
  // (Esc must never turn into 1 = approve).
  if (!s || Date.now() - keysAt < 450) return;
  if (s.kind === "mod") {
    armed[s.data] = !armed[s.data];
    b.classList.toggle("armed", armed[s.data]);
  } else if (s.kind === "insert") {
    insertText(s.data, false);
  } else if (s.data === "\x7f" && boxEl().value && !armed.ctrl && !armed.alt) {
    eraseInBox();
  } else if (s.data === "\t" && inputMode() === "shell" && !secretOn && textEl.value) {
    shellTab();
  } else {
    if (inputMode() === "shell") {
      if (["\x1b[A", "\x1b[B", "\x12"].includes(s.data)) setLineOpen(true);
      else if (["\r", "\x03", "\x04", "\x15"].includes(s.data)) setLineOpen(false);
    }
    // tmux keys (⇞, new window…) and q work in scroll-back; the rest go to the program.
    const prefix = (overview[host] || {}).prefix;
    if (s.data.includes(PREFIX) && !prefix) { toast("This machine's multiplexer has no prefix key"); return; }
    send({ t: "in", d: modified(s.data).replaceAll(PREFIX, prefix), keepScroll: s.data.startsWith(PREFIX) || s.data === "q" });
    if (["\x0f", "\x14", "\x1b\x1b"].includes(s.data)) peekTerminal("This opens in the terminal");
    disarm();
  }
});

// ---------------------------------------------------------------------------
// Compose box: the phone keyboard (autocorrect) and dictation.
// ---------------------------------------------------------------------------
function grow() {
  // Long text gets the box's full width, with the buttons below it (reading view).
  $("compose").classList.toggle("tall", textEl.value.length > 70 || textEl.value.includes("\n"));
  textEl.style.height = "auto";
  textEl.style.height = Math.min(textEl.scrollHeight + 2, innerHeight * 0.4) + "px";
}
// A message to Claude and a shell command are separate drafts: when the pane changes
// from one to the other, so does the text, and a message never ends up at a prompt.
const DRAFT = { ai: "draft", shell: "draftShell" };
let boxMode = store.get("boxMode", "ai") === "shell" ? "shell" : "ai";
function saveDraft() { store.set(DRAFT[boxMode], textEl.value); }
function setBox(text) {
  textEl.value = lastValue = text;
  textEl.setSelectionRange(text.length, text.length);
  saveDraft(); grow(); updateDock();
}
function switchDraft(to) {
  if (to === boxMode) return;
  saveDraft();
  boxMode = to; store.set("boxMode", to);
  setBox(store.get(DRAFT[to], ""));
}

// The box you type in: the message box, or the masked one while a program reads a password.
const secretEl = $("secret");
let secretOn = false;
function boxEl() { return secretOn ? secretEl : textEl; }
function composing() { return document.activeElement === textEl || document.activeElement === secretEl; }
function eraseInBox() {
  const box = boxEl(), end = box.selectionEnd;
  const start = box.selectionStart === end ? end - ([...box.value.slice(0, end)].at(-1) || "").length : box.selectionStart;
  box.setRangeText("", start, end, "end");
  if (!secretOn) { lastValue = textEl.value; saveDraft(); grow(); updateDock(); requestSuggest(); }
}

function insertText(text, spaced) {
  if (secretOn) { secretEl.setRangeText(text, secretEl.selectionStart, secretEl.selectionEnd, "end"); return; }
  const start = textEl.selectionStart ?? textEl.value.length;
  const end = textEl.selectionEnd ?? start;
  const before = textEl.value.slice(0, start), after = textEl.value.slice(end);
  let piece = text;
  if (spaced && before && !/\s$/.test(before)) piece = " " + piece;
  if (spaced && after && !/^\s/.test(after)) piece += " ";
  textEl.value = before + piece + after;
  const pos = before.length + piece.length;
  textEl.setSelectionRange(pos, pos);
  lastValue = textEl.value;
  grow();
  saveDraft();
  updateDock();
}

let lastValue = textEl.value = store.get(DRAFT[boxMode], "");
let shiftEnter = false;
grow();
textEl.addEventListener("input", () => {
  // With Ctrl or Alt armed, the next letter typed goes straight to the terminal.
  if ((armed.ctrl || armed.alt) && textEl.value.length === lastValue.length + 1) {
    const pos = textEl.selectionStart;
    const ch = textEl.value[pos - 1];
    textEl.value = textEl.value.slice(0, pos - 1) + textEl.value.slice(pos);
    textEl.setSelectionRange(pos - 1, pos - 1);
    send({ t: "in", d: modified(ch) });
    disarm();
  }
  if (inputMode() === "shell" && textEl.value.includes("\n") && !shiftEnter) {
    const v = textEl.value, pos = textEl.selectionStart;
    if (v[pos - 1] === "\n" && v.slice(0, pos - 1) + v.slice(pos) === lastValue) {
      // Just a line break: Enter from keyboards that don't send a keydown for it.
      textEl.value = lastValue;
      $("compose").requestSubmit();
      return;
    }
    // Anything more is pasted text. It keeps its lines and waits for Send; only the line
    // break that comes along at the end of a copied command goes.
    if (pos === v.length) textEl.value = v.replace(/\n+$/, "");
  }
  shiftEnter = false;
  lastValue = textEl.value;
  grow();
  saveDraft();
  updateDock();
  if (inputMode() === "shell") requestSuggest(); else requestComplete();
});

// Backspace in an empty box goes to the terminal, where ⇥ or ↑ may have left text.
// Holding it to clear the box stops there.
let eraseTerm = false;
for (const box of [textEl, secretEl]) {
  box.addEventListener("keydown", (e) => {
    if (e.key !== "Backspace") return;
    if (!e.repeat) eraseTerm = !box.value;
    if (!box.value) { e.preventDefault(); if (eraseTerm) send({ t: "in", d: "\x7f" }); }
  });
  // Keyboards that don't say which key it was.
  box.addEventListener("beforeinput", (e) => {
    if (e.inputType === "deleteContentBackward" && !box.value) { e.preventDefault(); send({ t: "in", d: "\x7f" }); }
  });
}

$("send").addEventListener("pointerdown", (e) => e.preventDefault());
$("compose").addEventListener("submit", (e) => {
  e.preventDefault();
  if (secretOn) {
    if (!send({ t: "paste", d: secretEl.value, enter: true, secret: true })) { say("Not connected.", 3000); return; }
    secretEl.value = "";
    setTimeout(poke, 150);
    return;
  }
  // While Claude has a question open, what you write is the answer to it.
  const own = inputMode() === "ai" ? ownAnswer(textEl.value) : "";
  if (own) { if (own === "taken") setBox(""); return; }
  const message = { t: "paste", d: textEl.value, enter: true };
  if (!(inputMode() === "ai" && readerOn() ? sendToMain(message) : send(message))) { say("Not connected; message kept.", 3000); return; }
  if (inputMode() === "ai") messageSent(textEl.value); else errandSent(textEl.value);
  setLineOpen(false);
  setBox("");
  if (inputMode() === "shell") setTimeout(requestSuggest, 700);
});
textEl.addEventListener("keydown", (e) => {
  if (e.key !== "Enter" || e.isComposing) return;
  shiftEnter = e.shiftKey;
  if (e.ctrlKey || e.metaKey || (inputMode() === "shell" && !e.shiftKey)) {
    e.preventDefault();
    $("compose").requestSubmit();
  }
});

// ---------------------------------------------------------------------------
// AI / shell input. tmux reports what the pane runs: AI coding tools get a
// prose box (autocorrect, capitals, Enter = new line); anything else, a command
// line (no autocorrect, monospace, Enter runs it) with suggestions from the
// host's shell history and file names. The chip overrides; tapping it again,
// or a different program starting, goes back to automatic.
// ---------------------------------------------------------------------------
// The agents that have a plugin on the server, and what their windows are called.
let harnesses = store.get("harnesses", [{ name: "claude", label: "Claude", start: true }]);
const HARNESS_UI = {};  // by name, from harness-<name>.js: what only the page needs to know
function agentLabel(name) { return harnesses.find((h) => h.name === name)?.label || "The agent"; }
const AI_COMMANDS = new Set([
  "claude", "codex", "opencode", "aider", "gemini", "goose", "crush", "cursor-agent",
  "qwen", "pi", "amp", "droid", "copilot", "hermes", "kimi", "llm", "ollama",
]);
const chipsEl = $("chips");
const composeEl = $("compose"), inmodeEl = $("inmode"), suggestEl = $("suggest"), accessoryEl = $("accessory");
let paneCmd = "", panePath = "", override = null, appliedMode = null;
let paneHarness = "";     // the coding agent in it, if it has a plugin (harness/ on the server)
let claudeState = "";     // approve, question, working, done or "" in the pane on screen
let lineOpen = false;     // shell: ⇥ or ↑ left text on the terminal's own line

const SHELLS = new Set(["bash", "zsh", "sh", "fish", "dash"]);

// Not known yet (just connected): stay as it was, so the keyboard doesn't jump.
function autoMode() { return !paneCmd ? boxMode : paneHarness || AI_COMMANDS.has(paneCmd) ? "ai" : "shell"; }
function inputMode() { return override || autoMode(); }

function applyInputMode() {
  const m = inputMode(), shell = m === "shell";
  switchDraft(m);
  composeEl.classList.toggle("shell", shell);
  inmodeEl.textContent = shell ? "$" : "AI";
  composeEl.classList.toggle("secret", secretOn);
  inmodeEl.classList.toggle("shell", shell);
  inmodeEl.classList.toggle("manual", override !== null);
  inmodeEl.title = `${shell ? "Shell" : "AI"} input (${override === null ? "follows the pane" : "chosen by you"}` +
    `${paneCmd ? `; pane runs ${paneCmd}` : ""}). Tap to switch.`;
  inmodeEl.setAttribute("aria-label", inmodeEl.title);
  textEl.spellcheck = !shell;
  textEl.setAttribute("autocorrect", shell ? "off" : "on");
  textEl.setAttribute("autocapitalize", shell ? "none" : "sentences");
  textEl.setAttribute("enterkeyhint", shell ? "go" : "enter");
  textEl.placeholder = !shell ? (askOpen() ? "Or say it your way…" : "Message…") : lineOpen ? "…adds to the line above" : `${tidyPath(panePath)} $`.trim();
  renderKeys();
  if (shell) requestSuggest(); else requestComplete();
  updateDock();
  if (appliedMode && appliedMode !== m && document.activeElement === textEl) {
    // Android reads the keyboard flags (autocorrect, capitals) on focus.
    textEl.blur();
    textEl.focus();
  }
  appliedMode = m;
}

inmodeEl.addEventListener("pointerdown", (e) => e.preventDefault());
inmodeEl.onclick = () => {
  const text = textEl.value;
  override = override === null ? (autoMode() === "ai" ? "shell" : "ai") : null;
  if (text) setBox("");  // you're changing how this text is sent, so it comes along
  applyInputMode();
  if (text) setBox(text);
};

let paneAt = 0;  // when the server last said what the pane runs
function onPane(m) {
  if (expectWin !== null) {
    if (m.win !== expectWin && Date.now() < expectUntil) return;
    expectWin = null;
  }
  pendingWindow = null;
  paneAt = Date.now();
  const moved = m.win !== null && overview[host] && overview[host].web_window !== m.win;
  if (moved) { overview[host].web_window = m.win; renderBadge(); }
  setPane(m, moved);
}
function setPane(m, moved) {
  const session = m.session || "";
  const same = !moved && session === paneSession && m.cmd === paneCmd && (m.harness || "") === paneHarness && m.path === panePath && m.claude === claudeState && !!m.app_scroll === appScroll;
  if (moved || m.cmd !== paneCmd) { override = null; lineOpen = false; }
  if (moved) { suspectAt = 0; setTimeout(checkPrompt, 0); }
  paneCmd = m.cmd || "";
  paneHarness = m.harness || "";
  panePath = m.path || "";
  claudeState = m.claude || "";
  if (moved || session !== paneSession) readerPeek = false;
  paneSession = session;
  appScroll = !!m.app_scroll;
  paneSecret = !!m.secret;
  if (!same) { applyInputMode(); updateReader(); }
  updateSecret();
  renderErrand();
  if (!same && !menuEl.hidden) renderHosts();
}

function setLineOpen(on) {
  if (on === lineOpen) return;
  lineOpen = on;
  applyInputMode();
}

// ---------------------------------------------------------------------------
// Passwords. The server sees when a program on the machine reads one (its terminal stops
// echoing). A prompt further away, in ssh inside the pane or a container, is only
// recognised by its text, which also makes the switch immediate everywhere. The masked
// box is never saved, suggested from, or put back after a lost connection.
// ---------------------------------------------------------------------------
let paneSecret = false;   // the server says so
let suspectAt = 0;        // since when the cursor has been at something like "Password:"
const PROMPT = /(pass(word|phrase|code)|\bpin\b).{0,160}[:?]\s*$/i;

function checkPrompt() {
  const buf = term.buffer.active, y = buf.baseY + buf.cursorY;
  const row = (n, end) => { const l = n >= 0 && buf.getLine(n); return l ? l.translateToString(false, 0, end) : ""; };
  const line = row(y, buf.cursorX), above = row(y - 1);
  // A long prompt (ssh key paths) wraps: read it together with a full row above.
  const hit = PROMPT.test(line) || (/[:?]\s*$/.test(line) && !/\s$/.test(above) && PROMPT.test(above + line));
  if (hit === !!suspectAt) return;
  suspectAt = hit ? Date.now() : 0;
  if (hit) poke();
  updateSecret();
}

function updateSecret() {
  // Text alone doesn't count in an AI tool, or once the server has said it's a plain shell prompt.
  const looksIt = suspectAt && !AI_COMMANDS.has(paneCmd) && !(SHELLS.has(paneCmd) && paneAt > suspectAt);
  const on = paneSecret || !!looksIt;
  if (on === secretOn) return;
  const typing = composing();
  secretOn = on;
  secretEl.value = "";
  showSecret(false);
  $(on ? "secretbox" : "textbox").hidden = false;
  if (typing) boxEl().focus();  // before the other one goes, so the keyboard stays up
  $(on ? "textbox" : "secretbox").hidden = true;
  composeEl.classList.toggle("secret", on);
  if (on) hideSuggest(); else applyInputMode();
}
function showSecret(show) {
  secretEl.type = show ? "text" : "password";
  $("peek").setAttribute("aria-pressed", String(show));
  $("peek").textContent = show ? "Hide" : "Show";
}
$("peek").addEventListener("pointerdown", (e) => e.preventDefault());
$("peek").onclick = () => showSecret(secretEl.type === "password");

// What the accessory row shows. Shell + typing: suggestions (with ⇥ first).
// Otherwise: the shortcut keys for this mode. Writing a message to an AI tool:
// the row steps aside so the keyboard leaves more of the terminal visible.
let haveSuggestions = false;
function updateDock() {
  const focused = composing();
  const shell = inputMode() === "shell";
  const hasText = textEl.value.trim() !== "";
  composeEl.classList.toggle("hastext", hasText);
  const showSuggest = focused && haveSuggestions && !secretOn;
  suggestEl.hidden = !showSuggest;
  // The reading view has replies instead of raw keys; those are one tap away in the terminal.
  const reading = readerOn();
  keysEl.hidden = showSuggest || reading;
  chipsEl.hidden = showSuggest || !reading;
  if (showSuggest) setFold(false);
  if (!hasText) $("dictated").hidden = true;
  accessoryEl.hidden = !shell && focused && hasText && !secretOn && !showSuggest;
}
for (const box of [textEl, secretEl]) {
  box.addEventListener("focus", updateDock);
  box.addEventListener("blur", () => setTimeout(updateDock, 0));
}

let sugId = 0, sugTimer = null;
function requestSuggest() {
  // Whole commands only help on an empty line, and never while a password is asked for.
  if (secretOn || lineOpen || textEl.value.includes("\n")) { hideSuggest(); return; }
  clearTimeout(sugTimer);
  sugTimer = setTimeout(() => send({ t: "suggest", id: ++sugId, q: textEl.value }), 120);
}
function hideSuggest() {
  clearTimeout(sugTimer); sugId++;
  haveSuggestions = false; suggestEl.replaceChildren();
  updateDock();
}

function onSuggest(m) {
  if (m.id !== sugId || inputMode() !== "shell") return;
  suggestEl.replaceChildren();
  const tab = document.createElement("button");
  tab.type = "button"; tab.className = "tab"; tab.textContent = "⇥";
  tab.title = "Type this into the shell and press Tab";
  tab._tab = true;
  suggestEl.appendChild(tab);
  for (const it of m.items || []) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = it.text;
    b.title = it.kind === "path" ? "file or directory" : "from history";
    if (it.kind === "path") b.classList.add("path");
    b._text = it.text;
    suggestEl.appendChild(b);
  }
  haveSuggestions = true;
  suggestEl.scrollLeft = 0;
  updateDock();
}

// Tap a suggestion to put it in the box; hold to run it straight away.
let chipHold = null;
suggestEl.addEventListener("pointerdown", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  e.preventDefault();
  if (b._tab || b._complete) return;
  chipHold = { b, fired: false, timer: setTimeout(() => {
    chipHold.fired = true;
    if (navigator.vibrate) navigator.vibrate(15);
    if (send({ t: "paste", d: b._text, enter: true })) {
      textEl.value = lastValue = "";
      saveDraft(); grow(); hideSuggest(); setTimeout(requestSuggest, 700);
    }
  }, 500) };
});
["pointerup", "pointercancel", "pointerleave"].forEach((ev) =>
  suggestEl.addEventListener(ev, () => { if (chipHold) clearTimeout(chipHold.timer); }));
suggestEl.addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  if (b._tab) { shellTab(); return; }
  if (b._complete) { takeCompletion(b._complete); return; }
  if (chipHold && chipHold.b === b && chipHold.fired) { chipHold = null; return; }
  chipHold = null;
  textEl.value = lastValue = b._text;
  textEl.setSelectionRange(textEl.value.length, textEl.value.length);
  saveDraft(); grow(); requestSuggest();
});

// ⇥: hand what's typed to the shell and press Tab, for its own completion.
function shellTab() {
  const text = textEl.value;
  if (!send({ t: "paste", d: text, enter: false })) return;
  send({ t: "in", d: "\t" });
  setBox("");
  if (text) setLineOpen(true); else requestSuggest();
}

// Attach: upload files to the host (~/.cache/duckmux/uploads) and put their
// paths in the message; Claude Code reads images and files by path. Big photos
// are scaled down first (2048 px, JPEG) to save time and tokens.
const fileEl = $("file");
$("attach").addEventListener("pointerdown", (e) => e.preventDefault());
$("attach").onclick = () => fileEl.click();
fileEl.onchange = () => { uploadFiles([...fileEl.files]); fileEl.value = ""; };
textEl.addEventListener("paste", (e) => {
  const files = [...(e.clipboardData?.files || [])];
  if (files.length) { e.preventDefault(); uploadFiles(files); }
});

async function shrinkImage(file) {
  if (!/^image\/(jpeg|png|webp|heic|heif)$/.test(file.type) || file.size < 1.5e6) return file;
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
    const scale = Math.min(1, 2048 / Math.max(bmp.width, bmp.height));
    const c = document.createElement("canvas");
    c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
    c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
    const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.88));
    if (!blob || blob.size >= file.size) return file;
    return new File([blob], file.name.replace(/\.\w+$/, "") + ".jpg", { type: "image/jpeg" });
  } catch {
    return file;
  }
}

function uploadOne(file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/upload?host=${encodeURIComponent(host)}`);
    xhr.setRequestHeader("X-Filename", file.name.replace(/[^\x20-\x7e]/g, "-") || "upload");
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    xhr.onload = () => xhr.status < 300 ? resolve(JSON.parse(xhr.responseText).path) : reject(new Error(xhr.responseText || xhr.status));
    xhr.onerror = () => reject(new Error("network error"));
    xhr.send(file);
  });
}

const attachEl = $("attach");
async function uploadFiles(files) {
  if (!files.length) return;
  attachEl.classList.add("busy");
  try {
    for (const [i, raw] of files.entries()) {
      const label = files.length > 1 ? `${i + 1}/${files.length} ` : "";
      say(`Uploading ${label}${raw.name}…`);
      const file = await shrinkImage(raw);
      const path = await uploadOne(file, (f) => say(`Uploading ${label}${raw.name}… ${Math.round(f * 100)}%`));
      insertText(path, true);
    }
    say("");
    toast(files.length > 1 ? `Attached ${files.length} files` : "Attached");
    textEl.focus();
  } catch (err) {
    say(`Upload failed: ${err.message || err}`, 5000);
  } finally {
    attachEl.classList.remove("busy");
  }
}

// Dictation: record raw PCM in the browser, transcribe with the speech service. The recorder
// takes the message box's place; the text then waits in the box for you to check.
const micEl = $("mic"), recEl = $("recorder"), waveEl = $("wave"), recDone = $("recdone");
const MAX_RECORD_MS = 5 * 60 * 1000, BARS = 34;
let rec = null;      // while recording: {stream, ctx, chunks, started, timer, levels, ...}
let recTurn = 0;     // which recording the panel is for: Cancel ends it at any point
waveEl.append(...Array.from({ length: BARS }, () => el("i")));

for (const b of [micEl, recDone, $("reccancel")]) b.addEventListener("pointerdown", (e) => e.preventDefault());
micEl.onclick = () => { if (recEl.hidden) startRecording(); };
recDone.onclick = stopRecording;
$("reccancel").onclick = () => { recTurn++; endRecording()?.ctx.close(); showRecorder(false); };

function showRecorder(on) {
  recEl.hidden = !on;
  $("dock").classList.toggle("recording", on);
  recDone.disabled = false;
  recDone.textContent = "Done";
  $("rectime").textContent = "0:00";
  for (const bar of waveEl.children) bar.style.transform = "scaleY(0.06)";
  if (!on) grow();
}
function endRecording() {
  const r = rec;
  rec = null;
  if (!r) return null;
  clearInterval(r.timer);
  r.stream.getTracks().forEach((t) => t.stop());
  return r;
}
// One bar per 1/16 s, the newest at the right.
function heard(r, samples) {
  r.chunks.push(samples);
  for (const s of samples) r.peak = Math.max(r.peak, Math.abs(s));
  r.count += samples.length;
  if (r.count < r.ctx.sampleRate / 16) return;
  r.levels.push(Math.max(0.06, Math.min(1, Math.sqrt(r.peak) * 1.15)));
  r.levels.shift();
  r.peak = r.count = 0;
  r.levels.forEach((h, i) => { waveEl.children[i].style.transform = `scaleY(${h.toFixed(2)})`; });
}

async function startRecording() {
  const turn = ++recTurn;
  showRecorder(true);
  let stream = null;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    let ctx;
    try { ctx = new AudioContext({ sampleRate: 16000 }); } catch { ctx = new AudioContext(); }
    await ctx.audioWorklet.addModule("/static/recorder-worklet.js");
    if (turn !== recTurn) { stream.getTracks().forEach((t) => t.stop()); ctx.close(); return; }  // cancelled meanwhile
    const source = ctx.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(ctx, "recorder");
    const mute = ctx.createGain();
    mute.gain.value = 0;
    const r = rec = { stream, ctx, chunks: [], started: Date.now(), levels: Array(BARS).fill(0.06), peak: 0, count: 0 };
    node.port.onmessage = (ev) => { if (rec === r) heard(r, ev.data); };
    source.connect(node).connect(mute).connect(ctx.destination);
    r.timer = setInterval(() => {
      const s = Math.floor((Date.now() - r.started) / 1000);
      $("rectime").textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
      if (Date.now() - r.started > MAX_RECORD_MS) stopRecording();
    }, 250);
  } catch (err) {
    stream?.getTracks().forEach((t) => t.stop());
    if (turn !== recTurn) return;
    endRecording()?.ctx.close();
    showRecorder(false);
    say(`Microphone unavailable: ${err.message || err}`, 5000);
  }
}

async function stopRecording() {
  const r = endRecording(), turn = recTurn;
  if (!r) return;
  recDone.disabled = true;
  recDone.textContent = "Writing…";
  const rate = r.ctx.sampleRate;
  try {
    await r.ctx.close();
    const wav = encodeWav(r.chunks, rate);
    const resp = await fetch("/api/stt", { method: "POST", body: wav, headers: { "Content-Type": "audio/wav" } });
    if (!resp.ok) throw new Error(await resp.text());
    const { text } = await resp.json();
    if (turn !== recTurn) return;
    showRecorder(false);
    if (text) { insertText(text, true); $("dictated").hidden = secretOn; } else say("Didn't catch anything.", 2500);
  } catch (err) {
    if (turn !== recTurn) return;
    showRecorder(false);
    say(`Transcription failed: ${err.message || err}`, 5000);
  }
}

function encodeWav(chunks, rate) {
  const n = chunks.reduce((a, c) => a + c.length, 0);
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); str(8, "WAVE");
  str(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, "data"); v.setUint32(40, n * 2, true);
  let o = 44;
  for (const c of chunks) for (let i = 0; i < c.length; i++, o += 2) {
    const s = Math.max(-1, Math.min(1, c[i]));
    v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buf], { type: "audio/wav" });
}

// ---------------------------------------------------------------------------
// Copy: the pane's text and history from tmux as plain text. Tap a paragraph to
// copy it, long-press to select part of it, or Copy all. A long press on the
// terminal opens this at the line that was pressed.
// In a Claude window it shows Claude's replies from the session's transcript
// instead (whole, unwrapped; a code block is one tap); Screen is the pane's text.
// ---------------------------------------------------------------------------
const copyView = $("copyview"), copyText = $("copytext"), unwrapEl = $("unwrap");
let captured = null, copyTarget = "", copySource = "screen";

function openCopy(target) {
  if (!send({ t: "capture" })) { say("Not connected.", 2500); return; }
  if (navigator.vibrate) navigator.vibrate(15);
  captured = null;
  copyTarget = target || "";
  copyText.textContent = "Loading…";
  $("copysrc").hidden = true;
  copyView.hidden = false;
}
$("srcreplies").onclick = () => { copySource = "replies"; renderCapture(); scrollCopy(null); };
$("srcscreen").onclick = () => { copySource = "screen"; renderCapture(); scrollCopy(null); };
$("copy").onclick = () => { closeMenu(); openCopy(""); };
$("copyclose").onclick = () => { copyView.hidden = true; };
unwrapEl.checked = store.get("unwrap", true);
unwrapEl.onchange = () => { store.set("unwrap", unwrapEl.checked); renderCapture(); };

async function copyToClipboard(text, what) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
  toast(`Copied ${what}`);
}
$("copyall").onclick = () => copyToClipboard(currentCopyText(), "everything");

copyText.addEventListener("click", (e) => {
  // A tap copies the paragraph; finishing a text selection doesn't.
  const sel = getSelection();
  if (sel && !sel.isCollapsed && copyText.contains(sel.anchorNode)) return;
  const blk = e.target.closest(".blk");
  if (!blk) return;
  copyText.querySelectorAll(".blk.hit").forEach((b) => b.classList.remove("hit"));
  blk.classList.add("hit");
  copyToClipboard(blk.textContent, blk.classList.contains("code") ? "code block" : "paragraph");
});

const toastEl = document.createElement("div");
toastEl.className = "toast";
toastEl.hidden = true;
document.body.appendChild(toastEl);
let toastTimer = null;
function toast(text) {
  clearTimeout(toastTimer);
  toastEl.textContent = text;
  toastEl.hidden = false;
  toastTimer = setTimeout(() => { toastEl.hidden = true; }, 1400);
}

function showCapture(m) {
  if (m.id) { captureDone?.(m); return; }
  if (copyView.hidden) return;
  if (m.error) { copyText.textContent = "Couldn't read the pane."; return; }
  captured = m;
  // A long-pressed line that isn't in a reply (tool output, the prompt box) is on the screen.
  copySource = m.replies?.length ? "replies" : "screen";
  renderCapture();
  let hit = findBlock(copyTarget);
  if (!hit && copyTarget.trim() && copySource === "replies") {
    copySource = "screen";
    renderCapture();
    hit = findBlock(copyTarget);
  }
  scrollCopy(hit);
}

function scrollCopy(hit) {
  if (hit) {
    hit.classList.add("hit");
    hit.scrollIntoView({ block: "center" });
  } else {
    copyText.scrollTop = copyText.scrollHeight;
  }
}

function currentCopyText() {
  if (!captured) return "";
  if (copySource === "replies") return captured.replies.join("\n\n");
  return unwrapEl.checked ? unwrap(captured.text, captured.width) : captured.text;
}

// One element per paragraph (lines between blank lines), so a tap can copy it.
function renderCapture() {
  if (!captured) return;
  copyText.replaceChildren();
  const replies = copySource === "replies";
  $("copysrc").hidden = !captured.replies?.length;
  $("srcreplies").setAttribute("aria-pressed", replies);
  $("srcscreen").setAttribute("aria-pressed", !replies);
  $("unwraplabel").hidden = replies;
  const add = (text, code) => {
    const div = document.createElement("div");
    div.className = code ? "blk code" : "blk";
    div.textContent = text;
    if (!code) { copyText.appendChild(div); return; }
    const run = el("button", { type: "button", class: "runin", onclick: () => runSheet(text) }, "Run in…");
    copyText.appendChild(el("div", { class: "codewrap" }, div, run));
  };
  if (!replies) {
    for (const b of currentCopyText().split(/\n(?:[ \t]*\n)+/)) add(b, false);
    return;
  }
  captured.replies.forEach((reply, i) => {
    if (i) copyText.appendChild(document.createElement("hr"));
    for (const b of markdownBlocks(reply)) add(b.text, b.code);
  });
}

// "Run in…" under a code block: pick a shell window; the command goes into its box and
// waits there for Send.
function runSheet(text) {
  // "$ " in front of a command is the prompt, not part of it.
  const command = text.replace(/^\s*\$ /gm, "").trim();
  const list = el("div", { class: "hostlist" });
  for (const h of [host, ...hosts.filter((x) => x !== host)]) {
    const o = overview[h] || {};
    if (!o.ok) continue;
    const group = el("div", { class: "hostgroup" });
    group.style.setProperty("--host", hostColour(h));
    for (const w of (o.windows || []).filter((x) => SHELLS.has(x.cmd))) {
      group.append(el("button", { type: "button", class: "winrow", onclick: () => runIn(h, w, command) },
        el("span", { class: "wintop" }, el("span", { class: "winname" }, `${shortName(h)} · ${winName(h, w)}`),
          el("span", { class: "winpath" }, tidyPath(w.path)))));
    }
    const dir = h === host && panePath ? tidyPath(panePath) : "~";
    group.append(el("button", { type: "button", class: "winrow addrow", onclick: async () => {
      closeActions();
      const r = await act({ op: "new", host: h, kind: "shell", path: dir });
      if (!r.ok || r.index == null) { failed("New window", r); return; }
      runIn(h, { index: r.index, cmd: "bash", path: dir, state: "" }, command);
    } }, `+ New window on ${shortName(h)} in ${dir}`));
    list.append(group);
  }
  sheet("Run in…", el("pre", { class: "runtext" }, command), list,
    el("p", { class: "tips" }, "It goes into that window's box. Nothing runs until you press Send."));
}
function runIn(h, w, command) {
  closeActions();
  copyView.hidden = true;
  startErrand(h, w.index);
  goTo(h, w.index, w);
  if (inputMode() !== "shell") { override = "shell"; applyInputMode(); }
  setBox(command);
}

// A reply's paragraphs, and its fenced code blocks without the fences.
function markdownBlocks(md) {
  const out = [];
  let para = [], fence = null, code = [];
  const flush = () => { if (para.length) out.push({ text: para.join("\n"), code: false }); para = []; };
  for (const line of md.split("\n")) {
    const m = line.match(/^(\s*)(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (m && m[2][0] === fence.mark[0] && m[2].length >= fence.mark.length && !m[3].trim()) {
        out.push({ text: code.join("\n"), code: true });
        fence = null;
      } else {
        // A block inside a list is indented as a whole.
        code.push(line.slice(0, fence.indent).trim() ? line : line.slice(fence.indent));
      }
    } else if (m) {
      flush();
      fence = { mark: m[2], indent: m[1].length };
      code = [];
    } else if (line.trim()) {
      para.push(line);
    } else {
      flush();
    }
  }
  if (fence) out.push({ text: code.join("\n"), code: true });
  flush();
  return out;
}

// The last paragraph that contains the long-pressed row, ignoring whitespace and the
// markdown and bullets that the terminal shows differently.
function findBlock(rowText) {
  const norm = (t) => t.replace(/[*`#●]/g, "").replace(/\s+/g, " ").trim();
  const want = norm(rowText).slice(0, 60);
  if (want.length < 3) return null;
  const blks = [...copyText.querySelectorAll(".blk")];
  for (let i = blks.length - 1; i >= 0; i--) {
    if (norm(blks[i].textContent).includes(want)) return blks[i];
  }
  return null;
}

// tmux already joins lines that the terminal wrapped (capture-pane -J). Programs
// like Claude Code wrap text themselves, writing real line breaks; this joins a
// line to the one before when the next word wouldn't have fitted at the end of
// it, and it continues at the same indentation.
const LIST_MARK = /^(\s*)((?:[-*•●○◦▪⎿>✻✶·]|\d+[.)])\s+)?/;
const STARTS_ITEM = /^\s*(?:[-*•●○◦▪⎿>✻✶·]|\d+[.)])\s/;
const BOX = /^\s*[│┃|╭╰┌└├─━═]/;
function unwrap(text, width) {
  const out = [];
  let prev = null;
  for (const line of text.split("\n")) {
    if (prev !== null && softWrapped(prev, line, width)) {
      out[out.length - 1] = out[out.length - 1].trimEnd() + " " + line.trim();
    } else {
      out.push(line);
    }
    prev = line;
  }
  return out.join("\n");
}
function softWrapped(prev, next, width) {
  const p = prev.trimEnd();
  if (!p || !next.trim() || BOX.test(prev) || BOX.test(next) || STARTS_ITEM.test(next)) return false;
  const m = p.match(LIST_MARK);
  const indent = next.length - next.trimStart().length;
  if (indent !== m[0].length && indent !== m[1].length) return false;
  const word = next.trim().split(/\s/)[0];
  return p.length + 1 + word.length > width - 4;
}

// ---------------------------------------------------------------------------
// Settings: terminal size mode, text size, shortcut buttons.
// ---------------------------------------------------------------------------
const settingsView = $("settingsview"), shortcutsEl = $("shortcuts"), shortcutsErr = $("shortcutserr");
$("settings").onclick = () => {
  closeMenu();
  shortcutsEl.value = savedShortcuts();
  shortcutsErr.hidden = true;
  settingsView.hidden = false;
};
$("settingsclose").onclick = () => { settingsView.hidden = true; };
$("shortcutsreset").onclick = () => { shortcutsEl.value = DEFAULT_SHORTCUTS; };
$("shortcutssave").onclick = () => {
  const parsed = parseShortcuts(shortcutsEl.value);
  if (parsed.errors.length) {
    shortcutsErr.textContent = parsed.errors.join("\n");
    shortcutsErr.hidden = false;
    return;
  }
  store.set("shortcuts", shortcutsEl.value);
  shortcuts = parsed.sections;
  renderKeys();
  settingsView.hidden = true;
};

function applyMode() {
  $("mode").textContent = mode;
  screenEl.classList.toggle("desktop", mode === "desktop");
}
$("mode").onclick = () => {
  mode = mode === "phone" ? "desktop" : "phone";
  store.set("mode", mode);
  applyMode();
  connect();
};

function setFont(size) {
  fontSize = Math.max(6, Math.min(24, size));
  store.set("font", fontSize);
  term.options.fontSize = fontSize;
  $("fontsize").textContent = `(${fontSize})`;
  refit();
}
$("smaller").onclick = () => setFont(fontSize - 1);

// Theme: the page and the terminal, and whatever the server's THEME_COMMAND switches on
// each machine.
function applyTheme(name) {
  themeName = THEMES[name] ? name : DEFAULT_THEME;
  store.set("theme", themeName);
  const t = theme(), root = document.documentElement;
  for (const [k, v] of Object.entries(t.css)) root.style.setProperty(`--${k}`, v);
  // The terminal's own colours, for the reading view.
  for (const k of ["red", "green", "yellow", "blue", "magenta", "cyan"]) root.style.setProperty(`--ansi-${k}`, t.xterm[k]);
  root.dataset.kind = t.kind;
  root.style.colorScheme = t.kind;
  document.querySelector('meta[name="theme-color"]').content = t.css.crust;
  term.options.theme = t.xterm;
  renderHosts();
  renderThemes();
  if (typeof usageThemeChanged === "function") usageThemeChanged();
}
function renderThemes() {
  $("themes").replaceChildren(...Object.entries(THEMES).map(([name, t]) => {
    const b = el("button", { type: "button", "aria-pressed": String(name === themeName) });
    const sw = el("span", { class: "sw", "aria-hidden": "true" });
    sw.style.background = t.css.crust;
    b.append(sw, t.label);
    b.onclick = () => pickTheme(name);
    return b;
  }));
}
function pickTheme(name) {
  if (name === themeName && !themeBusy) return;
  applyTheme(name);
  if (!settings.themes) return;
  if (!send({ t: "theme", id: ++themeSeq, name })) { say("Not connected: changed this page only.", 3000); return; }
  themeBusy = themeSeq;
  $("themenote").textContent = "Switching every machine…";
}
function onThemeDone(m) {
  if (m.id !== themeBusy) return;
  themeBusy = 0;
  const failed = (m.results || []).filter((r) => !r.ok);
  $("themenote").textContent = failed.length
    ? `Not switched on ${failed.map((r) => `${shortName(r.host)} (${r.error})`).join(", ")}.`
    : "Also switched on every machine.";
}
$("bigger").onclick = () => setFont(fontSize + 1);

// The machines. A redirect or a refusal means the login ran out: go and get a new one
// (the service worker answers "/" itself, so ask for a page it passes on).
async function loadHosts() {
  const r = await fetch("/api/hosts", { cache: "no-store", redirect: "manual" });
  if (r.type === "opaqueredirect" || r.status === 401 || r.status === 403) {
    if (new URLSearchParams(location.search).has("login")) say("Not logged in.");
    else location.replace("/?login=1");
    return false;
  }
  if (!r.ok) throw new Error(String(r.status));
  const d = await r.json();
  hosts = d.hosts;
  store.set("hosts", hosts);
  harnesses = d.harnesses || harnesses;
  store.set("harnesses", harnesses);
  settings = d.settings || {};
  store.set("settings", settings);
  applySettings();
  return true;
}

$("logout").onclick = async () => {
  try { if ((await fetch("/logout", { method: "POST" })).ok) location.replace("/?login=1"); } catch { say("Not connected.", 3000); }
};
async function start() {
  applySettings();
  applyTheme(themeName);
  applyMode();
  setFont(fontSize);
  renderKeys();
  updateDock();
  const known = hosts.length > 0;
  const loading = loadHosts();
  if (known) {
    // Connect to the machine from last time right away; the answer only corrects the list.
    loading.then((ok) => {
      if (!ok) return;
      if (location.search) history.replaceState(null, "", "/");
      if (!hosts.includes(host)) { host = hosts[0]; connect(); }
      renderHosts();
    }).catch(() => {});
  } else {
    try {
      if (!await loading) return;
    } catch {
      say("Couldn't load the host list. Pull to refresh.");
      return;
    }
  }
  // A notification tap opens /?host=…&win=…: go straight to that window.
  const params = new URLSearchParams(location.search);
  if (hosts.includes(params.get("host"))) {
    host = params.get("host"); store.set("host", host);
    const win = parseInt(params.get("win"), 10);
    if (Number.isInteger(win)) pendingWindow = win;
  }
  if (location.search && !(known && params.has("login"))) history.replaceState(null, "", "/");
  if (!hosts.includes(host)) host = hosts[0];
  renderHosts();
  connect();
  // Ages in the menu ("waiting 3m") keep counting between updates.
  setInterval(() => { if (!menuEl.hidden) renderHosts(); }, 15000);
}
// After usage.js, which handles part of what the connection brings.
document.addEventListener("DOMContentLoaded", start);

// The service worker (sw.js) serves the page from the phone. A new version takes over
// when you leave the app, not under your hands.
if ("serviceWorker" in navigator) {
  const hadOne = !!navigator.serviceWorker.controller;
  let updated = false, checkedAt = Date.now();
  navigator.serviceWorker.register("/sw.js").catch(() => {});
  navigator.serviceWorker.addEventListener("controllerchange", () => { updated = hadOne; });
  document.addEventListener("visibilitychange", async () => {
    if (document.visibilityState === "hidden") {
      if (updated && recEl.hidden && !askStarted() && !secretOn && !attachEl.classList.contains("busy")) location.reload();
    } else if (Date.now() - checkedAt > 10 * 60 * 1000) {
      checkedAt = Date.now();
      try { await (await navigator.serviceWorker.getRegistration())?.update(); } catch { /* offline, or logged out */ }
    }
  });
}
