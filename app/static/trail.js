// Next to the duck: what Claude did since your last message. A bar for each step, coloured by
// kind and longer the longer it took, under the time so far. Most steps are over before you
// could read their name, so only one that takes a while says what it is.
//
// Uses app.js globals: $, el; duck.js: duckJob; and, when it runs, reader.js: view, stepName,
// stepsSheet.

const SLOW_STEP = 5, THINKING = 3;  // seconds
const trailEl = $("trail"), trailText = $("trailtext"), trailBars = $("trailbars");
const spell = (sec) => { const s = Math.max(0, Math.floor(sec)), two = (n) => String(n).padStart(2, "0"); return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${two(s % 60)}s` : `${Math.floor(s / 3600)}h ${two(Math.floor(s / 60) % 60)}m`; };
const clock = (sec) => { const s = Math.max(0, Math.floor(sec)), two = (n) => String(n).padStart(2, "0"); return s < 3600 ? `${Math.floor(s / 60)}:${two(s % 60)}` : `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`; };
// The time where the transcript is written: the phone's clock may differ.
const thereNow = () => Date.now() / 1000 - (view?.skew || 0);

// Called for every item of the conversation, in order.
function noteTurn(i) {
  if (i.k === "u" || i.k === "cmd") { view.turn = { from: i.ts || 0, to: 0, steps: [] }; return; }
  const turn = view.turn ??= { from: i.ts || 0, to: 0, steps: [] };  // it began before what's loaded
  if (i.k === "tool") { i.end = i.e || 0; turn.steps.push(i); }
  else if (i.k === "end" || i.k === "err") {
    const s = turn.steps.find((x) => x.id === i.id);
    if (s) s.end ||= i.ts;
  }
  turn.to = Math.max(turn.to, i.ts || 0, i.e || 0);
}
// The steps going on, for the duck: none once the last has been over for a moment.
function stepsNow(steps) {
  const last = steps?.at(-1);
  return last?.end && thereNow() - last.end > THINKING ? null : steps;
}

function renderTrail({ busy, asks, compacting }) {
  const turn = view?.turn, steps = turn?.steps || [], now = busy ? thereNow() : turn?.to || 0;
  const running = busy ? steps.findLast((s) => !s.end) : null;
  const took = (s) => (s.ts ? Math.max(0, (s.end || now) - s.ts) : 0);
  const slow = running && took(running) >= SLOW_STEP, failed = steps.filter((s) => s.err).length;
  const time = turn?.from && now ? clock(now - turn.from) : "";
  const count = `${steps.length} step${steps.length === 1 ? "" : "s"}`;
  let head = "", text = "";
  if (compacting) text = "Making room: summarizing the conversation so far";
  else if (slow) text = `${spell(took(running))} · ${stepName(running)}`;  // a long name is cut off at the end
  else if (asks) head = "Waiting for you";
  else if (busy) { head = time; text = steps.length ? `step ${steps.length}` : "thinking"; }
  else if (steps.length) { head = time; text = count + (failed ? `, ${failed} failed` : ""); }
  const sig = `${head}|${text}`;
  if (trailText._sig !== sig) { trailText._sig = sig; trailText.replaceChildren(...(head ? [el("strong", {}, head)] : []), text); }
  trailEl.classList.toggle("slow", !head);
  trailEl.disabled = !steps.length;
  trailEl.setAttribute("aria-label", steps.length ? `${head} ${text}. Show the steps.`.trim() : `${head} ${text}`.trim() || "No steps");

  // The newest that fit; the elements stay, so nothing flickers when the time changes.
  const width = (s) => Math.min(64, Math.round(5 + 6 * Math.sqrt(took(s))));
  const room = trailEl.clientWidth;
  let from = steps.length, sum = 0;
  while (from > 0 && sum + width(steps[from - 1]) + 3 <= room + 3) sum += width(steps[--from]) + 3;
  const shown = steps.slice(from);
  while (trailBars.childElementCount > shown.length) trailBars.lastChild.remove();
  while (trailBars.childElementCount < shown.length) trailBars.append(el("i"));
  shown.forEach((s, n) => {
    const bar = trailBars.children[n], cls = `bar ${s.err ? "bad" : duckJob(s.n)}${s === running ? " now" : ""}`, w = `${width(s)}px`;
    if (bar.className !== cls) bar.className = cls;
    if (bar.style.width !== w) bar.style.width = w;
  });
  trailBars.classList.toggle("cut", from > 0);
}
trailEl.onclick = () => { if (view?.turn?.steps.length) stepsSheet({ steps: view.turn.steps }); };
