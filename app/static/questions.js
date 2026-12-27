// Questions Claude asks (AskUserQuestion), answered in the reading view: tap a choice, tick
// several, or say it your own way in the message box. One question at a time; with several
// you see all your answers before anything is sent. The server then types them into Claude
// and checks the screen at every step.
//
// The questions come with the conversation as {k: "ask", id, qs: [{h, q, m, o: [[label,
// description]], pv}]}: header, question, several answers allowed, options, has previews.
//
// Uses app.js, usage.js and reader.js globals: $, el, act, toast, say, host, textEl, inputMode,
// view, readAsk, readerOn, peekTerminal, icon, toEnd.

// Keeps track of the open question as the conversation comes in; true if the item is only that.
const askKept = new Map();  // id -> what you've picked so far, for when the conversation loads again
function noteAsk(i) {
  if (i.k === "ask") {
    const old = askKept.get(i.id);
    view.ask = old || { id: i.id, qs: i.qs, at: 0, answers: i.qs.map(() => ({ p: [], own: "" })), sent: false,
      terminal: !i.qs.length || i.qs.some((q) => q.pv || !q.o.length) };
    askKept.set(i.id, view.ask);
    if (askKept.size > 12) askKept.delete(askKept.keys().next().value);
    return true;
  }
  if (["asked", "u", "cmd"].includes(i.k) || (i.k === "err" && i.id === view.ask?.id)) {
    if (view.ask) view.askGone = Date.now();
    view.ask = null;
  }
  return i.k === "asked";
}

const RECOMMENDED = / \(Recommended\)$/;
const answerOf = (ask, n) => [...ask.answers[n].p.map((k) => ask.qs[n].o[k][0].replace(RECOMMENDED, "")), ...(ask.answers[n].own ? [ask.answers[n].own] : [])].join(", ");
let askWindow = null;  // the window the question on show is in

function askOpen() { return readerOn() && !readAsk.hidden && readAsk.classList.contains("questions") && !!view.ask && !view.ask.busy && view.ask.at < view.ask.qs.length; }
// Answers you'd lose if the page loaded again now.
function askStarted() { return [...askKept.values()].some((a) => !a.sent && a.answers.some((x) => x.p.length || x.own)); }
function askHint() { if (inputMode() === "ai") textEl.placeholder = askOpen() ? "Or say it your way…" : "Message…"; }

function showQuestions(ask, w) {
  askWindow = w;
  const sig = `ask ${ask.id} ${ask.at} ${ask.busy} ${JSON.stringify(ask.answers)}`;
  if (readAsk._sig === sig) return;
  // One that appears while you're reading further up waits there; you go on to the next yourself.
  const jump = ask.at > 0 || atEnd() || (readAsk._sig || "").startsWith(`ask ${ask.id} `);
  const fresh = !(readAsk._sig || "").startsWith(`ask ${ask.id} ${ask.at} `);
  readAsk._sig = sig;
  readAsk.className = "ask questions";
  readAsk.hidden = false;
  if (fresh) ask.shownAt = Date.now();
  readAsk.replaceChildren(...(ask.at < ask.qs.length ? questionView(ask) : reviewView(ask)));
  askHint();
  if (fresh && jump) toQuestion();
}
// Its start in view, and its end if there's room.
function toQuestion() {
  toEnd();
  byHand = false;
  readerEl.scrollTop = Math.min(readerEl.scrollTop, readAsk.offsetTop - 66);
}
// It may have appeared under a finger that was aiming at something else.
const early = (ask) => Date.now() - ask.shownAt < 350;

function questionView(ask) {
  const n = ask.at, q = ask.qs[n], a = ask.answers[n], several = ask.qs.length > 1;
  const go = (to) => { ask.at = to; renderAsk(); };
  const option = (on, cls, label, sub, tag, tap) => el("button", { type: "button", class: `qopt ${cls}`, "aria-pressed": String(on), onclick: () => { if (!early(ask) && !ask.busy) tap(); } },
    el("i", {}, icon(CHECK_ICON)), el("span", {}, label, ...(tag ? [el("em", {}, tag)] : []), ...(sub ? [el("small", {}, sub)] : [])));
  const done = a.p.length || a.own;
  return [
    el("div", { class: "qhead" }, ...(n ? [el("button", { type: "button", "aria-label": "Previous question", onclick: () => go(n - 1) }, icon(BACK_ICON))] : []),
      el("span", {}, q.h), ...(several ? [`${n + 1} of ${ask.qs.length}`, el("div", { class: "prog", "aria-hidden": "true" }, ...ask.qs.map((_, k) => el("i", { class: k <= n ? "on" : "" })))] : [])),
    el("h3", {}, q.q),
    ...q.o.map(([label, sub], k) => option(a.p.includes(k), q.m ? "sq" : "", label.replace(RECOMMENDED, ""), sub, RECOMMENDED.test(label) ? "Suggested" : "", () => {
      if (q.m) a.p = a.p.includes(k) ? a.p.filter((x) => x !== k) : [...a.p, k].sort((x, y) => x - y);
      else {
        a.p = [k]; a.own = "";
        // A moment to see the tick, then on to the next.
        if (several) setTimeout(() => { if (ask.at === n && a.p[0] === k) go(n + 1); }, 260);
      }
      renderAsk();
    })),
    ...(a.own ? [option(true, q.m ? "sq" : "", a.own, "Your own words. Tap to change.", "", () => {
      if (textEl.value.trim()) { say("Empty the message box first.", 3000); return; }
      setBox(a.own); a.own = ""; renderAsk(); textEl.focus();
    })] : []),
    ...(several ? (done || q.m ? [el("button", { type: "button", class: "qnext", ...(done ? {} : { disabled: "" }), onclick: () => { if (!early(ask)) go(n + 1); } }, done ? "Next" : "Pick one or more")] : [])
      : [sendButton(ask, done ? "Send answer" : q.m ? "Pick one or more" : "Pick one")]),
    ...(ask.failed ? [terminalButton()] : []),
  ];
}
function reviewView(ask) {
  const open = (n) => { if (!ask.busy) { ask.at = n; renderAsk(); } };
  return [
    el("div", { class: "qhead" }, el("button", { type: "button", "aria-label": "Previous question", onclick: () => open(ask.qs.length - 1) }, icon(BACK_ICON)), el("span", {}, "Your answers")),
    ...ask.qs.map((q, n) => el("button", { type: "button", class: "qsum", onclick: () => open(n) }, el("small", {}, q.h), answerOf(ask, n))),
    sendButton(ask, "Send answers"),
    ...(ask.failed ? [terminalButton()] : []),
  ];
}
function terminalButton() { return el("button", { type: "button", class: "askmore", onclick: () => peekTerminal("Terminal") }, "Answer in the terminal instead"); }
function sendButton(ask, label) {
  const ready = ask.answers.every((a) => a.p.length || a.own) && !ask.busy;
  return el("button", { type: "button", class: "qnext", ...(ready ? {} : { disabled: "" }), onclick: () => { if (!early(ask)) sendAnswers(ask); } }, ask.busy ? "Sending…" : label);
}
async function sendAnswers(ask) {
  if (ask.busy) return;
  ask.busy = true; ask.failed = false;
  renderAsk();
  const r = await act({ op: "answers", host, pane: askWindow.pane, s: askWindow.session, ask: ask.id, answers: ask.answers });
  ask.busy = false;
  if (r.ok) { ask.sent = true; toast("Sent"); } else { ask.failed = true; say(`Not sent: ${r.error || "unknown error"}`, 6000); }
  readAt = 0;
  renderAsk();
}

// What you write while a question is open is your own answer to it. "taken", "kept" (it stays
// in the box) or "" (there's no question, send it as usual).
function ownAnswer(text) {
  if (!readerOn() || readAsk.hidden || !readAsk.classList.contains("questions") || !view.ask) return "";
  const ask = view.ask, q = ask.qs[ask.at], own = text.replace(/\s+/g, " ").trim();
  if (ask.busy) return "kept";
  if (!q) { say("Send your answers first, or tap one to change it.", 4000); return "kept"; }
  if (!own) return "kept";
  if (own.length > 2000) { say("That's too long for an answer (2000 characters at most).", 4000); return "kept"; }
  const a = ask.answers[ask.at];
  a.own = own;
  if (!q.m) a.p = [];
  if (ask.qs.length > 1 && !q.m) ask.at++;
  renderAsk();
  return "taken";
}
