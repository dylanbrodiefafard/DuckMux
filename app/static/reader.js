// Claude windows: the reading view (the conversation as formatted text instead of the
// terminal), cards for Claude's prompts from any window, /command and @file completion,
// and the messages you sent.
//
// Uses app.js globals: $, el, send, sendRaw, act, toast, say, store, overview, host, hosts, sheet,
// closeActions, copyToClipboard, runSheet, insertText, setBox, term, shortName, live, probe.

// ---------------------------------------------------------------------------
// Markdown. marked only splits it into tokens; the elements are built here, so text from
// a transcript is never treated as HTML.
// ---------------------------------------------------------------------------
const ENTITIES = { lt: "<", gt: ">", amp: "&", quot: '"', "#39": "'", nbsp: "\u00a0" };
const plain = (t) => t.replace(/&(lt|gt|amp|quot|#39|nbsp);/g, (_, n) => ENTITIES[n]);
const RUNNABLE = /^(bash|sh|shell|zsh|console|shell-session)$/;

function inline(tokens) {
  return (tokens || []).flatMap((t) => {
    switch (t.type) {
      case "strong": case "em": case "del": return [el(t.type, {}, ...inline(t.tokens))];
      case "codespan": return [el("code", {}, t.text)];
      case "br": return [el("br")];
      case "link": case "image": {
        const kids = t.type === "link" ? inline(t.tokens) : [t.text || t.href];
        return /^https?:\/\//i.test(t.href)
          ? [el("a", { href: t.href, target: "_blank", rel: "noopener noreferrer" }, ...kids)] : kids;
      }
      case "checkbox": return [];
      case "html": return [t.text];
      default: return t.tokens ? inline(t.tokens) : [plain(t.text ?? t.raw ?? "")];
    }
  });
}

function blocks(tokens) {
  return (tokens || []).flatMap((t) => {
    switch (t.type) {
      case "space": case "def": case "checkbox": return [];
      case "heading": return [el(`h${Math.min(6, t.depth + 1)}`, {}, ...inline(t.tokens))];
      case "paragraph": return [el("p", {}, ...inline(t.tokens))];
      case "text": return inline(t.tokens || [t]);
      case "hr": return [el("hr")];
      case "blockquote": return [el("blockquote", {}, ...blocks(t.tokens))];
      case "code": return [codeBlock(t.text, (t.lang || "").split(/\s/)[0])];
      case "list": {
        const list = el(t.ordered ? "ol" : "ul", t.ordered && t.start > 1 ? { start: t.start } : {});
        for (const item of t.items) {
          const li = el("li", {}, ...(item.task ? [el("span", { class: "task" }, item.checked ? "☑ " : "☐ ")] : []), ...blocks(item.tokens));
          if (item.task) li.className = "tasked";
          list.append(li);
        }
        return [list];
      }
      case "table": {
        const row = (cells, tag) => el("tr", {}, ...cells.map((c, i) => {
          const cell = el(tag, {}, ...inline(c.tokens));
          if (t.align[i]) cell.style.textAlign = t.align[i];
          return cell;
        }));
        return [el("div", { class: "tablewrap" },
          el("table", {}, el("thead", {}, row(t.header, "th")), el("tbody", {}, ...t.rows.map((r) => row(r, "td")))))];
      }
      default: return [el("p", {}, t.raw || "")];
    }
  });
}

function markdown(text) {
  try { return blocks(marked.lexer(text, { gfm: true, breaks: true })); }
  catch { return [el("p", { class: "raw" }, text)]; }
}

function codeBlock(text, lang) {
  const bar = el("div", { class: "codebar" }, el("span", { class: "lang" }, lang || ""));
  if (!lang || RUNNABLE.test(lang)) bar.append(el("button", { type: "button", onclick: () => runSheet(text) }, "Run in…"));
  bar.append(el("button", { type: "button", onclick: () => copyToClipboard(text, "code block") }, "Copy"));
  return el("div", { class: "code" }, bar, el("pre", {}, ...highlight(text, lang)));
}

// ---------------------------------------------------------------------------
// The reading view
// ---------------------------------------------------------------------------
const readerEl = $("reader"), readLog = $("readlog"), readAsk = $("readask"), readStatus = $("readstatus");
const readBtn = $("readbtn"), readLatest = $("readlatest");
const READ_BACK = 3e6;
let readerWanted = store.get("reader", touch);  // per device; on for phones
let readerPeek = false;   // at the terminal for something the reading view can't show
let paneSession = "";     // Claude's session in the pane on screen
let view = null;          // what's shown: {s, node, o, back, more, group, echoes}
const viewCache = new Map();
let readAt = 0, readBusy = 0;

function readerOn() { return !readerEl.hidden; }
function inAgent() { return !!paneHarness; }  // a coding agent with a plugin
function paneUI() { return HARNESS_UI[paneHarness] || {}; }

// Called whenever the pane, its session or the choice changes.
function updateReader() {
  const can = inAgent() && !!paneSession;
  const on = can && readerWanted && !readerPeek;
  readBtn.hidden = !can;
  anotherBtn.hidden = !inAgent();
  readBtn.setAttribute("aria-pressed", String(on));
  readBtn.title = on ? "Show the terminal" : "Show as text";
  readerEl.hidden = !on;
  if (document.body.classList.contains("glass") !== on) { document.body.classList.toggle("glass", on); setFold(false); }
  renderTop();
  updateDock();
  grow();
  if (!on) { readerLeft ||= !can; renderBelow(); renderAsk(); return; }
  const key = `${host} ${paneSession}`;
  if (!view || view.key !== key) {
    view = viewCache.get(key) || { key, h: paneHarness, s: paneSession, node: el("div"), o: -1, back: READ_BACK, more: false, group: null, echoes: [] };
    viewCache.delete(key);
    viewCache.set(key, view);
    if (viewCache.size > 6) viewCache.delete(viewCache.keys().next().value);
    readLog.replaceChildren(view.node);
    readBusy = 0;
    arrive();
    toEnd();
    readNow();
  } else if (readerLeft && readStuck) { arrive(); toEnd(); readNow(); }  // back from another window
  readerLeft = false;
  renderBelow();
  renderAsk();
  renderStatus();
  renderChips();
}
readBtn.addEventListener("pointerdown", (e) => e.preventDefault());
readBtn.onclick = () => {
  if (readerOn()) readerWanted = false;
  else { readerWanted = true; readerPeek = false; }
  store.set("reader", readerWanted);
  updateReader();
  if (readerOn()) toEnd();
};
// Menus, pickers and the transcript viewer only exist in the terminal: show it until the
// button brings the reading view back, or you go to another window.
function peekTerminal(why) {
  if (!readerOn()) return;
  readerPeek = true;
  updateReader();
  toast(why);
}

// "New since you left". Seen is how far into the transcript you were the last time you were
// at the end of it; kept per session on this device. Coming back puts a line in front of
// what was added since and opens there.
const SEEN_MAX = 40;
let readerAway = false;  // the page is hidden
let readerLeft = false;  // another window was on screen
function arrive() {
  view.line?.remove();
  view.line = null;
  view.mark = view.seen ?? store.get("seen", {})[view.s]?.o ?? null;
  view.arriving = true;
}
function noteSeen() {
  if (readerOn() && view && !view.arriving && !readerAway && view.o >= 0 && atEnd()) view.seen = view.o;
}
function saveSeen() {
  const all = store.get("seen", {});
  for (const v of viewCache.values()) if (v.seen != null) all[v.s] = { o: v.seen, at: v === view ? Date.now() : all[v.s]?.at ?? Date.now() };
  store.set("seen", Object.fromEntries(Object.entries(all).sort((a, b) => b[1].at - a[1].at).slice(0, SEEN_MAX)));
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") { noteSeen(); readerAway = true; saveSeen(); return; }
  // Left in the middle of reading: stay there.
  const back = readerAway;
  readerAway = false;
  if (back && readerOn() && view && atEnd()) { arrive(); readNow(); }
});
// A message you typed on another device means you'd seen what came before it there. One sent
// from here doesn't: you may have left before the answer.
function moveMark(items) {
  if (view.mark == null) return;
  const own = new Set(store.get("sent", []).map((s) => s.text.trim()));
  for (const i of items) if ((i.k === "u" || i.k === "cmd") && i.p >= view.mark && !own.has(i.t)) view.mark = i.p;
}
function markNew(i) {
  if (view.line || view.mark == null || !(i.p >= view.mark) || ["u", "cmd", "err", "end"].includes(i.k)) return;
  view.group = null;
  view.line = el("div", { class: "newline" }, "New since you left");
  addNode(view.line);
}

function atEnd() { return readerEl.scrollHeight - readerEl.scrollTop - readerEl.clientHeight < 80; }
function toEnd() { byHand = false; readerEl.scrollTop = readerEl.scrollHeight; setBelow(false); setFold(false); }
// The "New reply" button belongs to the conversation it's about: other windows don't show it.
function setBelow(on) { if (view) view.below = on; renderBelow(); }
function renderBelow() { readLatest.hidden = !(readerOn() && view?.below); }

// Reading gets the whole screen: scrolling on puts the top bar and the row of buttons away,
// scrolling back or reaching the end brings them back. Only your own scrolling does that.
let byHand = false, foldFrom = 0;
function setFold(on) { document.body.classList.toggle("fold", on); }
for (const name of ["touchmove", "wheel"]) readerEl.addEventListener(name, () => { if (!byHand) { byHand = true; foldFrom = readerEl.scrollTop; } }, { passive: true });
readerEl.addEventListener("scroll", () => {
  const top = readerEl.scrollTop, moved = top - foldFrom;
  if (readerEl.scrollHeight - top - readerEl.clientHeight < 60) { foldFrom = top; setFold(false); return; }
  if (!byHand || Math.abs(moved) < 8) return;
  foldFrom = top;
  setFold(moved > 0 && suggestEl.hidden);
}, { passive: true });
// The dock floats over the text, so the text ends above it. Counted with its row of buttons
// even while that's away: the text mustn't move when it goes.
function dockRoom() { readerEl.style.setProperty("--dock", `${Math.max(48, composeEl.offsetHeight) + 76}px`); if (readStuck) toEnd(); }
readerEl.addEventListener("scroll", () => { if (atEnd()) { setBelow(false); noteSeen(); } }, { passive: true });
readLatest.onclick = toEnd;
// The keyboard opening makes the view shorter: stay at the end if you were there.
let readHeight = 0, readStuck = true;
readerEl.addEventListener("scroll", () => { if (readerEl.clientHeight === readHeight) readStuck = atEnd(); }, { passive: true });
new ResizeObserver(() => { readHeight = readerEl.clientHeight; if (readStuck) toEnd(); }).observe(readerEl);
new ResizeObserver(() => requestAnimationFrame(dockRoom)).observe(composeEl);

// Swipe sideways to change window, like on the terminal, except where something scrolls sideways.
let swipe = null;
readerEl.addEventListener("touchstart", (e) => {
  const wide = e.target.closest("pre, .tablewrap");
  const t = e.touches[0];
  swipe = e.touches.length === 1 && !(wide && wide.scrollWidth > wide.clientWidth) ? { x: t.clientX, y: t.clientY } : null;
}, { passive: true });
readerEl.addEventListener("touchend", (e) => {
  if (!swipe) return;
  const t = e.changedTouches[0], dx = t.clientX - swipe.x, dy = t.clientY - swipe.y;
  swipe = null;
  if (Math.abs(dx) > 70 && Math.abs(dx) > 2.5 * Math.abs(dy) && getSelection().isCollapsed) turnPage(dx < 0);
}, { passive: true });

// Text size: pinch, or Settings. Its own setting, so the terminal (and with it the tmux
// window) keeps its size. The browser's zoom is off (touch-action on body): the page is laid
// out to fit what's visible, so zooming only broke it.
const READ_MIN = 10, READ_MAX = 32;
let readSize = 0;
function setRead(px) {
  px = Math.max(READ_MIN, Math.min(READ_MAX, Math.round(px * 2) / 2));
  if (px === readSize) return;
  const stuck = readStuck;
  readSize = px;
  readerEl.style.setProperty("--read", `${px}px`);
  $("readsize").textContent = `(${px})`;
  if (stuck) toEnd();
}
function saveRead() { store.set("readsize", readSize); }
// Until it's set, it follows the terminal's: 16 px next to the phone's default of 11.
setRead(store.get("readsize", null) ?? 16 + (fontSize - (touch ? 11 : 14)) * 1.2);
$("readsmaller").onclick = () => { setRead(readSize - 1); saveRead(); };
$("readbigger").onclick = () => { setRead(readSize + 1); saveRead(); };

// The text between the fingers stays there while everything around it reflows. At the end
// of the conversation the end stays instead, so new replies keep coming into view.
let pinch = null;
const spread = ([a, b]) => Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY));
const middle = ([a, b]) => ({ x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 });
function textAt({ x, y }) {
  const p = document.caretPositionFromPoint?.(x, y);
  const r = p ? null : document.caretRangeFromPoint?.(x, y);
  const node = p ? p.offsetNode : r?.startContainer, at = p ? p.offset : r?.startOffset;
  if (node?.nodeType !== 3 || !node.length || !readLog.contains(node)) return document.elementFromPoint(x, y)?.closest("#readlog > div > *") || null;
  const range = document.createRange();
  range.setStart(node, Math.min(at, node.length - 1));
  range.setEnd(node, range.startOffset + 1);
  return range;
}
readerEl.addEventListener("touchstart", (e) => {
  pinch = null;
  if (e.touches.length !== 2) return;
  const mid = middle(e.touches), text = atEnd() ? null : textAt(mid);
  pinch = { from: spread(e.touches), size: readSize, text, off: text ? mid.y - text.getBoundingClientRect().top : 0 };
}, { passive: true });
readerEl.addEventListener("touchmove", (e) => {
  if (!pinch || e.touches.length !== 2) return;
  if (e.cancelable) e.preventDefault();
  pinch.now = { size: pinch.size * spread(e.touches) / pinch.from, y: middle(e.touches).y };
  pinch.raf ||= requestAnimationFrame(pinchStep);
}, { passive: false });
function pinchStep() {
  if (!pinch) return;
  pinch.raf = 0;
  readerEl.classList.add("pinching");  // only what's on screen is laid out until you let go
  setRead(pinch.now.size);
  holdPinch();
}
function holdPinch() {
  const { text, off, now } = pinch;
  byHand = false;
  if (!text) toEnd();
  // The conversation may have been drawn again meanwhile.
  else if ((text.startContainer || text).isConnected) readerEl.scrollTop += text.getBoundingClientRect().top + off - now.y;
}
function endPinch() {
  if (!pinch) return;
  if (pinch.raf) { cancelAnimationFrame(pinch.raf); pinchStep(); }
  if (pinch.now) {
    readerEl.classList.remove("pinching");
    holdPinch();
    saveRead();
  }
  pinch = null;
}
readerEl.addEventListener("touchend", endPinch, { passive: true });
readerEl.addEventListener("touchcancel", endPinch, { passive: true });

function readNow() { readAt = 0; readTick(); }
function readTick() {
  if (!readerOn() || !live || probe || document.visibilityState !== "visible") return;
  const now = Date.now();
  if (now < readAt || now - readBusy < 8000) return;
  readBusy = now;
  // Loading it from scratch: everything since you left, however much that is.
  sendRaw({ t: "read", h: view.h, s: view.s, o: view.o, b: view.back, ...(view.o < 0 && view.mark != null ? { m: view.mark } : {}) });
}
setInterval(readTick, 300);
setInterval(() => { if (readerOn() && document.visibilityState === "visible") renderStatus(); }, 1000);

function onRead(m) {
  readBusy = 0;
  readAt = Date.now() + (claudeState === "working" || (view && view.echoes.length) ? 1200 : 3000);
  if (!view || m.s !== view.s || readerAway) return;  // hidden: asked again on return, as new
  if (!m.items) {
    if (m.same && view.arriving) { view.arriving = false; view.mark = null; noteSeen(); }
    return;
  }
  const stay = atEnd(), fromEnd = readerEl.scrollHeight - readerEl.scrollTop;
  const earlier = view.earlier;
  if (m.first) { view.node.replaceChildren(); view.group = view.line = view.share = view.day = view.lastq = null; view.asks = false; view.more = m.more; view.back = m.back || view.back; view.steps = new Map(); view.turn = null; }
  view.o = m.o;
  if (m.now) view.skew = Date.now() / 1000 - m.now;
  const arriving = view.arriving;
  if (arriving) moveMark(m.items);
  for (const item of m.items) {
    if (noteAsk(item, m.first)) continue;
    if (arriving || m.first) markNew(item);
    addItem(item, !m.first && !arriving);
  }
  if (m.first && !m.items.some((i) => i.k === "ask")) view.ask = null;
  if (arriving) { view.arriving = false; if (!view.line) view.mark = null; }
  if (m.first) {
    if (m.more) {
      view.node.prepend(el("button", { type: "button", class: "earlier", onclick: (e) => {
        e.target.textContent = "Loading…";
        view.back *= 4; view.o = -1; view.earlier = true;
        readNow();
      } }, "Show earlier"));
    }
    for (const e of view.echoes) view.node.append(e.node);
  }
  view.node.classList.toggle("empty", !view.node.childElementCount);
  if (m.first && earlier) { view.earlier = false; byHand = false; readerEl.scrollTop = readerEl.scrollHeight - fromEnd; }
  else if (arriving && view.line && readAsk.hidden) {
    // With a little of what came before it.
    byHand = false;
    readerEl.scrollTop = view.line.offsetTop - 84;
    setBelow(!atEnd());
  } else if (m.first || stay) toEnd();
  else if (m.items.some((i) => i.k === "a" || i.k === "qa")) setBelow(true);
  renderAsk();
  renderStatus();
  renderChips();
  noteSeen();
}

function addNode(node) {
  // Messages on their way stay last.
  const echo = view.echoes.find((e) => e.node.parentNode === view.node);
  view.node.insertBefore(node, echo ? echo.node : null);
}
// When things were said: under your messages, by Share under a finished reply, and behind
// the steps in between. A line with the date where the day changes.
const whenFull = (ts) => new Date(ts * 1000).toLocaleString([], { dateStyle: "full", timeStyle: "short" });
function when(ts, cls = "") {
  const text = new Date(ts * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return el("span", { class: `when ${cls}`.trim(), title: whenFull(ts) }, text);
}
function markDay(i) {
  if (!i.ts || i.k === "err" || (i.k === "tool" && view.group)) return;
  const date = new Date(i.ts * 1000), day = date.toDateString(), first = !view.day;
  if (day === view.day) return;
  view.day = day;
  if (first && day === new Date().toDateString()) return;
  view.group = null;
  addNode(el("div", { class: "day" }, date.toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" })));
}
// The question a reply ends with stands out, unless Claude went on by itself.
function closing(node) {
  const last = node.lastElementChild;
  view.asks = last?.tagName === "P" && /\?["”')*]*$/.test(last.textContent.trim());
  if (view.asks) (view.lastq = last).classList.add("lastq");
}
function addItem(i, fresh) {
  const add = addNode;
  noteTurn(i);
  if (i.k === "end") return;
  if (i.k !== "err") {
    if (["a", "tool"].includes(i.k)) view.lastq?.classList.remove("lastq");
    view.lastq = null;
    view.asks = false;
  }
  markDay(i);
  if (i.k === "tool") {
    // Steps between two pieces of text fold into one quiet line.
    if (!view.group) {
      const g = { steps: [], failed: 0, node: el("button", { type: "button", class: "steps" }) };
      g.node.onclick = () => stepsSheet(g);
      view.group = g;
      add(g.node);
    }
    view.group.steps.push(i);
    (view.steps ??= new Map()).set(i.id, view.group);
    renderGroup(view.group);
    return;
  }
  if (i.k === "err") {
    const g = view.steps?.get(i.id), step = g?.steps.find((x) => x.id === i.id);
    if (step) { step.err = true; renderGroup(g); if (fresh) duckOops(); }
    return;
  }
  view.group = null;
  if (i.k === "u" || i.k === "cmd") dropEcho(i.t);
  if (i.k === "u" || i.k === "cmd") endTurn();
  if (i.k === "a") { const node = el("div", { class: "md" }, ...markdown(i.t)); add(node); addShare(i.t, i.ts); closing(node); }
  else if (i.k === "u") add(el("div", { class: "you" }, i.t));
  else if (i.k === "cmd") add(el("div", { class: "you cmd" }, i.t));
  else if (i.k === "out") add(el("pre", { class: "out" }, i.t));
  else if (i.k === "note") add(el("div", { class: "note" }, i.t));
  else if (i.k === "qa") add(el("div", { class: "qa" }, el("div", { class: "q" }, i.q), el("div", { class: "you" }, i.a)));
  if (i.ts && ["u", "cmd", "qa"].includes(i.k)) add(when(i.ts, "mine"));
}

// Share sits under the reply that ends a turn, and under long ones before it; not under
// every line Claude writes between steps, and not while it's still working.
const LONG_REPLY = 600;
const SHARE_ICON = "M12 15V4M8 8l4-4 4 4M5 13v6h14v-6", CHECK_ICON = "M5 12.5l4.5 4.5L19 7.5", BACK_ICON = "M15 5l-7 7 7 7";
function icon(path) {
  const ns = "http://www.w3.org/2000/svg", svg = document.createElementNS(ns, "svg"), p = document.createElementNS(ns, "path");
  svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("aria-hidden", "true"); p.setAttribute("d", path);
  svg.append(p);
  return svg;
}
function endTurn() { view.share?.classList.remove("open"); view.share = null; }
function addShare(text, ts) {
  if (view.share && !view.share._long) view.share.remove();
  view.share?.classList.remove("open");
  view.share = el("div", { class: "replybar open" }, ...(ts ? [when(ts)] : []), el("button", { type: "button", "aria-label": "Share this reply", title: "Share", onclick: () => shareReply(text) }, icon(SHARE_ICON)));
  view.share._long = text.length > LONG_REPLY;
  addNode(view.share);
}
// Messages and mail show markdown's signs as they are, so what's shared is plain text.
function plainInline(tokens) {
  return (tokens || []).map((t) => {
    if (t.type === "br") return "\n";
    if (t.type === "link") { const s = plainInline(t.tokens); return !t.href || s === t.href || !/^https?:/.test(t.href) ? s : `${s} (${t.href})`; }
    if (t.type === "codespan" || t.type === "html") return t.text;
    return t.tokens ? plainInline(t.tokens) : plain(t.text ?? t.raw ?? "");
  }).join("");
}
function plainBlocks(tokens, gap = "\n\n") {
  return (tokens || []).map((t) => {
    if (t.type === "space" || t.type === "def") return "";
    if (t.type === "code") return t.text;
    if (t.type === "hr") return "———";
    if (t.type === "blockquote") return plainBlocks(t.tokens).replace(/^/gm, "> ");
    if (t.type === "table") return [t.header, ...t.rows].map((r) => r.map((c) => plainInline(c.tokens)).join(" | ")).join("\n");
    if (t.type === "list") {
      return t.items.map((item, n) => {
        const mark = item.task ? (item.checked ? "☑ " : "☐ ") : t.ordered ? `${(t.start || 1) + n}. ` : "• ";
        const inner = item.tokens.filter((x) => x.type !== "checkbox");
        return mark + plainBlocks(inner, "\n").replace(/\n(?=.)/g, "\n   ");
      }).join("\n");
    }
    return t.tokens ? plainInline(t.tokens) : t.type === "html" ? t.raw.trimEnd() : plain(t.text ?? t.raw ?? "");
  }).filter(Boolean).join(gap);
}
function plainText(md) {
  try { return plainBlocks(marked.lexer(md, { gfm: true, breaks: true })); } catch { return md; }
}
async function shareReply(md) {
  const text = plainText(md);
  if (navigator.share) {
    try { await navigator.share({ text }); return; } catch (e) { if (e.name === "AbortError") return; }
  }
  copyToClipboard(text, "the reply");
}

function renderGroup(g) {
  const last = g.steps[g.steps.length - 1];
  g.node.classList.toggle("failed", last.err === true);
  g.node.replaceChildren(`${g.steps.length} step${g.steps.length > 1 ? "s" : ""}`, ...(last.ts ? [when(last.ts)] : []));
}

// What Claude did in one stretch; a step's output and changes are one more tap away.
const STEP_VERB = { Bash: "", Read: "Read ", Edit: "Edit ", Write: "Write ", Grep: "Search ", Glob: "Find ", WebSearch: "Search the web: ", WebFetch: "Fetch ", Agent: "Agent: " };
function stepName(s) {
  if (!s.s) return s.n;
  return s.n in STEP_VERB ? STEP_VERB[s.n] + s.s : `${s.n.replace(/^mcp__/, "").replace(/__/g, " · ")}: ${s.s}`;
}
function stepsSheet(g) {
  const list = el("div", { class: "hostlist steplist" });
  for (const s of g.steps) {
    const took = s.end && s.ts ? Math.round(s.end - s.ts) : 0;
    list.append(el("button", { type: "button", class: "steprow" + (s.err ? " failed" : ""), onclick: () => stepSheet(g, s) },
      el("i", { class: `bar ${s.err ? "bad" : duckJob(s.n)}` }), el("span", {}, stepName(s)), ...(s.err ? [el("span", { class: "state" }, "failed")] : []), ...(took ? [el("span", { class: "took" }, spell(took))] : [])));
  }
  sheet(`${g.steps.length} step${g.steps.length > 1 ? "s" : ""}`, list);
}
let stepSeq = 0, stepBody = null, stepLang = "";
function stepSheet(g, s) {
  stepLang = s.n === "Bash" ? "bash" : "yaml";
  stepBody = el("div", { class: "hostlist stepbody" }, el("div", { class: "skel" }), el("div", { class: "skel short" }));
  sheet(stepName(s), stepBody, el("div", { class: "sheetactions" },
    el("button", { type: "button", onclick: () => stepsSheet(g) }, "‹ All steps"),
    el("button", { type: "button", onclick: closeActions }, "Close")));
  if (!send({ t: "step", id: ++stepSeq, h: view.h, s: view.s, tool: s.id })) stepBody.replaceChildren("Not connected.");
}
function onStep(m) {
  if (m.id !== stepSeq || !stepBody) return;
  const part = (label, node) => [el("h4", { class: "sheetsub" }, label), node];
  const kids = [];
  if (m.in) kids.push(...part("Input", el("pre", { class: "out" }, ...highlight(m.in, stepLang))));
  if (m.diff?.length) {
    kids.push(...part("Changes", el("pre", { class: "out diff" }, ...m.diff.map((l) =>
      el("span", { class: l[0] === "+" ? "add" : l[0] === "-" ? "del" : l[0] === "@" ? "file" : "" }, (l === "@" ? "⋯" : l.replace(/^@ /, "")) + "\n")))));
  }
  if (m.out) kids.push(...part("Output", el("pre", { class: "out" }, m.out)));
  stepBody.replaceChildren(...(kids.length ? kids : [m.error ? "Couldn't load this step." : "Nothing recorded for this step yet."]));
}

// What the terminal says at the bottom: the agent's progress line and the permission mode.
function tuiStatus() {
  const buf = term.buffer.active;
  const lines = Array.from({ length: term.rows }, (_, i) => buf.getLine(buf.baseY + term.rows - 1 - i)?.translateToString(true) || "");
  return paneUI().status?.(lines) || { doing: "", mode: "" };
}
const stopBtn = $("stop"), modeBtn = $("readmode");
function renderStatus() {
  const { doing, mode } = tuiStatus();
  const busy = claudeState === "working", asks = claudeState === "approve" || claudeState === "question";
  document.body.dataset.claude = busy ? "working" : asks ? "asking" : "";
  readerEl.classList.toggle("busy", busy);
  const g = view && view.group;
  const w = ((overview[host] || {}).windows || []).find((x) => x.index === currentWindow(host));
  duckDo({ key: view?.key, busy, asks, done: claudeState === "done", doing, steps: stepsNow(g?.steps), age: w?.state === "done" ? w.age : 0,
    listening: composeEl.matches(".hastext, .recording *") });
  const compacting = busy && /^compact/i.test(doing);
  const stay = atEnd();
  renderTrail({ busy, asks, compacting });
  const sig = JSON.stringify([busy, mode]);
  if (readStatus._sig === sig) return;
  readStatus._sig = sig;
  stopBtn.hidden = !busy || !paneUI().stop;
  modeBtn.hidden = !mode;
  modeBtn.textContent = mode.split(" ")[0];  // the rest is a tap away
  modeBtn.className = `mode ${mode.split(" ")[0]}`;
  modeBtn.setAttribute("aria-label", `Permissions: ${mode}`);
  if (stay && readStuck) toEnd();
}
stopBtn.onclick = () => { if (claudeState === "working" && sendToMain({ t: "in", d: paneUI().stop })) { duckStopped(); toast("Stopping"); } };
modeBtn.onclick = () => {
  const now = el("p", { class: "sheettext" }), show = () => { now.textContent = `Now: ${tuiStatus().mode || "asks before it acts"}`; };
  show();
  sheet("Permissions", now, el("div", { class: "sheetactions" },
    el("button", { type: "button", onclick: () => { sendToMain({ t: "in", d: paneUI().nextMode.keys }); for (const ms of [250, 700, 1500]) setTimeout(show, ms); } }, paneUI().nextMode?.label || ""),
    el("button", { type: "button", onclick: closeActions }, "Close")));
};

// The row above the box: answers to the question a reply ends with, and the shortcuts that
// put text in the box. Nothing here sends anything.
function renderChips() {
  const asks = claudeState === "approve" || claudeState === "question", busy = claudeState === "working";
  const chips = asks ? [{ label: "Asking you", cls: "asks", go: () => { readerEl.scrollTo({ top: readAsk.offsetTop - 70, behavior: "smooth" }); } }]
    : [...(!busy && view?.asks ? [{ label: "Yes", cls: "yes", text: "Yes" }, { label: "No", cls: "no", text: "No, " }] : []),
      ...rowKeys().filter((k) => k.kind === "insert").map((k) => ({ label: k.label, text: k.data, raw: true }))];
  const sig = JSON.stringify(chips);
  if (chipsEl._sig === sig) return;
  chipsEl._sig = sig;
  chipsEl.replaceChildren(...chips.map((c) => el("button", { type: "button", class: c.cls || "", onclick: c.go || (() => {
    if (c.raw || textEl.value.trim()) insertText(c.text, !c.raw); else setBox(c.text);
    if (c.text !== "Yes") textEl.focus();
  }) }, c.label)));
  chipsEl.scrollLeft = 0;
}
chipsEl.addEventListener("pointerdown", (e) => { if (e.target.closest("button")) e.preventDefault(); });

// The reading view shows Claude's main agent, so what you do here goes to that one, even if
// the terminal has a subagent open. The server sees to it and says how it went.
let saidSeq = 0;
const unsaid = new Map();  // id -> what was sent
function sendToMain(obj) {
  obj.main = ++saidSeq;
  if (!send(obj)) return false;
  unsaid.set(obj.main, obj);
  if (unsaid.size > 20) unsaid.delete(unsaid.keys().next().value);
  return true;
}
function onSaid(m) {
  const obj = unsaid.get(m.id);
  unsaid.delete(m.id);
  if (!obj) return;
  if (m.ok) { if (m.left) toast(`Sent to the main agent (${m.left} was open)`); return; }
  say(`Not sent: ${m.error || "unknown error"}`, 6000);
  if (obj.t !== "paste") return;
  if (view) for (const e of view.echoes.filter((x) => x.text === obj.d.trim())) { e.node.remove(); view.echoes.splice(view.echoes.indexOf(e), 1); }
  if (inputMode() === "ai" && !textEl.value.trim()) setBox(obj.d);  // it's in Sent as well
}

// A message shows right away, faint until the transcript has it.
function echoSent(text) {
  if (!readerOn() || !text.trim()) return;
  const node = el("div", { class: "you sending" }, text.trim());
  view.echoes.push({ text: text.trim(), node, at: Date.now() });
  view.line?.remove();
  view.line = view.mark = null;
  view.node.append(node);
  view.node.classList.remove("empty");
  view.asks = false;
  if (claudeState !== "working") { view.turn = null; renderStatus(); }  // the last one's summary has had its time
  renderChips();
  toEnd();
  readAt = Date.now() + 400;
}
function dropEcho(text) {
  const flat = (t) => t.replace(/\s+/g, " ").trim();
  const n = view.echoes.findIndex((e) => flat(e.text) === flat(text));
  // Messages arrive in order: one that shows up settles those before it.
  if (n >= 0) for (const e of view.echoes.splice(0, n + 1)) e.node.remove();
  else for (const e of view.echoes.filter((x) => Date.now() - x.at > 120000)) { e.node.remove(); view.echoes.splice(view.echoes.indexOf(e), 1); }
}

// ---------------------------------------------------------------------------
// Claude's prompts. A card at the top for another window; inside the reading view for this
// one. The server checks that the prompt is still the same before it presses the key.
// ---------------------------------------------------------------------------
const cardEl = $("card");
const settled = new Set();  // answered or put away
const answered = new Map();  // pane -> since when it had been asking, for prompts answered here
const dialogKey = (h, w) => `${h} ${w.pane} ${w.since} ${w.dialog.sig}`;

// In auto mode Claude Code refuses a prompt nobody answers, after a while.
function tickLeft() {
  for (const n of document.querySelectorAll(".askleft")) {
    const s = Math.max(0, Math.round((n.dataset.until - Date.now()) / 1000));
    n.textContent = s ? `It says no by itself in ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : "It says no by itself now";
  }
}
setInterval(tickLeft, 1000);

// Several questions, or one with several answers, take more than one key.
function byKey(d) { return !d.many && !(d.ask && d.options.some((o) => /^\[[ x✔✓]\]/.test(o.label))); }

function dialogView(h, w, where) {
  const d = w.dialog, key = dialogKey(h, w), shownAt = Date.now();
  const answer = async (o) => {
    // It may have appeared under a finger that was aiming at something else.
    if (Date.now() - shownAt < 600) return;
    settled.add(key);
    renderPrompts();
    const r = await act({ op: "answer", host: h, pane: w.pane, sig: d.sig, key: o.key });
    if (r.ok) answered.set(`${h} ${w.pane}`, w.since);
    if (r.ok) toast(where === "card" ? `${shortName(h)}: ${o.label.slice(0, 40)}` : "Sent");
    else { settled.delete(key); say(`Not answered: ${r.error || "unknown error"}`, 4000); renderPrompts(); }
    readAt = 0;
  };
  const terminal = () => { if (where === "card") goTo(h, w.index); peekTerminal("Scroll up for the start"); };
  return [
    ...(d.title ? [el("div", { class: "asktitle" }, d.many ? "A few questions" : d.title.replace(/^Ask · /, ""))] : []),
    // Taller than the screen: say so, with how it starts.
    ...(d.cut ? [el("div", { class: "asktitle" }, "A long one: this is only the end"), ...(w.msg ? [el("div", { class: "askstart" }, `${w.msg} …`)] : []),
      el("button", { type: "button", class: "askmore", onclick: terminal }, d.cut > 1 ? `↑ ${d.cut} more lines in the terminal` : "↑ More in the terminal")] : []),
    ...(d.text.trim() ? [el("pre", { class: "asktext" }, d.text)] : []),
    ...(d.left != null ? [el("div", { class: "askleft", "data-until": overviewAt + d.left * 1000 })] : []),
    el("div", { class: "askopts" }, ...(byKey(d) ? d.options.map((o) =>
      el("button", { type: "button", class: /^no\b/i.test(o.label) ? "no" : o.key === "1" ? "yes" : "", onclick: () => answer(o) },
        el("span", {}, o.label), ...(o.sub ? [el("span", { class: "optsub" }, o.sub)] : [])))
      : [el("button", { type: "button", class: "yes", onclick: () => { goTo(h, w.index); readerPeek = false; readerWanted = true; updateReader(); } }, "Answer")])),
  ];
}

function renderCard() {
  const list = [];
  for (const h of hosts) {
    for (const w of (overview[h] || {}).windows || []) {
      if (w.dialog && !(h === host && w.index === currentWindow(h)) && !settled.has(dialogKey(h, w))) list.push([h, w]);
    }
  }
  list.sort((a, b) => a[1].since - b[1].since);
  // Keep the one on show: it mustn't change while you're reading it.
  const [h, w] = list.find(([a, b]) => dialogKey(a, b) === cardEl._key) || list[0] || [];
  const key = w ? dialogKey(h, w) : "", sig = `${key} ${list.length}`;
  if (cardEl._sig === sig) return;
  cardEl._sig = sig;
  const fresh = key && key !== cardEl._key;
  cardEl._key = key;
  cardEl.hidden = !w;
  if (!w) { cardEl.replaceChildren(); return; }
  cardEl.style.setProperty("--host", hostColour(h));
  cardEl.replaceChildren(
    el("div", { class: "cardhead" }, el("span", { class: "cardwhere" }, `${shortName(h)} · ${winName(h, w)}`),
      ...(list.length > 1 ? [el("span", { class: "cardmore" }, `+${list.length - 1} more`)] : []),
      el("button", { type: "button", onclick: () => goTo(h, w.index) }, "Open"),
      el("button", { type: "button", "aria-label": "Not now", onclick: () => { settled.add(key); renderCard(); } }, "✕")),
    ...dialogView(h, w, "card"));
  tickLeft();
  if (fresh && navigator.vibrate) navigator.vibrate([30, 60, 30]);
}

let askTimer = null;
function renderAsk() {
  const w = ((overview[host] || {}).windows || []).find((x) => x.index === currentWindow(host));
  const asking = readerOn() && w && w.session === paneSession && (w.state === "approve" || w.state === "question")
    && (claudeState === "approve" || claudeState === "question");
  // Claude's own questions come from the conversation, complete at any screen size.
  const d = asking && w.dialog, question = asking && view.ask && !view.ask.sent && (!d || d.ask || d.cut) ? view.ask : null;
  if (question && !question.terminal) { showQuestions(question, w); return; }
  const age = asking ? w.age + (Date.now() - overviewAt) / 1000 : 0;
  // It's on its way: the screen has it a moment before the conversation does.
  // And one that's answered may still be on the screen we last heard about.
  if (d && d.ask && !question) {
    const wait = `${w.since} ${view.askGone}`;
    if (view.askWait !== wait) { view.askWait = wait; view.askFrom = Date.now(); if (!view.ask) readNow(); }
    if (view.ask?.sent || Date.now() - view.askFrom < 5000) {
      clearTimeout(askTimer);
      askTimer = setTimeout(renderAsk, 1000);
      hideAsk();
      return;
    }
  }
  const show = d && byKey(d) && !question && !settled.has(dialogKey(host, w));
  // One that isn't a plain choice and isn't in the conversation needs the terminal.
  const other = asking && !show && !view.ask?.sent && (question || !d || !byKey(d)) && answered.get(`${host} ${w.pane}`) !== w.since && age > 6;
  const sig = show ? dialogKey(host, w) : other ? "other" : "";
  if (readAsk._sig === sig) return;
  readAsk._sig = sig;
  const stay = atEnd() || !!sig;
  readAsk.hidden = !sig;
  readAsk.className = "ask";
  askHint();
  readAsk.replaceChildren(...(show ? dialogView(host, w, "reader") : other ? [
    el("div", { class: "asktitle" }, `${agentLabel(paneHarness)} is asking something that needs the terminal`),
    el("div", { class: "askopts" }, el("button", { type: "button", class: "yes", onclick: () => peekTerminal("Terminal") }, "Open the terminal"))] : []));
  tickLeft();
  if (stay) toEnd();
}
function hideAsk() {
  if (readAsk.hidden) return;
  readAsk.hidden = true;
  readAsk._sig = "";
  readAsk.replaceChildren();
  askHint();
}
function renderPrompts() { renderCard(); renderAsk(); }

// ---------------------------------------------------------------------------
// /commands and @files while writing to Claude, in the strip above the box.
// ---------------------------------------------------------------------------
let compId = 0, compTimer = null, compRange = null;
function completeToken() {
  if (inputMode() !== "ai" || secretOn || document.activeElement !== textEl) return null;
  const pos = textEl.selectionStart, before = textEl.value.slice(0, pos);
  const cmd = inAgent() && before.match(/^\/([\w:-]*)$/);
  if (cmd) return { kind: "cmd", q: cmd[1], start: 0, end: pos };
  const file = before.match(/(?:^|\s)@([^\s@]*)$/);
  return file && { kind: "file", q: file[1], start: pos - file[1].length - 1, end: pos };
}
function requestComplete() {
  clearTimeout(compTimer);
  const t = completeToken();
  compId++;
  if (!t) { if (haveSuggestions) hideSuggest(); return; }
  compTimer = setTimeout(() => sendRaw({ t: "complete", id: compId, k: t.kind, q: t.q }), 100);
}
function onComplete(m) {
  const t = completeToken();
  if (m.id !== compId || !t) return;
  const typed = textEl.value.slice(t.start, t.end);
  const items = m.items.filter((i) => i.text !== typed);
  if (!items.length) { hideSuggest(); return; }
  compRange = t;
  suggestEl.replaceChildren(...items.map((i) => {
    const b = el("button", { type: "button", title: i.hint || "file" }, i.text);
    if (t.kind === "file") b.classList.add("path");
    b._complete = i.text;
    return b;
  }));
  haveSuggestions = true;
  suggestEl.scrollLeft = 0;
  updateDock();
}
function takeCompletion(text) {
  const { start, end, kind } = compRange;
  // The space after a path also closes Claude's own file menu, so Enter sends the message.
  const more = kind === "file" && !text.endsWith("/") ? " " : "";
  textEl.setRangeText(text + more, start, end, "end");
  lastValue = textEl.value;
  grow(); saveDraft();
  hideSuggest();
  if (kind === "file" && !more) requestComplete();
}

// ---------------------------------------------------------------------------
// Messages you sent to an AI tool, newest first; on this device only.
// ---------------------------------------------------------------------------
const SENT_MAX = 20;
// These open something only the terminal shows.
function messageSent(text) {
  if (!text.trim()) return;
  store.set("sent", [{ text, at: Date.now(), to: `${shortName(host)} ${currentWindow(host) ?? ""}`.trim() },
    ...store.get("sent", []).filter((s) => s.text !== text)].slice(0, SENT_MAX));
  if (!inAgent()) return;
  const command = text.trim().match(/^\/([\w-]+)$/);
  if (command && paneUI().terminalCommands?.has(command[1])) peekTerminal(`${text.trim()} opens in the terminal`);
  else echoSent(text);
}
function sentSheet() {
  const list = el("div", { class: "hostlist" });
  for (const s of store.get("sent", [])) {
    list.append(el("button", { type: "button", class: "steprow", onclick: () => {
      closeActions();
      if (inputMode() === "ai" && !textEl.value.trim()) setBox(s.text); else insertText(s.text, true);
    } }, el("span", { class: "senttext" }, s.text), el("span", { class: "sub" }, `${s.to} · ${ago((Date.now() - s.at) / 1000)}`)));
  }
  if (!list.childElementCount) list.append(el("p", { class: "sheettext" }, "Messages you send show up here."));
  sheet("Sent messages", list, el("p", { class: "tips" }, "Tap one to put it in the box. Kept on this device only."));
}
$("sent").onclick = sentSheet;
