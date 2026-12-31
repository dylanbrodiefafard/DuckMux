// The page in a real (headless) browser, against a fake connection: no server, SSH or tmux.
//
//   node tests/page.mjs            needs Node 22+ and Chromium: $CHROME, a system one, or
//                                  Playwright's download in ~/.cache/ms-playwright
//   SHOTS=dir node tests/page.mjs  also saves screenshots there
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import vm from "node:vm";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), "../app");
const STATIC = path.join(APP, "static");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TYPES = { ".js": "text/javascript", ".css": "text/css", ".html": "text/html", ".svg": "image/svg+xml", ".woff2": "font/woff2" };

function findChrome() {
  if (process.env.CHROME) return process.env.CHROME;
  for (const name of ["chromium", "chromium-browser", "google-chrome"]) {
    try { return execFileSync("which", [name], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { /* next */ }
  }
  const dir = path.join(os.homedir(), ".cache/ms-playwright");
  for (const d of fs.existsSync(dir) ? fs.readdirSync(dir).sort().reverse() : []) {
    const p = path.join(dir, d, "chrome-headless-shell-linux64/chrome-headless-shell");
    if (fs.existsSync(p)) return p;
  }
  throw new Error("no Chromium: set CHROME");
}

// ---- static files, a service worker filled in like server.py does, and a login to fall out of
let requests = [], loggedIn = true;
const pushed = [];  // what the page told /api/push
const PUSH_KEY = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]).toString("base64url");
const SPOKEN = "Yes, but first check whether the photo library has the same problem, because I moved it last month.";
const files = fs.readdirSync(STATIC, { recursive: true }).filter((f) => /\.(js|css|svg|png|woff2|webmanifest)$/.test(f));
const site = http.createServer((req, res) => {
  requests.push(req.url);
  const p = req.url.split("?")[0];
  // The policy server.py sends, so a violation shows up here too.
  res.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'");
  if (!loggedIn) { res.writeHead(302, { location: `http://127.0.0.1:${login.address().port}/` }); res.end(); return; }
  if (p === "/api/hosts") { res.setHeader("content-type", "application/json"); res.end('{"hosts":["attic","barn-linux","cellar"],"harnesses":[{"name":"claude","label":"Claude","start":true}],"settings":{"mic":true,"themes":true,"colours":{"cellar":"#d9a77c/#975725"},"logout":false}}'); return; }
  if (p === "/api/push") {
    let body = "";
    req.on("data", (d) => { body += d; }).on("end", () => {
      if (req.method === "POST") pushed.push(JSON.parse(body));
      res.setHeader("content-type", "application/json"); res.end(req.method === "POST" ? '{"ok":true}' : JSON.stringify({ key: PUSH_KEY, error: "" }));
    });
    return;
  }
  if (p === "/logout" && req.method === "POST") { res.end("ok"); return; }
  if (p === "/api/stt") { req.resume(); setTimeout(() => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ text: SPOKEN })); }, 150); return; }
  if (p === "/sw.js") {
    res.setHeader("content-type", TYPES[".js"]);
    res.end(fs.readFileSync(path.join(APP, "sw.js"), "utf8").replace("__VERSION__", "test")
      .replace("__FILES__", JSON.stringify(["/", ...files.map((f) => `/static/${f}`)])));
    return;
  }
  const f = p === "/" ? "index.html" : path.normalize(p.replace("/static/", ""));
  if (f.startsWith("..") || !fs.existsSync(path.join(STATIC, f))) { res.writeHead(404); res.end(); return; }
  res.setHeader("content-type", TYPES[path.extname(f)] || "application/octet-stream");
  res.end(fs.readFileSync(path.join(STATIC, f)));
});
const login = http.createServer((_req, res) => res.end("LOGIN PAGE"));
for (const s of [site, login]) await new Promise((r) => s.listen(0, "127.0.0.1", r));
const ORIGIN = `http://127.0.0.1:${site.address().port}`;

// ---- the browser, over its debugging pipe-less protocol
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "duckmux-test-"));
const chrome = spawn(findChrome(), ["--headless", "--no-sandbox", "--disable-gpu", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" });
process.on("exit", () => { chrome.kill("SIGKILL"); });
let page;
for (let i = 0; i < 600 && !page; i++) {  // a cold machine can take a while
  await sleep(100);
  try {
    const port = fs.readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").split("\n")[0];
    page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === "page");
  } catch { /* still starting */ }
}
if (!page) {
  console.log(`${process.env.GITHUB_ACTIONS ? "::error::" : ""}the browser didn't start within a minute`);
  process.exit(1);
}
const cdpSocket = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => { cdpSocket.onopen = r; });
let seq = 0;
const waiting = new Map();
cdpSocket.onmessage = (e) => { const m = JSON.parse(e.data); waiting.get(m.id)?.(m); waiting.delete(m.id); };
const cdp = (method, params = {}) => new Promise((r) => { waiting.set(++seq, r); cdpSocket.send(JSON.stringify({ id: seq, method, params })); });
const ev = async (expression) => {
  const { result } = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(`${expression.slice(0, 120)}\n  ${result.exceptionDetails.exception?.description}`);
  return result.result.value;
};
const shot = async (name) => {
  if (!process.env.SHOTS) return;
  await sleep(150);
  fs.writeFileSync(path.join(process.env.SHOTS, `${name}.png`), Buffer.from((await cdp("Page.captureScreenshot")).result.data, "base64"));
};
let failed = 0, count = 0;
const ok = (name, good, got) => {
  count++;
  if (!good) failed++;
  if (!good && process.env.GITHUB_ACTIONS) console.log(`::error title=${name}::${JSON.stringify(got)}`);
  if (!good || process.env.VERBOSE) console.log(good ? "ok  " : "FAIL", name, good ? "" : JSON.stringify(got));
};
const js = JSON.stringify;

// ---- helpers in terms of the app
const sent = "__sent.filter((m) => ['paste', 'in'].includes(m.t))";
const pane = (cmd, extra = {}) => ev(`onPane(${js({ win: 1, cmd, path: "/home/x/proj", app_scroll: cmd === "claude", harness: cmd === "claude" ? cmd : "", claude: "", session: "", secret: false, ...extra })})`);
const out = async (text) => { await ev(`__out(${js(text)})`); await sleep(50); };
const type = async (text) => { await cdp("Input.insertText", { text }); await sleep(50); };
const key = async (k, code, extra = {}) => {
  await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: k, code: k, windowsVirtualKeyCode: code, ...extra });
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: k, code: k, windowsVirtualKeyCode: code });
  await sleep(50);
};
const enter = () => key("Enter", 13, { text: "\r" });
const submit = async () => { await ev('$("compose").requestSubmit()'); await sleep(50); };
const clear = () => ev("setBox(''); textEl.focus(); __sent.length = 0");
const touch = (type, ...points) => cdp("Input.dispatchTouchEvent", { type, touchPoints: points.map(([x, y], id) => ({ x, y, id })) });
const tap = async (selector) => {
  const at = await ev(`(() => { const r = document.querySelector(${js(selector)}).getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
  await touch("touchStart", at); await touch("touchEnd"); await sleep(100);
};
// Two fingers, one above the other, moving from one distance to another around (x, y).
const pinchAt = async (x, y, from, to, shift = 0) => {
  await touch("touchStart", [x, y - from / 2]); await touch("touchStart", [x, y - from / 2], [x, y + from / 2]);
  for (let i = 1; i <= 8; i++) { const d = (from + (to - from) * i / 8) / 2, m = y + shift * i / 8; await touch("touchMove", [x, m - d], [x, m + d]); await sleep(20); }
  await touch("touchEnd", [x, y + shift - to / 2]); await touch("touchEnd"); await sleep(80);
};
const load = async (url) => { requests = []; await cdp("Page.navigate", { url: ORIGIN + url }); await sleep(900);
  // Longer on a busy machine.
  for (let i = 0; i < 60; i++) { try { if (await ev("document.readyState === 'complete' && (!!window.__socks?.length || document.body.innerText === 'LOGIN PAGE')")) return; } catch { /* between pages */ } await sleep(250); } };
let v;

await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 412, height: 860, deviceScaleFactor: 2, mobile: true });
await cdp("Emulation.setTouchEmulationEnabled", { enabled: true });
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `
  window.__socks = []; window.__sent = []; window.__errors = []; window.__alive = true;
  addEventListener("error", (e) => __errors.push(e.message));
  addEventListener("unhandledrejection", (e) => __errors.push(String(e.reason)));
  addEventListener("securitypolicyviolation", (e) => __errors.push("CSP " + e.violatedDirective));
  window.WebSocket = class { static CONNECTING = 0; static OPEN = 1; static CLOSED = 3;
    constructor(url) { this.url = url; this.readyState = 0; __socks.push(this); setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 20); }
    send(d) { const m = JSON.parse(d); __sent.push(m); if (m.t === "ping" && __alive) setTimeout(() => this.onmessage?.({ data: '{"t":"pong"}' }), 20); }
    close() { this.readyState = 3; } };
  window.__msg = (o) => __socks.at(-1).onmessage({ data: JSON.stringify(o) });
  window.__out = (t) => __socks.at(-1).onmessage({ data: new TextEncoder().encode(t).buffer });
  // The DOM renderer, so screenshots show the terminal.
  const get = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (t, ...a) { return /webgl/.test(t) ? null : get.call(this, t, ...a); };` });

// ---------------------------------------------------------------------------
await load("/");
await out("hello");
ok("live after the first output", await ev("live && !screenEl.classList.contains('stale')"));

// Pasting and editing in shell mode
await pane("bash"); await clear(); await type("cd /tmp\nls -la\n");
v = await ev(`[textEl.value, ${sent}.length]`); ok("pasted lines wait, with their line breaks", v[0] === "cd /tmp\nls -la" && v[1] === 0, v);
await enter(); v = await ev(sent); ok("Enter sends them as one paste", v.length === 1 && v[0].d === "cd /tmp\nls -la" && v[0].enter, v);
await clear(); await type("ls"); await type("\n"); v = await ev(sent); ok("Enter from a soft keyboard runs the line", v.length === 1 && v[0].d === "ls", v);
await clear(); await key("Backspace", 8); v = await ev(sent); ok("Backspace in an empty box reaches the shell", v.length === 1 && v[0].d === "\x7f", v);
await clear(); await type("ab"); await key("Backspace", 8); v = await ev(`[textEl.value, ${sent}.length]`); ok("Backspace edits a filled box", v[0] === "a" && v[1] === 0, v);

// Passwords
await pane("ssh"); await clear(); await out("\r\nx@box's password: ");
v = await ev("[secretOn, document.activeElement.id, secretEl.type]"); ok("a password prompt masks the box and keeps the focus", v[0] && v[1] === "secret" && v[2] === "password", v);
await ev("__sent.length = 0"); await type("FAKE-secret");
v = await ev("JSON.stringify(localStorage) + JSON.stringify(__sent)"); ok("a password is neither stored nor sent while typing", !v.includes("FAKE-secret"), v);
await enter(); v = await ev(sent); ok("it's sent once, on Enter", v.length === 1 && v[0].secret && v[0].d === "FAKE-secret", v);
await out("\r\nWelcome\r\nbox$ "); v = await ev("[secretOn, document.activeElement.id, secretEl.value]"); ok("then the normal box is back", !v[0] && v[1] === "text" && v[2] === "", v);
await pane("bash", { secret: true }); ok("the server's word masks too", await ev("secretOn"));
await pane("bash"); await out("\r\ngrep password:"); await pane("bash"); ok("the same text at a shell prompt doesn't", !await ev("secretOn"));
await pane("ssh"); await out(`\r\n${"Enter passphrase for key '/home/".padEnd(await ev("term.cols"), "x")}y': `); ok("a wrapped prompt masks", await ev("secretOn"));
await out("\r\n\r\n$ ");

// Drafts and modes
await pane("claude"); await clear(); await type("fix the thing"); await pane("bash");
ok("a message doesn't follow you to the shell", await ev("textEl.value") !== "fix the thing");
await pane("claude"); ok("and is back in Claude", await ev("textEl.value") === "fix the thing");
await ev("inmodeEl.click()"); v = await ev("[inputMode(), textEl.value]"); ok("switching by hand takes the text along", v[0] === "shell" && v[1] === "fix the thing", v);
await ev("inmodeEl.click()"); await clear();

// Shortcut row
const row = () => ev("[...keysEl.children].map((b) => b.textContent).join(' ')");
await pane("claude", { claude: "approve" }); v = await row(); ok("answers first when Claude asks", v.startsWith("1 2 3 ↑ ↓ ⏎ Esc"), v);
await pane("claude", { claude: "working" }); v = await row(); ok("Esc first while it works, nothing missing", v.startsWith("Esc ^B ^O ^T") && v.includes("⇧Tab"), v);
await sleep(500); await ev("__sent.length = 0"); await pane("claude", { claude: "approve" }); await ev("keysEl.children[0].click()");
v = await ev(sent); ok("a tap just after the row changed is ignored", v.length === 0, v);
await sleep(500); await ev("keysEl.children[0].click()"); v = await ev(sent); ok("and works after", v.length === 1 && v[0].d === "1", v);

// Reconnecting
await pane("bash"); await out("\x1b[2J\x1b[Hold screen"); await ev("inmodeEl.click()"); await clear();
const back = "document.dispatchEvent(new Event('visibilitychange'))", line0 = "term.buffer.active.getLine(0).translateToString(true)";
v = await ev(`(async () => { const n = __socks.length; ${back}; await new Promise((r) => setTimeout(r, 1200)); return __socks.length - n; })()`);
ok("a live connection is kept", v === 0, v);
v = await ev(`(async () => { __alive = false; const n = __socks.length, t = performance.now(); ${back};
  textEl.value = "typed while checking"; $("compose").requestSubmit();
  const early = __sent.filter((m) => m.t === "paste").length;
  while (__socks.length === n && performance.now() - t < 4000) await new Promise((r) => setTimeout(r, 10));
  const ms = performance.now() - t; await new Promise((r) => setTimeout(r, 60));
  const kept = ${line0}; __out("new screen"); await new Promise((r) => setTimeout(r, 60)); __alive = true;
  return { ms, early, kept, now: ${line0}, override, sent: __sent.filter((m) => m.t === "paste").length }; })()`);
ok("a dead one is replaced in about 1 s; screen, mode and typed text survive",
  v.ms < 1400 && v.early === 0 && v.kept === "old screen" && v.now === "new screen" && v.override === "ai" && v.sent === 1, v);
await ev("inmodeEl.click()");
v = await ev("(async () => { const n = __socks.length, s = ws; s.readyState = 3; s.onclose(); const t = performance.now(); while (__socks.length === n && performance.now() - t < 3000) await new Promise((r) => setTimeout(r, 5)); return performance.now() - t; })()");
ok("a dropped one is retried at once", v < 450, v);
await sleep(60); await out("x");

// ---------------------------------------------------------------------------
// Claude: reading view, prompts, completion
// ---------------------------------------------------------------------------
const SID = "11111111-0000-4000-8000-000000000000";
const now = Math.floor(Date.now() / 1000);
const dialog = { sig: "s1", title: "Bash command", text: "Push the branch\n\ngit push origin main\n\nDo you want to proceed?",
  options: [{ key: "1", label: "Yes", sub: "" }, { key: "2", label: "Yes, and don't ask again for", sub: "git push commands in ~/proj" }, { key: "3", label: "No", sub: "" }] };
const win = (index, name, cmd, extra = {}) => ({ index, name, cmd, path: "/home/x/proj", state: "", age: 9, since: now - 9, msg: "", pane: `%${index}`, session: null, dialog: null, runs: cmd === "claude" ? cmd : "", harness: cmd === "claude" ? cmd : "", ...extra });
const overview = (barn = {}, own = {}) => ev(`onOverview(${js({
  attic: { ok: true, web_window: 1, windows: [win(1, "garden", "claude", { session: SID, state: "working", ...own }), win(2, "sh", "bash")] },
  "barn-linux": { ok: true, web_window: 1, windows: [win(4, "train", "claude", { state: "working", ...barn })] }, cellar: { ok: true, windows: [] } })})`);
await overview();
await ev(`usageUpdate({ updated: ${now}, five_hour: { pct: 42, resets: ${now + 7200} }, seven_day: { pct: 61, resets: ${now + 2e5} } })`);
await out("\x1b[2J\x1b[H❯ make it faster\r\n\r\n✽ Spelunking… (12s · ↓ 340 tokens)\r\n\r\n────────────\r\n❯ \r\n────────────\r\n  ⏵⏵ auto mode on · esc to interrupt");
await ev("__sent.length = 0"); await pane("claude", { session: SID, claude: "working" });
await sleep(400);
v = await ev("[readerOn(), __sent.find((m) => m.t === 'read')]"); ok("a Claude window opens in the reading view and asks for the conversation", v[0] && v[1]?.s === SID && v[1].o === -1, v);
const REPLY = "I found **two causes**. The page asked for every file again on each visit, and `connect()` waited a full second.\n\n## What changed\n\n1. Files are kept on the phone\n2. The first retry is immediate\n   - later ones back off\n\n| Step | Before | After |\n|---|---:|---:|\n| Open the app | 1.9 s | 0.2 s |\n| Reconnect | 3 s | 1 s |\n\nTo deploy it:\n\n```bash\n$ ./docker/build.sh web:page\n$ docker logs page\n```\n\n> Nothing is committed yet.\n\nSee [the docs](https://example.com/a) or <img src=x onerror=__errors.push('html')> &lt;ok&gt; [bad](javascript:alert(1)).";
const tool = (id, n, s) => ({ k: "tool", id, n, s });
await ev(`onRead(${js({ t: "read", s: SID, o: 100, first: true, more: true, items: [{ k: "cmd", t: "/clear" }, { k: "u", t: "make it faster" }, { k: "a", t: "I'll measure first." },
  tool("t1", "Bash", "Time the page load"), tool("t2", "Read", "app.js"), tool("t3", "Edit", "app.js"), { k: "err", id: "t1" }, { k: "a", t: REPLY }] })})`);
v = await ev("[readLog.querySelectorAll('.steps').length, readLog.querySelector('.steps').textContent, readLog.querySelectorAll('td').length, readLog.querySelectorAll('img').length, [...readLog.querySelectorAll('a')].map((a) => a.href).join()]");
ok("markdown is formatted, steps are one line, HTML stays text and only web links work", v[0] === 1 && v[1] === "3 steps" && v[2] === 6 && v[3] === 0 && v[4] === "https://example.com/a", v);
ok("no diff or tool text in the conversation", !/Time the page load|app\.js/.test(await ev("readLog.textContent")));
v = await ev("[modeBtn.textContent, modeBtn.offsetParent !== null, topEl.contains(modeBtn), readStatus.textContent]"); ok("the permission mode is in the top bar, and the terminal's small talk nowhere", v[0] === "auto" && v[1] && v[2] && !v[3].includes("Spelunking"), v);
ok("it opens at the end", await ev("atEnd()"));
await shot("reader");
// Colours: the code itself stays untouched, and everything is readable in both themes.
const SNIPPETS = [["bash", "$ FOO=1 sudo docker logs \"$X y\" --tail 5 | grep -v 'a b' && echo ${Y} # done\nfor f in *; do rm -f -- \"$f\"; done\nls \\\n  -la > /tmp/x 2>&1 'open"],
  ["json", '{"a": [1, true, null], "b": "c // d"}'], ["yaml", "a: 1 # x\n- b-c: 'd'\nurl: http://x/#y"], ["python", 'def f(x):\n    return "a" + str(1.5)  # hi'],
  ["js", "const a = `x ${1}`; // y\n/* z */ f(a)"], ["html", '<a href="x">b</a><!-- c -->'], ["diff", "@@ 1\n-a\n+b"], ["", "plain -x"], ["rust", "fn main() { let s = 'a; }"]];
v = await ev(`${js(SNIPPETS)}.filter(([l, t]) => { const d = document.createElement("div"); d.append(...highlight(t, l)); return d.textContent !== t; })`); ok("highlighting never changes the code", v.length === 0, v);
v = await ev(`(() => { const d = document.createElement("div"); d.append(...highlight(${js(SNIPPETS[0][1])}, "bash")); return [...d.querySelectorAll("span")].map((s) => s.className.slice(3) + ":" + s.textContent); })()`);
ok("commands, options and strings are told apart", ["command:sudo", "command:docker", "flag:--tail", "command:grep", "string:'a b'", "variable:${Y}", "comment:# done", "keyword:for", "command:rm", "flag:-la"].every((x) => v.includes(x)) && !v.some((x) => /:tail$|:logs$/.test(x)), v);
const contrast = `(() => {
  const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  const rgb = (c, under) => { ctx.fillStyle = under || "#000"; ctx.fillRect(0, 0, 1, 1); ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1); return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3); };
  const lum = (c) => c.map((v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }).reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
  // Everything behind the text, from the page up, see-through colours included.
  const back = (n) => { const all = []; for (; n; n = n.parentElement) all.unshift(getComputedStyle(n).backgroundColor); all.forEach((c, i) => { if (!i) { ctx.fillStyle = "#000"; ctx.fillRect(0, 0, 1, 1); } ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1); }); return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3); };
  const low = [];
  for (const n of [...readerEl.querySelectorAll("*")]) {
    if (!n.offsetParent || ![...n.childNodes].some((c) => c.nodeType === 3 && c.data.trim()) || n.closest(".sending")) continue;
    const a = lum(rgb(getComputedStyle(n).color)), b = lum(back(n)), r = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    if (r < 4.5) low.push([n.className || n.tagName, n.textContent.slice(0, 20), r.toFixed(2)]);
  }
  return low; })()`;
await ev(`onRead(${js({ t: "read", s: SID, o: 110, first: false, items: [{ k: "qa", q: "Which one?", a: "Blue" }, { k: "a", t: "### Smaller heading\n\n" + SNIPPETS.map(([l, t]) => "```" + l + "\n" + t + "\n```").join("\n\n") }] })})`);
for (const name of ["latte", "mocha"]) {
  await ev(`applyTheme("${name}")`); v = await ev(contrast); ok(`text is readable in ${name} (4.5:1)`, v.length === 0, v);
  await ev("readerEl.scrollTop = readLog.querySelector('.you:not(.cmd)').offsetTop - 60"); await shot(`colour-${name}`); await ev("toEnd()"); await shot(`code-${name}`);
}
await ev("readerEl.scrollTop = 0"); await sleep(50); await ev(`onRead(${js({ t: "read", s: SID, o: 120, first: false, items: [{ k: "a", t: "Done." }] })})`);
v = await ev("[readerEl.scrollTop, readLatest.hidden]"); ok("a new reply doesn't pull you down while reading", v[0] === 0 && !v[1], v);
const pill = () => ev("readLatest.offsetParent !== null || readLatest.getClientRects().length > 0");
await pane("bash", { win: 2 }); await sleep(50); ok("the new reply's button stays with its conversation: not in a shell", !await pill());
await pane("claude", { win: 3 }); await sleep(50); ok("nor in a Claude that has said nothing yet", !await pill());
await pane("claude", { win: 4, session: "0a1b2c3d-0000-4000-8000-0000000000ff" }); await sleep(50); ok("nor in another conversation", !await pill());
await pane("claude", { session: SID, claude: "working" }); await sleep(50); ok("coming back opens at the end, without it", await ev("atEnd()") && !await pill());
await ev("readerEl.scrollTop = 0"); await sleep(50); await ev(`onRead(${js({ t: "read", s: SID, o: 125, first: false, items: [{ k: "a", t: "Done again." }] })})`);
await pane("bash", { win: 2 }); await sleep(50); await pane("claude", { session: SID, claude: "working" }); await sleep(50);
v = [await ev("atEnd()"), await pill()]; ok("back from a shell in the middle of reading, it's there again", !v[0] && v[1], v);
await ev("toEnd()");
// Sending
await clear(); await type("thanks, push it"); await submit(); await sleep(50);
v = await ev("readLog.querySelectorAll('.sending').length"); ok("a sent message shows at once", v === 1, v);
await ev(`onRead(${js({ t: "read", s: SID, o: 140, first: false, items: [{ k: "u", t: "thanks, push it" }] })})`);
v = await ev("[readLog.querySelectorAll('.sending').length, readLog.querySelectorAll('.you').length]"); ok("and is replaced by the real one", v[0] === 0 && v[1] === 4, v);
await clear(); await type("/model"); await submit(); v = await ev("[readerOn(), readBtn.hidden]"); ok("a command with its own screen shows the terminal", !v[0] && !v[1], v);
await shot("terminal"); await ev("readBtn.click()"); ok("and the button goes back", await ev("readerOn()"));
// Steps
await ev("readLog.querySelector('.steps').click()"); await sleep(100); await shot("steps");
v = await ev("[...actionsBody.querySelectorAll('.steprow')].map((b) => b.textContent)"); ok("a tap lists the steps", v.length === 3 && v[2] === "Edit app.js" && v[0].endsWith("failed"), v);
await ev("actionsBody.querySelectorAll('.steprow')[2].click()"); await ev(`onStep({ t: "step", id: stepSeq, in: "file_path: app.js", out: "ok", diff: ["@ ~/app.js", " a", "-b", "+c", "@"] })`); await shot("step");
v = await ev("[actionsBody.querySelectorAll('.diff .add').length, actionsBody.querySelectorAll('.diff .del').length]"); ok("and another shows the change", v[0] === 1 && v[1] === 1, v);
await ev("closeActions()");
// A prompt here
await overview({}, { state: "approve", dialog }); await pane("claude", { session: SID, claude: "approve" }); await sleep(100); await shot("ask");
v = await ev("[readAsk.hidden, readAsk.querySelectorAll('.askopts button').length, cardEl.hidden]"); ok("Claude's prompt shows in the conversation", !v[0] && v[1] === 3 && v[2], v);
await ev("__sent.length = 0; readAsk.querySelector('.yes').click()"); v = await ev("__sent.filter((m) => m.t === 'action').length"); ok("a tap as it appears is ignored", v === 0, v);
await sleep(650); await ev("readAsk.querySelector('.yes').click()"); v = await ev("[__sent.find((m) => m.t === 'action'), readAsk.hidden]");
ok("an answer names the prompt it's for", v[0]?.op === "answer" && v[0].key === "1" && v[0].sig === "s1" && v[0].pane === "%1" && v[1], v);
await ev("__msg({ t: 'action', id: actionSeq, op: 'answer', ok: false, error: 'gone' })"); await sleep(50); ok("a refused answer brings the prompt back", !await ev("readAsk.hidden"));
// The new state arrives before the refusal: a prompt that's over doesn't come back
await ev("onOverview(overview)"); await sleep(650); await ev("readAsk.querySelector('.no').click()"); await overview({}, { state: "working" }); await pane("claude", { session: SID, claude: "working" });
await ev("__msg({ t: 'action', id: actionSeq, op: 'answer', ok: false, error: 'gone' })"); await sleep(50); ok("a prompt that's over doesn't come back", await ev("readAsk.hidden"));
// Answered, but the state lags behind: no "needs the terminal" in between
const asking = async (d, age = 9) => { await overview({}, { state: "approve", since: now - 30, age, dialog: d }); await pane("claude", { session: SID, claude: "approve" }); await sleep(50); };
await asking({ ...dialog, sig: "s5" }); await sleep(650); await ev("readAsk.querySelector('.yes').click(); __msg({ t: 'action', id: actionSeq, op: 'answer', ok: true })"); await sleep(50);
await asking(null); ok("an answered prompt leaves nothing behind", await ev("readAsk.hidden"));
// A tap while the connection is being checked (just back from a notification) waits for it
await asking({ ...dialog, sig: "s6" }); await sleep(650);
await ev("__sent.length = 0; probe = setTimeout(() => {}, 1e5); readAsk.querySelector('.yes').click()");
v = await ev("[__sent.filter((m) => m.t === 'action').length, held.length, readAsk.hidden]"); ok("an answer waits for a connection being checked", v[0] === 0 && v[1] === 1 && v[2], v);
await ev("endProbe(); flushHeld()"); v = await ev("__sent.filter((m) => m.t === 'action')"); ok("and then goes out once", v.length === 1 && v[0].sig === "s6", v);
await ev("lostActions()"); await sleep(50); v = await ev("[readAsk.hidden, actionWaits.size]"); ok("if its connection dies, the prompt is back to answer again", !v[0] && v[1] === 0, v);
// Taller than the screen
await overview({}, { state: "approve", msg: "Bash: python3 - <<'E' x1 = 'line 1'", dialog: { ...dialog, sig: "s7", title: "", cut: 81 } }); await sleep(50); await shot("long");
v = await ev("[readAsk.textContent.includes('only the end'), readAsk.querySelector('.askstart').textContent, readAsk.querySelector('.askmore').textContent]"); ok("a long prompt says that its start is missing", v[0] && v[1].startsWith("Bash: python3") && v[2].includes("81 more lines"), v);
for (const name of ["latte", "mocha"]) { await ev(`applyTheme("${name}")`); const low = await ev(contrast); ok(`and is readable in ${name}`, low.length === 0, low); }
await ev("readAsk.querySelector('.askmore').click()"); ok("and opens the terminal", !await ev("readerOn()")); await ev("readBtn.click()");
ok("no offer to translate the page", await ev("document.documentElement.translate === false && !!document.querySelector('meta[name=google][content=notranslate]')"));
// A prompt elsewhere
await overview({}, { state: "approve", dialog: { ...dialog, sig: "s8", left: 83 } }); await sleep(50); v = await ev("readAsk.querySelector('.askleft')?.textContent"); ok("a prompt that runs out says when", /in 1:2[0-3]$/.test(v), v); await shot("countdown");
await overview({ state: "question", dialog: { ...dialog, sig: "s2" } }); await pane("claude", { session: SID, claude: "working" }); await sleep(100); await shot("card");
v = await ev("[cardEl.hidden, cardEl.querySelector('.cardwhere')?.textContent]"); ok("another window's prompt is a card", !v[0] && v[1] === "barn · train", v);
await sleep(650); await ev("__sent.length = 0; cardEl.querySelector('.no').click()"); v = await ev("[__sent.find((m) => m.t === 'action'), cardEl.hidden]");
ok("answered from here", v[0]?.host === "barn-linux" && v[0].key === "3" && v[1], v);
const socks = await ev("__socks.length"); await tap("#badge"); v = await ev("[host, currentWindow('attic'), __socks.length, menuEl.hidden, $('badge').hidden]");
ok("a tap on the badge opens the menu and goes nowhere", v[0] === "attic" && v[1] === 1 && v[2] === socks && !v[3] && !v[4], v); await ev("closeMenu()");
await overview(); await pane("claude", { session: SID, claude: "working" });
// Completion
await clear(); await type("/cl"); await sleep(160); v = await ev("__sent.findLast((m) => m.t === 'complete')"); ok("/ asks for commands", v?.k === "cmd" && v.q === "cl", v);
await ev("onComplete({ id: compId, items: [{ text: '/clear', hint: 'Start over' }, { text: '/claude-api', hint: '' }] })"); await sleep(50); await shot("complete");
v = await ev("[suggestEl.hidden, accessoryEl.hidden]"); ok("the strip shows them", !v[0] && !v[1], v);
await ev("suggestEl.children[0].click()"); ok("a tap completes", await ev("textEl.value") === "/clear");
await clear(); await type("look at @ser"); await sleep(160); await ev("onComplete({ id: compId, items: [{ text: '@app/server.py', hint: '' }] }); suggestEl.children[0].click()");
v = await ev("textEl.value"); ok("@ completes a path inside a message", v === "look at @app/server.py ", v);
await ev("$('sent').click()"); await sleep(50); await shot("sent"); v = await ev("[...actionsBody.querySelectorAll('.senttext')].map((s) => s.textContent)"); ok("sent messages are kept, newest first, without commands typed in the shell or passwords", v[0] === "/model" && v[1] === "thanks, push it" && !v.join().includes("FAKE") && !v.includes("ls"), v);
await ev("closeActions()"); await clear();
// New since you left
const read = (o, items, extra = {}) => ev(`onRead(${js({ t: "read", s: SID, o, first: false, items, ...extra })})`);
const hide = (on) => ev(`Object.defineProperty(document, "visibilityState", { value: "${on ? "hidden" : "visible"}", configurable: true }); document.dispatchEvent(new Event("visibilitychange"))`);
const line = () => ev(`(() => { const n = [...view.node.children], i = n.findIndex((x) => x.className === "newline"); return i < 0 ? null : [n[i - 1]?.textContent.slice(0, 12), n[i + 1]?.textContent.slice(0, 12), n.filter((x) => x.className === "newline").length]; })()`);
const para = (t) => `${t}\n\n${"A line of text.\n\n".repeat(40)}`;
await ev(`onRead({ t: "read", s: "${SID}", same: true })`); await ev("toEnd()"); await sleep(60); await read(200, [{ k: "a", t: "Seen.", p: 150 }]); await sleep(60);
await read(210, [{ k: "a", t: "Watched live.", p: 200 }]); ok("nothing is new while you watch", await line() === null, await line());
await hide(true); await read(230, [{ k: "a", t: "Too early", p: 210 }]); ok("what lands while hidden waits", !(await ev("readLog.textContent")).includes("Too early"));
await hide(false); v = await ev("[view.o, view.arriving]"); ok("coming back asks for what's new", v[0] === 210 && v[1], v);
await read(400, [tool("n1", "Bash", "Look"), { k: "a", t: para("Fresh one."), p: 260 }].map((i) => ({ p: 210, ...i })));
v = [await line(), await ev("[Math.round(view.line.getBoundingClientRect().top - readerEl.getBoundingClientRect().top), atEnd(), readLatest.hidden, view.seen]")];
ok("a line marks it and the chat opens there", v[0]?.[0] === "Watched live" && v[0][1] === "1 step" && v[1][0] >= 0 && v[1][0] < 120 && !v[1][1] && !v[1][2] && v[1][3] === 210, v); await shot("new");
for (const name of ["latte", "mocha"]) { await ev(`applyTheme("${name}")`); const low = await ev(contrast); ok(`the line and Share are readable in ${name}`, low.length === 0, low); }
await hide(true); const kept = await ev("readerEl.scrollTop"); await hide(false); v = await ev("[readerEl.scrollTop, view.arriving]"); ok("leaving halfway keeps your place", v[0] === kept && !v[1], [v, kept]);
await ev("toEnd()"); await sleep(60); await hide(true); v = await ev(`store.get("seen")["${SID}"].o`); ok("the end counts as seen, and is remembered", v === 400, v);
await hide(false); await ev(`onRead({ t: "read", s: "${SID}", same: true })`); await read(410, [{ k: "a", t: "Live again.", p: 400 }]); ok("nothing new, no line", await line() === null, await line());
await hide(true); await hide(false); await read(500, [{ k: "a", t: "Old news.", p: 410 }, { k: "u", t: "typed on the PC", p: 430 }, { k: "a", t: "Its answer.", p: 450 }]);
v = await line(); ok("a message from another device moves the line past it", v?.[0] === "typed on the" && v[1] === "Its answer.", v);
await ev("toEnd()"); await sleep(60); await pane("bash", { win: 2 }); await pane("claude", { session: SID, claude: "done" }); await read(520, [{ k: "a", t: "While you were in the shell.", p: 500 }]);
v = await line(); ok("another window counts as away", v?.[1] === "While you we" && v[2] === 1, v);
await clear(); await type("ok"); await submit(); ok("sending clears the line", await line() === null);
await read(540, [{ k: "u", t: "ok", p: 520 }, { k: "a", t: "Checking.", p: 525 }, tool("n2", "Bash", "x"), { k: "a", t: "All good.", p: 530 }]);
// Text size: pinching changes the reading view's text only, and the page never zooms
const sizes = "[parseFloat(getComputedStyle(readerEl).fontSize), term.options.fontSize, visualViewport.scale]", s0 = await ev(sizes);
await ev("toEnd()"); await sleep(60); await pinchAt(200, 400, 120, 180); v = await ev(sizes);
ok("spreading two fingers makes the text bigger, not the terminal or the page", v[0] === s0[0] * 1.5 && v[1] === s0[1] && v[2] === 1, [s0, v]);
ok("the end stays in view", await ev("atEnd()")); await shot("pinched");
ok("small print goes along", await ev("Math.abs(parseFloat(getComputedStyle(readLog.querySelector('.steps')).fontSize) - 0.82 * readSize) < 0.1"));
await ev("readerEl.scrollTop = Math.round(readerEl.scrollHeight / 2)"); await sleep(60);
await ev("window.__at = textAt({ x: 120, y: 300 }); window.__y = __at.getBoundingClientRect().top");
await pinchAt(120, 300, 200, 130, 40); v = await ev("[readSize, __at.toString(), Math.round(__at.getBoundingClientRect().top - __y), host, currentWindow(host), menuEl.hidden]");
ok("the text between the fingers stays there, and goes where they go", v[0] < s0[0] * 1.5 && Math.abs(v[2] - 40) <= 12 && v[4] === 1 && v[5], v);
await pinchAt(200, 400, 60, 700); v = await ev("[readSize, store.get('readsize')]"); ok("it stops at the largest size, and is kept", v[0] === 32 && v[1] === 32, v);
await ev("$('readsmaller').click()"); ok("Settings changes it too", await ev("store.get('readsize')") === 31);
await ev(`setRead(${s0[0]}); saveRead(); toEnd()`); await sleep(60);
await ev("$('settings').click()"); await sleep(50); await shot("settings"); await pinchAt(200, 300, 100, 200); ok("nor does it zoom elsewhere", await ev("visualViewport.scale") === 1); await ev("$('settingsclose').click()");
// Another Claude in the same folder
await ev("__sent.length = 0"); v = await ev("[anotherBtn.hidden, anotherBtn.offsetWidth]"); ok("a Claude window has a + for another one", !v[0] && v[1] >= 38, v);
await ev("anotherBtn.click(); anotherBtn.click()"); v = await ev("__sent.filter((m) => m.t === 'action')");
ok("it opens one Claude in the same folder", v.length === 1 && v[0].op === "new" && v[0].kind === "claude" && v[0].host === "attic" && v[0].path === "/home/x/proj", v);
await ev("__msg({ t: 'action', id: actionSeq, op: 'new', ok: true, index: 3 })"); await sleep(50); v = await ev("[currentWindow('attic'), __sent.findLast((m) => m.t === 'window')?.i, anotherBtn.disabled]"); ok("and goes there", v[0] === 3 && v[1] === 3 && !v[2], v);
// Another agent, with only what every plugin has
await ev(`expectWin = null; harnesses = [...harnesses, { name: "codex", label: "Codex", start: true }]; __sent.length = 0`);
await pane("codex", { win: 3, harness: "codex", session: "c0de".repeat(4), claude: "working" }); await sleep(80);
v = await ev("[readerOn(), view.h, __sent.findLast((m) => m.t === 'read')?.h, stopBtn.hidden, modeBtn.hidden, inputMode()]"); ok("another agent gets the reading view, without keys it doesn't have", js(v) === js([true, "codex", "codex", true, true, "ai"]), v);
await ev("newWindowSheet('attic')"); await ev("[...actionsEl.querySelectorAll('.chip')].find((b) => b.textContent === 'Codex').click()"); v = await ev("[actionsEl.querySelector('.sheetsub').textContent, actionsEl.querySelectorAll('[aria-pressed=true]').length]");
ok("and is offered for a new window", v[0] === "Codex in…" && v[1] === 1, v); await shot("agents");
await ev("closeActions(); harnesses.pop(); startKind = ''; store.set('startkind', '')");
await ev("expectWin = null"); await pane("bash", { win: 2 }); ok("a shell window has no +", await ev("anotherBtn.hidden"));
await overview(); await pane("claude", { session: SID, claude: "done" }); await read(540, []); await sleep(50);
const rowsBefore = await ev("term.rows");
// The keyboard: hidden by hand it stays hidden when you come back, left open it comes back
const height = async (h) => { await cdp("Emulation.setDeviceMetricsOverride", { width: 412, height: h, deviceScaleFactor: 2, mobile: true }); await sleep(120); };
const away = (on) => ev(`Object.defineProperty(document, "visibilityState", { value: "${on ? "hidden" : "visible"}", configurable: true }); document.hasFocus = () => ${!on}; document.dispatchEvent(new Event("visibilitychange"))`);
const focused = () => ev("document.activeElement.id");
await cdp("Emulation.setFocusEmulationEnabled", { enabled: true }); await ev("backAt = 0; textEl.focus()"); await height(500); ok("typing keeps the box focused", await focused() === "text"); v = await ev("[term.rows, readerOn()]"); ok("the terminal behind the reading view keeps its size", v[0] === rowsBefore && v[1], [v, rowsBefore]);
await height(860); await sleep(350); v = await focused(); ok("hiding the keyboard lets go of the box, so coming back doesn't open it", v !== "text", v);
await ev("textEl.focus()"); await height(500); await away(true); await height(860); await sleep(350); v = await focused(); ok("leaving the app with the keyboard open doesn't", v === "text", v);
await away(false); await sleep(500); await height(500); await sleep(900); v = await focused(); ok("it's still there when the keyboard is back, even if that takes a moment", v === "text", v);
await height(640); await sleep(350); ok("nor does a smaller keyboard", await focused() === "text");
await height(860); await sleep(350); ok("and hiding it works after that too", await focused() !== "text");
await ev("delete document.hasFocus");
// Share
v = await ev("[...view.node.children].slice(-5).map((n) => n.className + ':' + n.textContent)"); ok("Share sits under the reply that ends a turn only", js(v) === js(["you:ok", "md:Checking.", "steps:1 step", "md:All good.", "replybar open:"]), v);
await pane("claude", { session: SID, claude: "working" }); v = await ev("getComputedStyle([...document.querySelectorAll('.replybar')].at(-1)).display"); ok("and waits until Claude is done", v === "none", v);
await pane("claude", { session: SID, claude: "done" });
await ev(`window.__shared = null; navigator.share = async (d) => { __shared = d; }; [...document.querySelectorAll('.replybar button')].at(-1).click()`); v = await ev("__shared"); ok("it shares that reply alone", js(v) === '{"text":"All good."}', v);
v = await ev(`plainText(${js("## Title\n\nSome **bold** and `a &lt; b` &amp; [docs](https://e.com/a).\nNext\n\n1. One\n   - deep *x*\n2. Two\n\n- [x] done\n\n| A | B |\n|--|--|\n| 1 | `2` |\n\n```sh\nls **\n```\n\n> quoted")})`);
ok("as plain text", v === "Title\n\nSome bold and a &lt; b & docs (https://e.com/a).\nNext\n\n1. One\n   • deep x\n2. Two\n\n☑ done\n\nA | B\n1 | 2\n\nls **\n\n> quoted", v);
// What each Claude is doing
await overview({ session: "22222222-0000-4000-8000-000000000000", state: "done" }); await ev("__sent.length = 0; openMenu()"); v = await ev("__sent.filter((m) => m.t === 'doing').length"); ok("the menu asks what they're doing", v === 1, v);
const heights = "[...document.querySelectorAll('#menuhosts .winrow')].map((r) => r.offsetHeight).join()", h0 = await ev(heights);
await ev(`onDoing({ sessions: { "${SID}": { now: { n: "Edit", s: "server.py" }, reply: "Earlier" }, "22222222-0000-4000-8000-000000000000": { now: { t: "x" }, reply: "Training finished: loss 0.12" } } })`);
v = await ev("[...document.querySelectorAll('#menuhosts .doing')].map((n) => n.textContent)"); ok("a step while it works, its reply once done", js(v) === js(["Edit server.py", "Training finished: loss 0.12"]), v);
ok("and the rows don't move", await ev(heights) === h0, [h0, await ev(heights)]); await shot("doing"); await ev("closeMenu()"); await overview(); await pane("claude", { session: SID, claude: "working" });
// Run in…
await ev("[...readLog.querySelectorAll('.codebar button')].find((b) => b.textContent === 'Run in…').click()"); await sleep(50); await ev("__sent.length = 0; [...actionsBody.querySelectorAll('.winrow')].find((b) => b.textContent.includes('sh')).click()"); await sleep(80);
v = await ev("[inputMode(), textEl.value, readerOn(), __sent.filter((m) => ['paste', 'in', 'window'].includes(m.t))]");
ok("Run in… switches window and fills the box, and runs nothing", v[0] === "shell" && v[1] === "./docker/build.sh web:page\ndocker logs page" && !v[2] && v[3].length === 1 && v[3][0].i === 2, v);
await ev("onPane({ win: 1, cmd: 'claude', harness: 'claude', path: '/', app_scroll: true, claude: '', session: '', secret: false })"); ok("a late report about the old window is ignored", await ev("inputMode()") === "shell");
// …and back with the output. The text is what tmux captured for these commands at 50 columns.
const CAPTURED = "me@box:~/lab$ ls\nold\nme@box:~/lab$ echo one\necho two; ls -d docker README.md\none\ntwo\ndocker  README.md\nme@box:~/lab$ cd docker && seq 1 3\n1\n2\n3\nme@box:~/lab/docker$\n";
const output = (text, cmds) => ev(`commandOutput(${js(text)}, ${js(cmds)})`);
v = await output(CAPTURED, ["echo one\necho two; ls -d docker README.md", "cd docker && seq 1 3"]);
ok("the output starts at the first command and ends before the prompt", v === "$ echo one\necho two; ls -d docker README.md\none\ntwo\ndocker  README.md\n$ cd docker && seq 1 3\n1\n2\n3", v);
v = await output("me@box:~$ make\nerr\nme@box:~$ make\nmake\nfine 100%", ["make"]); ok("the latest run counts, and output that looks like it doesn't", v === "$ make\nmake\nfine 100%", v);
v = await output("nothing here", ["make"]); ok("a cleared screen is noticed", v === null, v);
v = await ev(`shortenOutput(${js(Array.from({ length: 1000 }, (_, i) => `line ${i}`).join("\n"))}).split("\\n")`); ok("long output keeps both ends", v.length === 151 && v[0] === "line 0" && v.at(-1) === "line 999" && v[20].includes("850"), v.length);
v = await ev("[errandEl.hidden, errandGo.textContent]"); ok("the shell offers the way back", !v[0] && v[1] === "‹ Back to Claude", v);
await clear(); await type("echo one"); await submit(); v = await ev("errandGo.textContent"); ok("with the output, once something ran", v.includes("with the output"), v); await shot("shell");
await ev("store.set('draft', 'Here:'); __sent.length = 0; errandGo.click()"); await sleep(60); v = await ev("__sent.find((m) => m.t === 'capture')"); ok("it reads the shell first", v?.id > 0, v);
await ev(`__msg({ t: "capture", id: captureSeq, width: 50, text: ${js("me@box:~$ echo one\none\nme@box:~$")}, replies: [] })`); await sleep(60);
v = await ev("[currentWindow('attic'), inputMode(), textEl.value, errandEl.hidden, store.get('errand'), __sent.filter((m) => m.t === 'paste').length]");
ok("then returns and fills the box after your draft, sending nothing", v[0] === 1 && v[1] === "ai" && v[2] === "Here:\n\nI ran this on attic:\n\n```\n$ echo one\none\n```\n" && v[3] && v[4] === null && v[5] === 0, v); await shot("back");
// When things were said
await clear(); await pane("claude", { session: SID, claude: "done" }); await ev(`onRead({ t: "read", s: "${SID}", same: true })`); await ev("toEnd()"); await sleep(60);
const at = (day, h, m) => Math.floor(new Date(2026, 0, day, h, m).getTime() / 1000), clockOf = (t) => ev(`when(${t}).textContent`);
await read(950, [{ k: "u", t: "timed", ts: at(5, 9, 1) }, tool("w1", "Bash", "x"), { ...tool("w2", "Bash", "y"), ts: at(5, 9, 4) }, { k: "a", t: "Timed reply.", ts: at(5, 9, 7) }, { k: "u", t: "next day", ts: at(6, 8, 0) }, { k: "a", t: "Morning.", ts: at(6, 8, 2) }].map((i) => ({ p: 940, ...i })));
v = await ev("[...view.node.children].filter((n) => n.className !== 'newline').slice(-11).map((n) => n.className + '|' + n.textContent)"); const [t1, t4, t7, t8, t82] = [await clockOf(at(5, 9, 1)), await clockOf(at(5, 9, 4)), await clockOf(at(5, 9, 7)), await clockOf(at(6, 8, 0)), await clockOf(at(6, 8, 2))];
const d1 = await ev(`new Date(${at(5, 9, 1)} * 1000).toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" })`), d2 = await ev(`new Date(${at(6, 9, 1)} * 1000).toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" })`);
ok("messages, steps and finished replies say when; a new day gets a line", js(v) === js([`day|${d1}`, "you|timed", `when mine|${t1}`, `steps|2 steps${t4}`, "md|Timed reply.", `replybar|${t7}`, `day|${d2}`, "you|next day", `when mine|${t8}`, "md|Morning.", `replybar open|${t82}`]), v);
await ev("toEnd()"); await sleep(60); await shot("times");
// The top: context and limits
const claude = (pct, tokens) => ({ claude: { updated: now, model: "Opus", effort: "high", tokens, size: 1000000, pct, cost: 1, lines: [0, 0], cache_expires: 0 }, state: "done" });
await ev(`usageUpdate({ updated: ${now}, host: "attic", five_hour: { pct: 42, resets: ${now + 7200} }, seven_day: { pct: 61, resets: ${now + 2e5} } })`);
await ev("__sent.length = 0"); await overview({}, claude(72, 289095)); await ev("renderTop()"); v = await ev("[readTop0(), __sent.filter((m) => m.t === 'context')]".replace("readTop0()", "topEl.innerText.replace(/\\s+/g, ' ').trim()"));
ok("the top names the window and its context, no limits yet, and asks for the parts once", /^garden 72% auto$/.test(v[0]) && v[1].length === 1 && v[1][0].session === SID, v);
const breakdown = { ok: true, total: 278692, overhead: 30614, calls: 10, compactions: 0, series: [], top: [], tools: [], categories: [{ key: "prompt", tokens: 600 }, { key: "reply", tokens: 6651 }, { key: "call", tokens: 44503 }, { key: "result", tokens: 181135 }, { key: "other", tokens: 15190 }], session: { context: { tokens: 289095, used_pct: 72, size: 1000000 } } };
await ev(`onContext(${js({ t: "context", id: 0, host: "attic", session: SID, data: breakdown })})`);
v = await ev("(() => { const w = [...topLine.children].map((i) => i.getBoundingClientRect().width), all = w.reduce((a, b) => a + b, 0); return [topLine.children.length, w.at(-1) / all, topLine.getBoundingClientRect().width, usageEl.hidden]; })()");
ok("the line has the parts' colours and leaves the rest free", v[0] === 7 && Math.abs(v[1] - 0.28) < 0.02 && v[2] === 392 && v[3], v);
v = await ev("(() => { const at = readerEl.scrollTop; readerEl.scrollTop = 0; const r = [readLog.getBoundingClientRect().top, topEl.getBoundingClientRect().bottom]; readerEl.scrollTop = at; return r; })()"); ok("the conversation starts below it", v[0] > v[1], v); await ev("toEnd()"); v = await ev("[readStatus.getBoundingClientRect().bottom, $('dock').getBoundingClientRect().top]"); ok("and ends above the dock", v[0] < v[1], v); await shot("top");
const lowTop = contrast.replace('readerEl.querySelectorAll("*")', 'topEl.querySelectorAll("*")');
for (const [name, pct] of [["latte", 80], ["latte", 95], ["mocha", 80], ["mocha", 95]]) { await ev(`applyTheme("${name}")`); await overview({}, claude(pct, 289095)); await ev("renderTop()"); const low = await ev(lowTop); ok(`the top is readable in ${name} at ${pct}%`, low.length === 0, low); if (pct === 95) await shot(`top-${name}`); }
// The prompt cache
const cached = async (left, extra = {}, state = "done") => {
  const c = claude(72, 332817);
  await overview({}, { state, claude: { ...c.claude, model: "Opus 5.6", cache_expires: left && Math.floor(Date.now() / 1000) + left, ...extra } });
  await ev("renderTop()");
  return ev("[$('topcache').textContent, $('topcache').className]");
};
v = await cached(47 * 60 + 30); ok("a warm cache shows its time left", v[0] === "warm 47 m" && v[1] === "warm", v); await sleep(1600); await shot("warm");
v = await cached(5 * 60 + 30); ok("with a warning near the end", v[0] === "warm 5 m" && v[1] === "warn", v);
v = await cached(-7200); ok("a cold one shows what going on costs", v[0] === "cold ≈$2.66" && v[1] === "cold", v);
for (const name of ["latte", "mocha"]) { await ev(`applyTheme("${name}")`); const low = await ev(lowTop); ok(`cold is readable in ${name}`, low.length === 0, low); }
await shot("cold");
v = [await cached(-60, {}, "working"), await cached(-60, { model: "Something new" }), await cached(0)];
ok("not cold while it works, no price for unknown models, nothing when unknown", v[0][0] === "warm" && v[1][0] === "cold" && v[2][0] === "", v);
await ev(`usageUpdate({ updated: ${now}, host: "attic", five_hour: { pct: 78, resets: ${now + 7200} }, seven_day: { pct: 91, resets: ${now + 2e5} } })`);
await cached(-7200, { pct: 100 }); await shot("limits"); v = await ev("$('topplan').textContent"); ok("the limits show once they matter", v === "5h 78%wk 91%", v);
v = await ev("[$('topcache').getBoundingClientRect().right <= $('topplan').getBoundingClientRect().left, topEl.scrollWidth, $('topname').offsetWidth]"); ok("all of it fits a phone", v[0] && v[1] <= 412 && v[2] > 40, v);
await tap("#topctx"); await sleep(50); v = await ev("[...usageBody.querySelectorAll('.cachehead, .cachehead + .unote')].map((n) => n.textContent)");
ok("the context view compares the two", v[0] === "Cache expired 2 h 0 m ago" && v[1].includes("≈$2.66") && v[1].includes("≈$0.07") && v[1].includes("/clear"), v); await shot("coldctx"); await ev("closeUsage()");
await overview({}, claude(95, 289095)); await ev("renderTop()");
await tap("#topctx"); v = await ev("[usageEl.hidden, usageBody.querySelector('.sheettitle')?.textContent, usageBody.querySelector('.segbar i') !== null]"); ok("one tap shows what fills the context, at once", !v[0] && v[1] === "attic · garden" && v[2], v); await shot("topctx");
await ev("closeUsage()"); await tap("#topplan"); ok("the limits open the usage sheet", await ev("usageView === 'main' && !usageEl.hidden")); await ev("closeUsage()");
await ev("readBtn.click()"); ok("the terminal keeps its full height", await ev("topEl.hidden && screenEl.clientHeight === termEl.clientHeight")); await ev("readBtn.click()");
await overview(); await pane("claude", { session: SID, claude: "done" });
// ---------------------------------------------------------------------------
// Glass: focus while reading, quick replies, dictation, Claude's questions
// ---------------------------------------------------------------------------
await overview({}, { state: "done" }); await pane("claude", { session: SID, claude: "done" }); await clear(); await ev("document.activeElement.blur()");
await ev(`onRead({ t: "read", s: "${SID}", same: true })`); await ev("toEnd()"); await sleep(60);
const swipeUp = async (dy) => { await touch("touchStart", [200, 450]); for (let i = 1; i <= 8; i++) { await touch("touchMove", [200, 450 - dy * i / 8]); await sleep(16); } await touch("touchEnd"); await sleep(350); };
const bars = () => ev("[document.body.classList.contains('fold'), topEl.getBoundingClientRect().bottom <= 0, accessoryEl.offsetHeight, atEnd()]");
await ev("byHand = false; readerEl.scrollTop = 100"); await sleep(80); v = await bars(); ok("the bars stay when the page itself scrolls", !v[0] && !v[1], v);
const room = await ev("[readerEl.scrollHeight, term.rows]");
await swipeUp(200); v = await bars(); ok("reading on puts them away", v[0] && v[1] && v[2] === 0 && !v[3], v); await shot("focus");
v = await ev("[readerEl.scrollHeight, term.rows]"); ok("without moving the text or resizing the terminal", js(v) === js(room), [room, v]);
await pane("claude", { session: SID, claude: "working" }); v = await bars(); ok("news about Claude doesn't bring them back", v[0], v); await pane("claude", { session: SID, claude: "done" });
await swipeUp(-60); v = await bars(); ok("scrolling back does", !v[0] && !v[1] && v[2] === 44, v);
await swipeUp(150); await ev("byHand = true; readerEl.scrollTop = readerEl.scrollHeight"); await sleep(350); v = await bars(); ok("and so does the end", !v[0] && v[2] === 44 && v[3], v);
// Quick replies
const chips = () => ev("[...chipsEl.children].map((b) => b.textContent).join(' ')");
await read(960, [{ k: "a", t: "It's fixed.\n\nWant me to commit it and push to main?", p: 950 }]); await sleep(60); await shot("chips");
v = [await chips(), await ev("[keysEl.hidden, chipsEl.hidden, readLog.querySelector('.lastq')?.textContent]")]; ok("a closing question stands out and offers Yes and No; no raw keys", v[0] === "Yes No /clear /" && v[1][0] && !v[1][1] && v[1][2].startsWith("Want me"), v);
await ev("__sent.length = 0; chipsEl.children[0].click()"); v = await ev(`[textEl.value, ${sent}.length]`); ok("Yes only fills the box", v[0] === "Yes" && v[1] === 0, v);
for (const name of ["latte", "mocha"]) { await ev(`applyTheme("${name}")`); const low = await ev(contrast.replace('readerEl.querySelectorAll("*")', '$("dock").querySelectorAll("*:not(option)")')); ok(`the dock is readable in ${name}`, low.length === 0, low); }
await clear(); await ev("document.activeElement.blur()"); await read(970, [{ k: "u", t: "yes", p: 960 }, { k: "a", t: "Done.", p: 965 }]); ok("no question, no Yes and No", await chips() === "/clear /", await chips());
await ev("readBtn.click()"); await sleep(50); v = await ev("[keysEl.hidden, chipsEl.hidden, document.body.classList.contains('glass')]"); ok("the terminal has its keys", !v[0] && v[1] && !v[2], v); await shot("terminal-dock"); await ev("readBtn.click()"); await sleep(50);
// Stop and permissions
await pane("claude", { session: SID, claude: "working" }); await sleep(50); await shot("working"); await ev("__sent.length = 0; stopBtn.click()"); v = await ev(sent); ok("stop sends Esc", v.length === 1 && v[0].d === "\x1b", v);
await ev("__sent.length = 0; modeBtn.click()"); await sleep(50); v = await ev("[actionsEl.hidden, __sent.length]"); ok("a tap on the permissions explains, and changes nothing yet", !v[0] && v[1] === 0, v); await ev("closeActions()");
await pane("claude", { session: SID, claude: "done" });
// Everything sent from here is for the main agent, and you hear when it didn't get there
await clear(); await ev("__sent.length = 0"); await type("/compact"); await submit(); v = await ev(sent); ok("a message from the reading view is for the main agent", v.length === 1 && v[0].d === "/compact" && v[0].main > 0, v);
await ev("__msg({ t: 'said', id: saidSeq, ok: true, left: 'alpha' })"); await sleep(50); v = await ev("[toastEl.textContent, readLog.querySelectorAll('.sending').length]"); ok("it says if a subagent was open", v[0].includes("main agent") && v[0].includes("alpha") && v[1] === 1, v);
await read(975, [{ k: "cmd", t: "/compact", p: 971 }]); await type("hello there"); await submit(); await ev("__msg({ t: 'said', id: saidSeq, ok: false, error: 'Claude is showing something else' })"); await sleep(50);
v = await ev("[textEl.value, readLog.querySelectorAll('.sending').length, document.querySelector('.banner').textContent]"); ok("one that didn't go out is back in the box, with the reason", v[0] === "hello there" && v[1] === 0 && v[2].includes("something else"), v); await ev("say('')"); await clear();
await out("\x1b[2J\x1b[H✽ Digging… (3s · ↓ 9 tokens)\r\n─────────────── @alpha ─\r\n❯ \r\n────────────────────\r\n  ⏵⏵ auto mode on"); v = await ev("tuiStatus()"); ok("a subagent's progress isn't shown as Claude's", v.doing === "" && v.mode === "auto mode", v);
await ev("readBtn.click()"); await ev("__sent.length = 0"); await type("to the subagent"); await submit(); v = await ev(sent); ok("the terminal sends to whatever it shows", v.length === 1 && v[0].main === undefined, v); await ev("readBtn.click()"); await sleep(50);
// A long text
await clear(); await type("A long message with quite a few words in it. ".repeat(40)); await sleep(80); await shot("long-text");
v = await ev("[textEl.scrollHeight > textEl.clientHeight, textEl.getBoundingClientRect().bottom, $('attach').getBoundingClientRect().top, micEl.getBoundingClientRect().top, $('send').getBoundingClientRect().top]"); ok("a long text scrolls above the buttons, not under them", v[0] && v.slice(2).every((y) => y >= v[1] - 1), v);
await clear(); await type("Three lines of text, not long enough to get the full width at all"); await sleep(50); v = await ev("[parseFloat(getComputedStyle(textEl).paddingRight), textEl.getBoundingClientRect().right - $('attach').getBoundingClientRect().left]"); ok("and a shorter one stays left of them", v[0] >= v[1], v);
// Dictation
await clear(); await ev("document.activeElement.blur()"); await ev("micEl.click()"); for (let i = 0; i < 40 && !await ev("rec && $('rectime').textContent !== '0:00'"); i++) await sleep(150); await shot("recording");
v = await ev("[recEl.hidden, textEl.offsetHeight, $('rectime').textContent, [...waveEl.children].some((b) => b.style.transform !== 'scaleY(0.06)'), __errors.length]"); ok("the recorder takes the box's place, with time and level", !v[0] && v[1] === 0 && /^0:0[1-6]$/.test(v[2]) && v[3] && v[4] === 0, [v, await ev("__errors")]);
await ev("$('recdone').click()"); for (let i = 0; i < 40 && !await ev("recEl.hidden"); i++) await sleep(100); await shot("dictated"); v = await ev("[recEl.hidden, textEl.value, $('dictated').hidden, composeEl.classList.contains('tall'), textEl.offsetWidth]"); ok("what you said waits in a full-width box to be checked", v[0] && v[1] === SPOKEN && !v[2] && v[3] && v[4] > 370, v);
await clear(); ok("the reminder goes with the text", await ev("$('dictated').hidden")); await ev("document.activeElement.blur()");
await ev("micEl.click()"); await sleep(500); await ev("$('reccancel').click()"); await sleep(400); v = await ev("[recEl.hidden, textEl.value, rec]"); ok("Cancel leaves nothing", v[0] && v[1] === "" && v[2] === null, v);
await ev("micEl.click(); $('reccancel').click()"); await sleep(500); v = await ev("[recEl.hidden, rec]"); ok("even before the microphone is on", v[0] && v[1] === null, v);
// Questions
const QS = [{ h: "Place", q: "Where should the photo backup go?", m: false, pv: false, o: [["Second disk (Recommended)", "Fast to restore."], ["Cloud storage", "Safe from fire and theft."], ["Both", "Disk nightly, cloud weekly."]] },
  { h: "Folders", q: "Which folders should it include?", m: true, pv: false, o: [["Originals", "310 GB"], ["Edits", "42 GB"], ["Thumbnails", ""]] },
  { h: "Keep", q: "How long should old copies stay?", m: false, pv: false, o: [["One month", "Smallest."], ["One year", ""]] }];
const manyDialog = { sig: "q1", title: "Ask  Place   Folders   Keep   Submit", text: QS[0].q, ask: true, many: true, options: QS[0].o.map(([label, sub], i) => ({ key: String(i + 1), label, sub })) };
const question = async (o, id, qs, dialog = manyDialog) => { await read(o, [{ k: "ask", id, qs, p: o - 5 }]); await overview({}, { state: "question", since: now - o, dialog }); await pane("claude", { session: SID, claude: "question" }); await sleep(450); };
const card = () => ev("[readAsk.hidden, readAsk.querySelector('.qhead')?.textContent, readAsk.querySelector('h3')?.textContent, [...readAsk.querySelectorAll('.qopt')].map((b) => b.getAttribute('aria-pressed')).join(), readAsk.querySelector('.qnext')?.textContent]");
const pick = async (n) => { await ev(`readAsk.querySelectorAll('.qopt')[${n}].click()`); await sleep(50); };
const next = async () => { await ev("readAsk.querySelector('.qnext').click()"); await sleep(420); };
await question(1000, "a1", QS); await shot("question");
v = await card(); ok("Claude's questions show one at a time", !v[0] && v[1] === "Place1 of 3" && v[2] === QS[0].q && v[3] === "false,false,false" && v[4] == null, v);
v = await ev("[readAsk.querySelector('em').textContent, readAsk.textContent.includes('Recommended'), textEl.placeholder, chipsEl.textContent]"); ok("the suggested choice is marked, and the box takes your own words", v[0] === "Suggested" && !v[1] && v[2] === "Or say it your way…" && v[3] === "Asking you", v);
for (const name of ["latte", "mocha"]) { await ev(`applyTheme("${name}")`); const low = await ev(contrast); ok(`questions are readable in ${name}`, low.length === 0, low); }
await ev("__sent.length = 0"); await pick(0); await sleep(700); v = await card(); ok("a tap picks and goes on", v[1] === "Folders2 of 3" && v[4] === "Pick one or more", v);
await pick(0); await pick(2); await pick(0); v = await card(); ok("several can be ticked, and unticked", v[3] === "false,false,true" && v[4] === "Next", v);
await type("Albums,\ntoo"); await submit(); v = [await card(), await ev(`[textEl.value, ${sent}.length]`)]; ok("your own words become an answer, not a message", v[0][3] === "false,false,true,true" && v[1][0] === "" && v[1][1] === 0, v); await shot("ticks");
await next(); await type("Until I say so"); await submit(); await sleep(420); await shot("review"); v = await ev("[...readAsk.querySelectorAll('.qsum')].map((b) => b.textContent)"); ok("then you see all of them", js(v) === js(["PlaceSecond disk", "FoldersThumbnails, Albums, too", "KeepUntil I say so"]), v);
for (const name of ["latte", "mocha"]) { await ev(`applyTheme("${name}")`); const low = await ev(contrast); ok(`the answers are readable in ${name}`, low.length === 0, low); }
await type("oops"); await submit(); v = await ev(`[textEl.value, ${sent}.length]`); ok("nothing typed now slips through to Claude", v[0] === "oops" && v[1] === 0, v); await clear();
await ev("readAsk.querySelectorAll('.qsum')[0].click()"); await sleep(420); await pick(1); await sleep(700); await next(); await next();
v = await ev("[readAsk.querySelector('.qsum').textContent, __sent.filter((m) => m.t === 'action').length]"); ok("a tap changes one, and nothing has been sent", v[0] === "PlaceCloud storage" && v[1] === 0, v);
await next(); v = await ev("[__sent.filter((m) => m.t === 'action'), readAsk.querySelector('.qnext').disabled]");
ok("Send answers sends them all at once", v[0].length === 1 && v[1] && js([v[0][0].op, v[0][0].pane, v[0][0].s, v[0][0].ask, v[0][0].answers]) === js(["answers", "%1", SID, "a1", [{ p: [1], own: "" }, { p: [2], own: "Albums, too" }, { p: [], own: "Until I say so" }]]), v);
await ev("__msg({ t: 'action', id: actionSeq, op: 'answers', ok: false, error: 'gone' })"); await sleep(50); v = await ev("[readAsk.hidden, readAsk.querySelector('.qnext').disabled, readAsk.querySelector('.askmore').textContent]"); ok("if that fails they're still there, with the terminal as a way out", !v[0] && !v[1] && v[2].includes("terminal"), v);
await next(); await ev("__msg({ t: 'action', id: actionSeq, op: 'answers', ok: true })"); await sleep(50); ok("sent, the card goes", await ev("readAsk.hidden && !askStarted()"));
await ev("onOverview(overview)"); await sleep(50); ok("and stays away while the state lags", await ev("readAsk.hidden && textEl.placeholder === 'Message…'"));
await read(1010, [{ k: "asked", p: 1002 }, { k: "qa", q: QS[0].q, a: "Cloud storage", p: 1002 }]); await question(1020, "a2", [QS[2]], { ...manyDialog, sig: "q2", many: false, title: "Ask · Keep" });
v = await card(); ok("a single question waits for Send", v[1] === "Keep" && v[4] === "Pick one", v); await pick(1); await sleep(400); v = [await card(), await ev("__sent.filter((m) => m.ask === 'a2').length")]; ok("after you've picked", v[0][3] === "false,true" && v[0][4] === "Send answer" && v[1] === 0, v);
await read(1030, [{ k: "asked", p: 1021 }]); ok("answered in the terminal, it goes", await ev("readAsk.hidden"));
await question(1040, "a3", [{ ...QS[2], pv: true }], { ...manyDialog, sig: "q3" }); v = await ev("readAsk.textContent"); ok("one with previews points to the terminal", v.includes("needs the terminal"), v);
await read(1050, [{ k: "err", id: "a3", p: 1041 }]); ok("one you turned down is over", await ev("view.ask === null"));
await overview({ state: "question", dialog: { ...manyDialog, sig: "q4" } }, { state: "done" }); await pane("claude", { session: SID, claude: "done" }); await sleep(100); await shot("question-card");
v = await ev("[cardEl.hidden, [...cardEl.querySelectorAll('.askopts button')].map((b) => b.textContent).join()]"); ok("several questions elsewhere offer to go and answer", !v[0] && v[1] === "Answer", v);
await overview();
await clear(); await ev("expectWin = null"); await pane("bash", { win: 2 });
await overview({ state: "question", msg: "Where should it go?", session: "22222222-0000-4000-8000-000000000000" }, { ...claude(72, 332817), age: 400 }); await ev("openMenu()"); await shot("menu");
v = await ev("[...$('menuhosts').children].map((n) => n.matches('h3') ? '# ' + n.textContent : (n.querySelector('.winname') || n.querySelector('.hosthead')).textContent)");
ok("sessions are listed by what they need, then shells and machines", js(v) === js(["# Needs you", "train", "# Quiet", "garden", "# Shells", "sh", "# Machines", "attic", "barn-linux", "cellar"]), v);
for (const name of ["latte", "mocha"]) { await ev(`applyTheme("${name}")`); const low = await ev(contrast.replace('readerEl.querySelectorAll("*")', '$("menuhosts").querySelectorAll("*")')); ok(`the menu is readable in ${name}`, low.length === 0, low); }
await shot("menu-mocha"); await overview({ state: "working" }, claude(72, 332817)); await ev("__sent.length = 0; $('menuhosts').querySelector('.winrow').click()"); ok("a tap just after the list changed goes nowhere", await ev("!menuEl.hidden && __sent.filter((m) => m.t === 'window').length === 0"));
await sleep(500); await ev("[...$('menuhosts').querySelectorAll('.winrow')].find((b) => b.textContent.includes('garden')).click()"); v = await ev("[menuEl.hidden, currentWindow('attic')]"); ok("and works after", v[0] && v[1] === 1, v);
await ev("expectWin = null"); await pane("bash", { win: 2 });
v = await ev("__errors"); ok("no errors on the page", v.length === 0, v);

// ---------------------------------------------------------------------------
// Names: the folder and what the session is about
// ---------------------------------------------------------------------------
{
  const c = (i, name, topic, extra = {}) => win(i, name, "claude", { session: `${i}`.repeat(8) + "-0000-4000-8000-000000000000", state: "done", topic, path: `/home/x/${name}`, claude: { tokens: 90000, limit: 300000, cost: 1, lines: [0, 0] }, ...extra });
  const send = (attic, barn) => ev(`onOverview(${js({ attic: { ok: true, web_window: 1, windows: attic }, "barn-linux": { ok: true, web_window: 1, windows: barn }, cellar: { ok: true, windows: [] } })})`);
  const attic = [c(1, "garden", "Watering timer reset bug", { state: "working" }), win(2, "garden", "bash", { path: "/home/x/garden" })];
  const barn = [c(1, "paint-box-ui", "Low-power sensor firmware"), c(2, "Tide-Pool-Atlas", "New hire onboarding", { state: "working" }), c(3, "solver", "Sparse matrix throughput profiling on solver"), win(4, "Tide-Pool-Atlas", "bash", { path: "/home/x/Tide-Pool-Atlas" }), win(5, "Tide-Pool-Atlas", "bash", { path: "/home/x/Tide-Pool-Atlas" }), c(6, "notebook", "Reading list from the last term")];
  await send(attic, barn); await pane("claude", { session: attic[0].session, claude: "working" }); await sleep(60);
  v = await ev("[$('topname').textContent, $('topname').scrollWidth >= $('topname').clientWidth]"); ok("the top bar has the folder and the topic", v[0] === "gardenWatering timer reset bug", v); await shot("names-top");
  await ev("openMenu()"); await sleep(80); await shot("names-menu");
  v = await ev("[...$('menuhosts').querySelectorAll('.winrow')].map((b) => [b.querySelector('.winname').textContent, b.querySelector('.wintopic')?.textContent || ''].join('|')).sort()");
  ok("sessions show their topic, and only shells that look the same a number", js(v) === js(["4:Tide-Pool-Atlas|", "5:Tide-Pool-Atlas|", "Tide-Pool-Atlas|New hire onboarding", "notebook|Reading list from the last term", "garden|", "garden|Watering timer reset bug", "paint-box-ui|Low-power sensor firmware", "solver|Sparse matrix throughput profiling on solver"].sort()), v);
  v = await ev("[...$('menuhosts').querySelectorAll('.wintopic')].map((n) => n.clientWidth)"); ok("with room to read it", Math.min(...v) >= 90, v);
  await ev("windowActions('barn-linux', overview['barn-linux'].windows[2], overview['barn-linux'].windows)"); await sleep(60); v = await ev("actionsBody.textContent"); ok("holding one shows the topic and the whole folder", v.includes("barn · solver") && v.includes("Sparse matrix throughput profiling on solver") && v.includes("/solver"), v); await shot("names-hold"); await ev("closeActions(); closeMenu()");
  await send([...attic, c(3, "garden", "Watering timer reset bug"), c(4, "garden", "Something else")], []); v = await ev("[1, 3, 4].map((i) => { const w = overview.attic.windows.find((x) => x.index === i); return [winName('attic', w), winName('attic', w, true)].join(); })");
  ok("a number where the name alone, or name and topic, are the same", js(v) === js(["1:garden,1:garden", "3:garden,3:garden", "4:garden,garden"]), v);
  await overview();
}

// ---------------------------------------------------------------------------
// The duck: one pose per kind of step, only while Claude works
// ---------------------------------------------------------------------------
{
  const DUCK = "33333333-0000-4000-8000-000000000000", at = Math.floor(Date.now() / 1000);
  const act = () => ev("(renderStatus(), [duckEl.dataset.act, Number(duckEl.dataset.kids)])");
  let o = 100;
  const say = (items, first = false) => ev(`onRead(${js({ t: "read", s: DUCK, o: (o += 10), first, items })})`);
  const state = async (claude) => { await pane("claude", { session: DUCK, claude }); await sleep(30); };
  await clear(); await overview(); await out("\x1b[2J\x1b[H\r\n✽ Paddling… (3s)\r\n"); await state("working"); await say([{ k: "u", t: "go", ts: at }], true); await ev("toEnd()");
  v = await act(); ok("the duck thinks before the first step", v[0] === "think", v);
  const seen = [];
  for (const [n, name] of ["Read", "Bash", "Edit", "WebSearch", "mcp__arxiv__search_papers", "Agent", "Agent"].entries()) { await say([{ k: "tool", id: `d${n}`, n: name, s: "x" }]); seen.push((await act()).join(":")); }
  ok("each kind of step has its pose, and each agent a duckling", seen.join() === "look:0,build:0,write:0,surf:0,look:0,flock:1,flock:2", seen);
  await say([{ k: "err", id: "d6" }]); v = await act(); ok("a failed step shows", v[0] === "oops", v); await ev("duckIs.oops = 0");
  await out("\x1b[2J\x1b[H\r\n✽ Compacting conversation… (3s)\r\n"); v = await act(); ok("compacting squeezes it", v[0] === "squash", v);
  await out("\x1b[2J\x1b[H\r\n✽ Paddling… (9s)\r\n"); await state("approve"); v = await act(); ok("it asks when Claude asks", v[0] === "ask", v);
  await state("working"); await say([{ k: "a", t: "Done.", ts: at }]); await state("done"); v = await act(); ok("it's glad when the work is done", v[0] === "cheer", v);
  await ev("duckIs.cheer = 0"); v = await act(); ok("then floats", v[0] === "float", v);
  await type("one more"); v = await act(); ok("and listens while you write", v[0] === "listen", v); await clear();
  await ev("duckIs.awake = 0"); v = await act(); ok("left alone, it sleeps", v[0] === "sleep", v);
  await ev("__sent.length = 0"); await tap("#duck"); v = [await act(), await ev(`${sent}.length`), await ev("duckEl.classList.contains('squeak')")]; ok("a squeeze wakes it and sends nothing", v[0][0] === "float" && v[1] === 0 && v[2], v);
  await state("working"); await ev("stopBtn.click()"); await state("done"); v = await act(); ok("stopped by you, it doesn't cheer", v[0] === "float", v);
  // It costs no reading space, and nothing it holds covers any text, at two phone sizes.
  await say([{ k: "tool", id: "d9", n: "Bash", s: "A step with a long name that wouldn't fit next to the duck on any phone" }]);
  for (const width of [412, 360]) {
    await cdp("Emulation.setDeviceMetricsOverride", { width, height: 860, deviceScaleFactor: 2, mobile: true }); await sleep(120);
    for (const [s, slow] of [["working", false], ["working", true], ["done", false]]) {
      await ev(`view.turn.steps.at(-1).ts = thereNow() - ${slow ? 90 : 1}`); await state(s); await ev("renderStatus(), toEnd()");
      v = await ev(`(() => { const box = (n) => n.getBoundingClientRect(), t = box(trailText), b = box(trailBars), last = box([...readLog.querySelectorAll("#readlog > div > *")].at(-1));
        return [readStatus.offsetHeight, trailEl.classList.contains("slow"), Math.round(t.height), t.top - last.bottom, box(readStatus).bottom + 23 - Math.max(t.bottom, b.bottom), trailEl.scrollWidth - trailEl.clientWidth]; })()`);
      ok(`the row stays 40 px and what's in it stays in the gaps (${width} px, ${s}${slow ? ", slow" : ""})`, v[0] === 40 && v[1] === slow && (!slow || v[2] === 38) && v[3] >= 0 && v[4] >= 4 && v[5] <= 0, v);
    }
    await state("working"); await ev("renderStatus(), toEnd()"); await sleep(400);
    v = await ev(`(async () => {
      const box = (n) => n.getBoundingClientRect(), bad = [], act = duckEl.dataset.act;
      const above = box([...readStatus.parentNode.querySelectorAll("#readlog > div > *")].at(-1)).bottom, text = Math.min(...[...readStatus.querySelectorAll("#trail, button:not(#duck)")].filter((n) => n.offsetParent).map((n) => box(n).left));
      for (const a of ["float", "listen", "think", "look", "build", "write", "surf", "flock", "ask", "oops", "squash", "cheer", "sleep"]) {
        duckEl.dataset.act = a; duckEl.dataset.kids = a === "flock" ? 3 : 0;
        for (let i = 0; i < 6; i++) {
          await new Promise((r) => setTimeout(r, 90));
          for (const n of duckEl.querySelectorAll("path, circle, ellipse, rect")) {
            if (n.closest("defs")) continue;
            let seen = 1; for (let p = n; p !== duckEl; p = p.parentNode) seen *= getComputedStyle(p).opacity;
            const r = box(n); if (seen > 0.05 && (r.top < above || r.right > text + 1 || r.left < 0)) bad.push([a, n.closest("[class]").getAttribute("class"), Math.round(r.top - above), Math.round(text - r.right)]);
          }
        }
      }
      duckEl.dataset.act = act; duckEl.dataset.kids = 0;
      return [...new Map(bad.map((b) => [b[0] + b[1], b])).values()]; })()`);
    ok(`nor does any pose cover text (${width} px)`, v.length === 0, v); await shot(`duck-${width}`);
  }
  await cdp("Emulation.setDeviceMetricsOverride", { width: 412, height: 860, deviceScaleFactor: 2, mobile: true }); await sleep(80);
  await ev("$('duckmode').click()"); v = await ev("[getComputedStyle(duckEl).display, store.get('duck'), getComputedStyle(readLog.querySelector('.steps'), '::before').content]"); ok("Settings puts it away", v[0] === "none" && v[1] === false && v[2].includes("›"), v);
  await ev("$('duckmode').click()"); ok("and brings it back", await ev("getComputedStyle(duckEl).display") === "block");
  v = await ev("__errors"); ok("no errors from the duck", v.length === 0, v);
}

// ---------------------------------------------------------------------------
// The trail: the steps since your last message
// ---------------------------------------------------------------------------
{
  const T = "44444444-0000-4000-8000-000000000000", FAST = 500, base = Math.floor(Date.now() / 1000) + FAST;  // the machine's clock is ahead
  let o = 100;
  const say = (items, first = false) => ev(`onRead(${js({ t: "read", s: T, o: (o += 10), first, items, now: "NOW" }).replace('"NOW"', `Date.now() / 1000 + ${FAST}`)})`);
  const state = async (claude) => { await pane("claude", { session: T, claude }); await sleep(30); };
  const trail = () => ev("(renderStatus(), [trailText.textContent, ...[...trailBars.children].map((n) => n.className.replace('bar ', ''))])");
  const step = (id, n, s, ts, e) => ({ k: "tool", id, n, s, ts, ...(e ? { e } : {}) });
  await out("\x1b[2J\x1b[H\r\n✽ Paddling… (3s)\r\n────────────\r\n❯ \r\n────────────\r\n  ⏵⏵ auto mode on"); await clear(); await overview(); await state("working");
  await say([{ k: "u", t: "before", ts: base - 900 }, step("x", "Bash", "old", base - 890, base - 880), { k: "u", t: "go", ts: base - 60 }], true);
  v = await trail(); ok("readable before there's anything to tap", await ev("getComputedStyle(trailEl).opacity") === "1"); ok("it starts over with your message, on the machine's clock", /^1:0\dthinking$/.test(v[0]) && v.length === 1, v);
  await say([step("a", "Read", "log", base - 50, base - 48), step("b", "Bash", "Restart it", base - 40), { k: "err", id: "b", ts: base - 30 }, { k: "a", t: "Hm.", ts: base - 29 }, step("c", "Edit", "b.sh", base - 1)]);
  v = await trail(); ok("a bar for each step by kind, through messages in between; quick ones aren't named", js(v.slice(1)) === js(["look", "bad", "write now"]) && /^1:0\dstep 3$/.test(v[0]), v);
  v = await ev("[...trailBars.children].map((n) => n.offsetWidth)"); ok("longer steps are longer", v[1] > v[0], v);
  await say([{ k: "end", id: "c", ts: base }, step("d", "Bash", "Run the backup once with the thumbnails left out", base - 20)]);
  v = await trail(); ok("one that takes a while says what it is", /^2\ds · Run the backup once with the thumbnails left out$/.test(v[0]) && v[4] === "build now", v); await ev("toEnd()"); await shot("trail-slow");
  await say([{ k: "end", id: "d", ts: base - 1 }]); v = await trail(); ok("and no longer, once it's over", /step 4$/.test(v[0]) && v[4] === "build", v);
  v = await ev("(view.turn.steps.at(-1).end = thereNow() - 10, view.group.steps.at(-1).end = thereNow() - 10, duckIs.oops = 0, renderStatus(), duckEl.dataset.act)"); ok("the duck thinks when no step is going on", v === "think", v);
  await state("approve"); v = await trail(); ok("it says when Claude waits for you", v[0] === "Waiting for you", v);
  await state("working"); await say([{ k: "a", t: "Done.", ts: base + 14 }]); await state("done"); v = await trail(); ok("then sums up, and the time stands still", v[0] === "1:144 steps, 1 failed" && v.length === 5, v); await ev("toEnd()"); await shot("trail-done");
  await ev("trailEl.click()"); await sleep(80); v = await ev("[...actionsBody.querySelectorAll('.steprow')].map((n) => [n.querySelector('.bar').className, n.querySelector('.took')?.textContent].join())"); ok("a tap lists the steps with their times", v.length === 4 && v[0] === "bar look,2s" && v[1] === "bar bad,10s", v); await shot("trail-sheet"); await ev("closeActions()");
  await say(Array.from({ length: 60 }, (_, n) => step(`m${n}`, "Read", "x", base + n, base + n + 1))); await state("working"); v = await ev("(renderStatus(), [trailBars.childElementCount, trailBars.classList.contains('cut'), trailBars.scrollWidth <= trailBars.clientWidth, trailText.textContent])");
  ok("a long turn shows the newest that fit", v[0] > 10 && v[0] < 60 && v[1] && v[2] && v[3].endsWith("step 64"), v); await ev("toEnd()"); await shot("trail-long");
  await out("\x1b[2J\x1b[H\r\n✽ Compacting conversation… (3s)\r\n"); v = await trail(); ok("it says when it makes room", v[0].startsWith("Making room"), v);
  await state("done"); await clear(); await type("next"); await submit(); v = await trail(); ok("sending clears the last one", v.length === 1 && v[0] === "", v);
  v = await ev("__errors"); ok("no errors from the trail", v.length === 0, v);
}

// The app was closed meanwhile: everything since then is asked for at once, not only the last part
await overview(); await pane("claude", { session: SID, claude: "done" }); await ev("closeActions(); readerWanted = true; readerPeek = false");
await ev(`store.set("seen", { ...store.get("seen", {}), "${SID}": { o: 77, at: Date.now() } }); viewCache.clear(); view = null; readBusy = 0; __sent.length = 0; updateReader()`); await sleep(50);
v = await ev("__sent.filter((m) => m.t === 'read')"); ok("a fresh start asks for all that's new", v[0]?.o === -1 && v[0].m === 77, v);
await read(520, [{ k: "a", t: "Before.", p: 60 }, { k: "a", t: para("First new one."), p: 80 }, { k: "a", t: "Last one.", p: 500 }], { first: true, more: true, back: 9e6 });
v = [await line(), await ev("[atEnd(), view.back]")]; ok("and opens at the first new message", v[0]?.[0] === "Before." && v[0][1].startsWith("First new") && !v[1][0] && v[1][1] === 9e6, v);
await ev("readBusy = 0; __sent.length = 0; readNow()"); v = await ev("__sent.find((m) => m.t === 'read')"); ok("after that only what's added", v?.o === 520 && !("m" in v), v);
await ev("toEnd()"); await sleep(60);
// ---------------------------------------------------------------------------
// Service worker and login
// ---------------------------------------------------------------------------
await ev("navigator.serviceWorker.ready.then(() => true)");
await load("/?host=attic&win=2"); ok("the second visit only asks for the machines", js(requests) === '["/api/hosts"]', requests);
v = await ev("[__socks[0].url, location.search]"); ok("a notification opens its window", v[0].includes("win=2") && v[1] === "", v);


// ---- what depends on the server's settings and on the machine
const prefix = await ev("SECTIONS && parseKeys('<Prefix>[<PgUp>')");
await ev(`onOverview(${js({ attic: { ok: true, web_window: 1, prefix: "\x02", windows: [win(1, "a", "bash"), win(2, "b", "bash"), win(5, "c", "bash")] }, "barn-linux": { ok: true, windows: [] }, cellar: { ok: true, windows: [] } })})`);
await out("ready"); await ev("window.__shortcuts = shortcuts; shortcuts = { ...shortcuts, all: [{ label: 'up', kind: 'send', data: parseKeys('<Prefix>[<PgUp>') }] }; renderKeys(); keysAt = 0; __sent.length = 0; [...keysEl.children].at(-1).click()");
v = await ev("__sent.filter((m) => m.t === 'in')"); ok("a shortcut uses the machine's own prefix", v[0]?.d === "\x02[\x1b[5~" && prefix.length === 6, v);
await ev("shortcuts = __shortcuts; renderKeys(); __sent.length = 0; turnPage(false)"); v = await ev("[__sent.findLast((m) => m.t === 'window')?.i, currentWindow('attic')]"); ok("a swipe goes round to the last window, by number", js(v) === "[5,5]", v);
v = await ev("['/home/x', '/home/x/a', '/Users/x/a', '/root/a', '/home', '/rooted'].map(tidyPath)"); ok("home is ~ everywhere", js(v) === js(["~", "~/a", "~/a", "~/a", "/home", "/rooted"]), v);
v = await ev("hosts.map(hostColour)"); ok("machines get a colour in order, or yours", js(v) === js(await ev("[theme().css.blue, theme().css.green, theme().kind === 'light' ? '#975725' : '#d9a77c']")), v);
v = await ev(`(() => { const c = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255), l = (h) => c(h).reduce((a, x, i) => a + [0.2126, 0.7152, 0.0722][i] * (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4), 0);
  return Object.values(THEMES).flatMap((t) => HOST_COLOURS.map((n) => { const [a, b] = [l(t.css[n] || t.xterm[n]), l(t.css.crust)].sort(); return (b + 0.05) / (a + 0.05); })); })()`); ok("all of them readable on the page, in both themes", v.length === 12 && Math.min(...v) >= 4.5, v);
v = await ev("[micEl.hidden, $('themenote').hidden, $('logoutrow').hidden]"); ok("with a speech service and theme switching", js(v) === "[false,false,true]", v);
await ev("window.__settings = settings; settings = { logout: true }; applySettings(); __sent.length = 0; pickTheme('latte')"); v = await ev("[micEl.hidden, $('themenote').hidden, $('logoutrow').hidden, themeName, __sent.length]"); ok("and without: no microphone, and a theme is this page's alone", js(v) === js([true, true, false, "latte", 0]), v);
await shot("nomic"); await ev("$('logout').click()"); await sleep(900); v = await ev("location.search + document.body.innerText"); ok("logging out starts again at the login", requests.includes("/logout") && requests.includes("/?login=1"), [requests, v]);
await ev("store.set('theme', 'mocha')"); await load("/?host=attic&win=2");
// ---- notifications: the browser's part of a subscription is made up, the rest is real
// (headless Chromium can't show any, so sw.js runs here for that)
const worker = { on: {}, shown: [], open: [], opened: [] };
vm.runInNewContext(fs.readFileSync(path.join(APP, "sw.js"), "utf8").replace("__FILES__", "[]"), { URLSearchParams, URL, location: { origin: ORIGIN }, self: {
  addEventListener: (name, f) => { worker.on[name] = f; },
  registration: { showNotification: async (title, o) => { worker.shown = [...worker.shown.filter((n) => n.tag !== o.tag), { title, ...o }]; } },
  clients: { matchAll: async () => worker.open, openWindow: async (url) => { worker.opened.push(url); } } } });
const fire = async (name, e) => { let done; worker.on[name]({ ...e, waitUntil: (p) => { done = p; } }); await done; };
const push = (m) => fire("push", { data: { json: () => JSON.parse(m) } });
await ev(`(() => { let sub = null; window.__asked = 0;
  Object.defineProperty(Notification, "permission", { configurable: true, get: () => window.__perm || "default" });
  Notification.requestPermission = async () => { __asked++; return window.__perm = window.__answer || "granted"; };
  Object.defineProperty(ServiceWorkerRegistration.prototype, "pushManager", { configurable: true, get: () => ({ getSubscription: async () => sub,
    subscribe: async (o) => { if (window.__broken) throw new DOMException("push service error", "AbortError"); return sub = { endpoint: "https://push.example.net/1", options: { applicationServerKey: o.applicationServerKey.buffer }, toJSON() { return { endpoint: this.endpoint, keys: {} }; }, unsubscribe: async () => { sub = null; } }; } }) });
  window.__notes = []; ServiceWorkerRegistration.prototype.getNotifications = async () => __notes.map((data) => ({ data, close() { __notes = __notes.filter((n) => n !== data); } }));
  clearTimeout(pushTimer); showPush(); })()`);
await ev("$('settings').click()"); await ev("window.__answer = 'denied'; pushBtn.click()"); await sleep(150); v = await ev("[pushBtn.textContent, pushNote.textContent]"); ok("not allowed: it stays off and says where to change it", v[0] === "off" && v[1].includes("site settings") && !pushed.length, v);
await ev("window.__answer = 'granted'; window.__perm = 'default'; pushBtn.click()"); await sleep(200); v = await ev("[pushBtn.textContent, store.get('push')]");
ok("allowed: the server gets the address, and sends a test", v[0] === "on" && v[1] && pushed.length === 1 && pushed[0].test && pushed[0].sub.endpoint.endsWith("/1"), [v, pushed]);
await ev("pushNote.scrollIntoView({ block: 'center' })"); await shot("notifications");
await ev("pushRenew()"); await sleep(150); ok("every start tells the server again, quietly", pushed.length === 2 && !pushed[1].test, pushed);
const wait = { title: "barn · proj — Claude needs approval", body: "Bash: ls", tag: "barn-linux %4", host: "barn-linux", win: 4 };
await push(js(wait)); await push(js({ ...wait, title: "barn · proj — Claude has a question", body: "Where?" })); await push(js({ title: "Another", tag: "attic %1", host: "attic", win: 1 }));
ok("a push shows, and a newer one for that window takes its place", js(worker.shown.map((n) => [n.title, n.body, n.renotify])) === js([["barn · proj — Claude has a question", "Where?", true], ["Another", "", true]]), worker.shown);
await push("not json"); ok("one that can't be read still shows something", worker.shown.at(-1).title.length > 5, worker.shown.at(-1));
ok("with pictures that exist", ["icon", "badge"].every((k) => fs.existsSync(path.join(STATIC, worker.shown[0][k].replace("/static/", "")))));
let closed = 0; const told = [], note = { data: worker.shown[0].data, close: () => { closed++; } };
await fire("notificationclick", { notification: note }); ok("a tap opens the app at that window", js([closed, worker.opened]) === js([1, ["/?host=barn-linux&win=4"]]), worker.opened);
worker.open = [{ postMessage: (m) => told.push(m), focus: async () => told.push("focus") }]; await fire("notificationclick", { notification: note });
ok("or tells the open one", js(told) === js([{ go: { host: "barn-linux", win: 4 } }, "focus"]) && worker.opened.length === 1, told);
const other = async (state) => { await ev(`__msg({ t: "overview", hosts: ${js({ attic: { ok: true, web_window: 2, windows: [win(2, "sh", "bash")] }, "barn-linux": { ok: true, web_window: 1, windows: [win(4, "train", "claude", { state })] } })} })`); await sleep(100); return ev("__notes.map((n) => n.host)"); };
await ev("__notes = [{ host: 'barn-linux', win: 4 }, { host: 'cellar', win: 1 }]");
v = await other("question"); ok("it stays while the question is open", v.length === 2, v);
v = await other("working"); ok("and goes once that's answered, wherever", js(v) === js(["cellar"]), v);
await ev("navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { go: { host: 'barn-linux', win: 4 } } }))"); await sleep(60); v = await ev("[host, __socks.at(-1).url]"); ok("a tap goes to that window in the open app", v[0] === "barn-linux" && v[1].includes("win=4"), v);
await ev("pushBtn.click()"); await sleep(200); v = await ev("[pushBtn.textContent, store.get('push')]"); ok("off again: the server forgets it", v[0] === "off" && !v[1] && pushed.at(-1).off?.endsWith("/1"), [v, pushed.at(-1)]);
pushed.length = 0; await ev("pushRenew()"); await sleep(150); ok("and it stays off, though the browser allows them", !pushed.length, pushed);
await ev("store.set('pushoff', false); window.__broken = true; pushRenew()"); await sleep(200); v = await ev("[pushBtn.textContent, pushNote.textContent]");
ok("a browser that can't says why, here and to the server", v[0] === "off" && v[1].includes("push service error") && pushed.length === 1 && pushed[0].problem === "AbortError: push service error", [v, pushed]);
await ev("pushRenew()"); await sleep(100); ok("once", pushed.length === 1, pushed);
await ev("window.__broken = false; pushProblem = ''; document.dispatchEvent(new Event('visibilitychange'))"); await sleep(250); v = await ev("[pushBtn.textContent, store.get('push'), pushNote.classList.contains('err')]");
ok("allowed in the phone's settings: on when you come back, with a test", v[0] === "on" && v[1] && !v[2] && pushed.length === 2 && pushed[1].test, [v, pushed]);
await ev("settingsclose.click(); host = 'attic'; store.set('host', host)");
loggedIn = false; await load("/"); v = await ev("document.body.innerText"); ok("logged out, it goes to the login", requests.includes("/?login=1") && v === "LOGIN PAGE", [requests, v]);
loggedIn = true; await load("/?login=1"); v = await ev("[host, location.search]"); ok("and works after it", v[0] === "attic" && v[1] === "", v);

console.log(failed ? `${failed} of ${count} FAILED` : `all ${count} passed`);
process.exitCode = failed ? 1 : 0;
await cdp("Browser.close").catch(() => {});
await Promise.race([new Promise((r) => { chrome.on("exit", r); }), sleep(3000)]);
fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
process.exit();
