// "Run in…" and back: a command Claude asked for goes to a shell window, and its output
// comes back into the message box for that Claude, where you can read and trim it before
// you press Send. Remembered on the device, as Android may close the page during a long command.
const errandEl = $("errand"), errandGo = $("errandgo");
const ERRAND_MAX = 2 * 3600e3;
const OUTPUT_HEAD = 20, OUTPUT_TAIL = 130, OUTPUT_CHARS = 12000;
let errand = store.get("errand", null);  // {host, win, from: {host, win, session}, sent: [commands], at}
let captureSeq = 0, captureDone = null;

function setErrand(e) { errand = e; store.set("errand", e); renderErrand(); }
// Called by runIn() before it leaves a Claude window.
function startErrand(h, index) {
  if (inAgent()) setErrand({ host: h, win: index, from: { host, win: currentWindow(host), session: paneSession, label: agentLabel(paneHarness) }, sent: [], at: Date.now() });
}
function onErrand() {
  return !!errand && Date.now() - errand.at < ERRAND_MAX && host === errand.host && currentWindow(host) === errand.win && !inAgent();
}
function errandSent(command) {
  if (onErrand() && command.trim()) setErrand({ ...errand, sent: [...errand.sent, command.trim()].slice(-20) });
}
function renderErrand() {
  const on = onErrand();
  errandEl.hidden = !on;
  if (!on) return;
  const label = errand.from.label || "Claude", running = paneCmd && !SHELLS.has(paneCmd);
  errandGo.textContent = !errand.sent.length ? `‹ Back to ${label}` : running ? "‹ Back with the output so far" : `‹ Back to ${label} with the output`;
}

const PROMPT_END = /[$#%❯➜»]\s*$/;
// What the commands printed, from the pane's text: from the first of them to the end, with
// "$ " for the prompt. null if they aren't there any more (cleared, or a full-screen program).
function commandOutput(text, commands) {
  const lines = text.replace(/\s+$/, "").split("\n");
  let start = -1, prefix = "", before = lines.length;
  for (const c of [...commands].reverse()) {
    const first = c.split("\n")[0].trim();
    for (let i = before - 1; i >= 0; i--) {
      const line = lines[i].trimEnd(), p = line.slice(0, line.length - first.length);
      if (!line.endsWith(first) || !PROMPT_END.test(p)) continue;
      if (start < 0) prefix = p.trim();
      start = before = i;
      lines[i] = "$ " + first;
      break;
    }
  }
  if (start < 0) return null;
  // The prompt waiting for the next command; the folder in it may have changed.
  const last = lines.at(-1).trim(), who = prefix.match(/^[^\s:]+@[^\s:]+/)?.[0];
  if (lines.length - 1 > start && (last === prefix || (who && last.startsWith(who) && PROMPT_END.test(last)))) lines.pop();
  return lines.slice(start).join("\n").trimEnd();
}
// Long output keeps its start and, mostly, its end: that's where errors are.
function shortenOutput(text) {
  let lines = text.split("\n");
  if (lines.length > OUTPUT_HEAD + OUTPUT_TAIL + 1) {
    lines = [...lines.slice(0, OUTPUT_HEAD), `… (${lines.length - OUTPUT_HEAD - OUTPUT_TAIL} lines left out)`, ...lines.slice(-OUTPUT_TAIL)];
  }
  const out = lines.join("\n");
  if (out.length <= OUTPUT_CHARS) return out;
  return `${out.slice(0, 2000)}\n… (cut)\n${out.slice(2000 - OUTPUT_CHARS)}`;
}
function outputMessage(h, body, running) {
  const fence = "`".repeat(Math.max(3, ...[...body.matchAll(/`{3,}/g)].map((m) => m[0].length + 1)));
  return `I ran this on ${shortName(h)}${running ? " (still running)" : ""}:\n\n${fence}\n${body}\n${fence}\n`;
}

function captureOnce() {
  return new Promise((resolve) => {
    const id = ++captureSeq;
    const timer = setTimeout(() => { captureDone = null; resolve(null); }, 6000);
    captureDone = (m) => { if (m.id !== id) return; clearTimeout(timer); captureDone = null; resolve(m.error ? null : m); };
    if (!sendRaw({ t: "capture", id })) { clearTimeout(timer); captureDone = null; resolve(null); }
  });
}
let errandBusy = false;
async function finishErrand() {
  if (errandBusy || !onErrand()) return;
  const e = errand;
  let message = "", note = "";
  if (e.sent.length) {
    errandBusy = true;
    errandGo.textContent = "Getting the output…";
    const m = await captureOnce();
    errandBusy = false;
    if (errand !== e || !onErrand()) { renderErrand(); return; }  // you moved on meanwhile
    if (!m) { renderErrand(); say("Couldn't read the output. Try again.", 3000); return; }
    let body = commandOutput(m.text, e.sent);
    if (body === null) {
      body = m.text.split("\n").filter((l) => l.trim()).slice(-30).join("\n");
      note = "Couldn't find the command, so this is the end of the screen";
    }
    message = outputMessage(e.host, shortenOutput(body), !!paneCmd && !SHELLS.has(paneCmd));
  }
  // Windows can move: the session says which one it was.
  const windows = (overview[e.from.host] || {}).windows || [];
  const w = windows.find((x) => e.from.session && x.session === e.from.session) || windows.find((x) => x.index === e.from.win && x.runs);
  if (!w) {
    if (message) await copyToClipboard(message, "the output");
    say(`That ${e.from.label || "Claude"} window is gone.${message ? " The output is on the clipboard." : ""}`, 5000);
    setErrand(null);
    return;
  }
  setErrand(null);
  goTo(e.from.host, w.index, w);
  if (!message) return;
  if (inputMode() !== "ai") { override = "ai"; applyInputMode(); }
  // After anything you'd already started writing.
  const draft = textEl.value.trimEnd();
  setBox(draft ? `${draft}\n\n${message}` : message);
  toast(note || "Check it, then Send");
}
errandGo.addEventListener("pointerdown", (e) => e.preventDefault());
errandGo.onclick = finishErrand;
$("erranddrop").onclick = () => setErrand(null);
renderErrand();
