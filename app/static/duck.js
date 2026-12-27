// The rubber duck that does Claude's work in the reading view. It floats at the end of the
// conversation and acts out the step that's running; its head signs finished replies and its
// footprints mark the steps. Settings switches it off.
//
// Uses app.js globals: $, el, store. reader.js says what Claude is doing, through duckDo().

const DUCK = (() => {
  // Rubber yellow in every theme; only the water takes the theme's blue (duck.css).
  const Y = "#ffd43b", SHADE = "#f3ab1c", LIGHT = "#fff3b0", BEAK = "#ff8132", BEAK2 = "#d95a16", INK = "#2a2135";
  const line = (d, w = 3, c = INK) => `<path d="${d}" fill="none" stroke="${c}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"/>`;
  const duckling = (n, x) => `<g class="dk-kid k${n}"><g transform="translate(${x} 65) scale(.25)">
    <path d="M10 40C13 51 24 57 38 54L80 50C92 58 94 68 90 78 86 90 72 92 52 92 26 92 8 84 10 40Z" fill="${Y}"/>
    <circle cx="62" cy="34" r="25" fill="${Y}"/><path d="M83 30C93 25 104 30 106 36 100 42 90 43 83 41Z" fill="${BEAK}"/><circle cx="70" cy="29" r="6" fill="${INK}"/></g></g>`;
  return `<svg viewBox="0 0 136 100" aria-hidden="true">
  <defs><clipPath id="dk-above"><path d="M-20-40H160V84H-20Z"/></clipPath></defs>
  <g class="dk-wave dk-p"><path d="M2 88C2 58 22 34 52 30 38 40 40 54 54 56 40 66 60 88 90 88Z" fill="var(--dk-water)"/>
    ${line("M10 82C12 62 24 46 40 38", 2.5, "#fff9")}</g>
  <ellipse class="dk-pool" cx="60" cy="86" rx="56" ry="9" fill="var(--dk-water)"/>
  <g class="dk-zed dk-p">${line("M86 24h7l-7 8h7", 2.6, "var(--subtext)")}</g><g class="dk-zed z2 dk-p">${line("M98 12h9l-9 10h9", 2.8, "var(--subtext)")}</g>
  <g clip-path="url(#dk-above)" class="dk-clip"><g class="dk-float"><g class="dk-rubber">
    <path d="M10 40C13 51 24 57 38 54 46 52 52 50 58 48L80 50C91 57 95 67 91 78 87 90 72 94 52 94 28 94 12 86 9 66 7.500 56 8 47 10 40Z" fill="${Y}"/>
    <path d="M9 64C12 84 28 94 52 94 72 94 87 90 91 78 80 86 66 88 52 87 32 86 16 80 9 64Z" fill="${SHADE}"/>
    ${line("M13 50C17 57 26 60 35 59", 2.5, LIGHT)}
    <g class="dk-head">
      <path d="M59 12C59 4 68 2 72 7 68 6 66 8 67 11Z" fill="${Y}"/>
      <circle cx="66" cy="32" r="23" fill="${Y}"/>
      <path d="M46 43A23 23 0 0 0 86 43 26 26 0 0 1 46 43Z" fill="${SHADE}"/>
      <path d="M50 26C51 19 56 14 63 13" fill="none" stroke="${LIGHT}" stroke-width="4" stroke-linecap="round"/>
      <path d="M85 38C91 41 96 41 100 38 98 45 91 47 85 44Z" fill="${BEAK2}"/>
      <path d="M83 31C90 24 97 29 106 32 108 35 105 38 100 39 94 40 88 40 84 39Z" fill="${BEAK}"/>
      <ellipse cx="75" cy="41" rx="5" ry="3" fill="#ff8f6b" opacity=".55"/>
      <g class="dk-eye"><ellipse cx="74" cy="28" rx="4.600" ry="5.800" fill="${INK}"/><circle cx="75.700" cy="25.600" r="1.900" fill="#fff"/></g>
      <g class="dk-shut">${line("M69 28C71 32 77 32 79 28")}</g>
      <g class="dk-glad">${line("M69 30C71 24 77 24 79 30")}</g>
      <g class="dk-ouch">${line("M70 23l8 5-8 5")}</g>
      <g class="dk-hat dk-p" transform="translate(0 -3)"><path d="M43 20C44 2 60-6 72-2 84 1 90 9 89 18Z" fill="#ff9f43"/><path d="M39 19C54 23 80 22 98 17 98 22 96 23 92 24 74 28 54 27 41 24Z" fill="#e67e22"/><path d="M62-3C67-5 72-4 74-2L75 19 63 20Z" fill="#ffc078"/></g>
      <g class="dk-cap dk-p"><path d="M44 21C40 2 24 2 18 18 30 10 34 16 40 26 56 14 72 11 86 18 76 0 56-2 44 21Z" fill="#7c9cf5"/><path d="M40 27C54 15 74 12 88 20" fill="none" stroke="#fff" stroke-width="6" stroke-linecap="round"/><circle cx="18" cy="20" r="5" fill="#fff"/></g>
      <g class="dk-shades dk-p"><path d="M64 22H86L84 31C83 35 77 36 73 35 67 34 65 30 64 22Z" fill="${INK}"/>${line("M46 25 65 24", 3)}${line("M69 26l5 0", 2, "#fff9")}</g>
      <g class="dk-lens dk-p">${line("M65 41 55 60", 6, "#8a5a3b")}<circle cx="73" cy="28" r="15" fill="#e8f6ff"/><g class="dk-peer"><circle cx="75" cy="28" r="8" fill="${INK}"/><circle cx="78" cy="24.500" r="3" fill="#fff"/></g><circle cx="73" cy="28" r="15" fill="none" stroke="#5f6b85" stroke-width="4"/></g>
      <path class="dk-sweat dk-p" d="M48 10C52 16 53 20 49 22 45 22 44 17 48 10Z" fill="#74c0fc"/>
    </g>
    <g class="dk-board dk-p"><path d="M0 82C30 88 90 89 126 72 120 88 90 97 50 96 22 95 4 91 0 82Z" fill="#ff6b6b"/>${line("M16 89C48 93.500 88 92 112 82", 2.500, "#fff")}</g>
    <g class="dk-wing"><path d="M24 62C33 54 50 55 60 62 58 75 46 82 35 78 28 76 24 70 24 62Z" fill="${SHADE}"/><path d="M27 61C35 55 48 56 57 62 53 70 42 74 34 71 29 69 27 66 27 61Z" fill="#ffc62b"/></g>
    <g class="dk-hammer dk-p"><g><path d="M66 66 96 42" stroke="#a9744f" stroke-width="5" stroke-linecap="round"/><path d="M88 34 104 52" stroke="#8391ad" stroke-width="11" stroke-linecap="round"/><path d="M56 60C62 55 72 57 74 64 72 71 62 73 57 69Z" fill="${SHADE}"/></g></g>
  </g></g></g>
  <g class="dk-raft"><g class="dk-block dk-p"><rect x="102" y="66" width="28" height="18" rx="3" fill="#c98f5e"/><path d="M102 74h28" stroke="#a9744f" stroke-width="2"/><g class="dk-spark">${line("M106 60l-3-6M116 58v-8M126 60l4-6", 2.8, "#ffe066")}</g></g>
    <g class="dk-laptop dk-p"><path d="M104 46 132 42C134 42 135 43 135 45L133 72 104 77Z" fill="#3b3a55"/><path d="M107 49 131 46 129.500 69 107 73Z" fill="#1b1b2c"/><g class="dk-code">${line("M111 55l8-1", 2.4, "#a6e3a1")}${line("M111 60.500l14-2", 2.4, "#89b4fa")}${line("M111 66l10-1.500", 2.4, "#f5c2e7")}</g><path d="M84 79 104 76 134 72 132 78 92 84C86 85 82 82 84 79Z" fill="#6b7190"/></g>
    <g class="dk-tap dk-p"><path d="M74 68C80 62 92 66 98 74 94 80 82 80 76 76Z" fill="${SHADE}"/></g></g>
  <g class="dk-kids dk-p">${duckling(1, 84)}${duckling(2, 110)}${duckling(3, 97)}</g>
  <path class="dk-ripple" d="M2 86C14 81 24 91 38 86S62 81 76 86 102 91 118 85C116 95 90 99 60 99S6 96 2 86Z" fill="var(--dk-water)"/>
  <path class="dk-ripple r2" d="M14 90C26 87 34 93 46 90S70 87 82 90" fill="none" stroke="#fff" stroke-opacity=".45" stroke-width="2" stroke-linecap="round"/>
  <g class="dk-thought dk-p"><circle cx="96" cy="17" r="2.500" fill="var(--dk-paper)"/><circle cx="102" cy="11" r="3.500" fill="var(--dk-paper)"/><rect x="107" y="-6" width="29" height="19" rx="9.500" fill="var(--dk-paper)"/><g class="dk-dots" fill="${INK}"><circle cx="114.500" cy="3.500" r="2.200"/><circle cx="121.500" cy="3.500" r="2.200"/><circle cx="128.500" cy="3.500" r="2.200"/></g></g>
  <g class="dk-bubble dk-p"><path d="M112-6H126A9 9 0 0 1 135 3V13A9 9 0 0 1 126 22H117L107 29 109 21A9 9 0 0 1 103 13V3A9 9 0 0 1 112-6Z" fill="#ffe28a"/>${line("M114 4C114-2 124-2 124 4 124 8 119 8 119 11.500", 3)}<circle cx="119" cy="16.500" r="1.900" fill="${INK}"/></g>
  <g class="dk-stars dk-p" fill="#ffe066">${[[104, 14, 1], [118, 40, 0.8], [28, 14, 1], [10, 26, 0.7]].map(([x, y, s]) => `<path transform="translate(${x} ${y}) scale(${s})" d="M0-8C1-2 2-1 8 0 2 1 1 2 0 8-1 2-2 1-8 0-2-1-1-2 0-8Z"/>`).join("")}</g>
  <g class="dk-squeak dk-p">${line("M112 26l7-4M114 35h8M112 44l7 4", 3, "#ff8132")}</g>
</svg>`;
})();

const duckEl = el("button", { type: "button", id: "duck", "aria-label": "Squeeze the duck" });
duckEl.innerHTML = DUCK;
$("readstatus").prepend(duckEl);

let duckOn = store.get("duck", true) !== false;
function showDuck() {
  document.body.classList.toggle("duck", duckOn);
  $("duckmode").textContent = duckOn ? "on" : "off";
  $("duckmode").setAttribute("aria-pressed", String(duckOn));
}
$("duckmode").onclick = () => { duckOn = !duckOn; store.set("duck", duckOn); showDuck(); };
showDuck();

// What a step looks like when a duck does it.
function duckJob(tool) {
  if (/^(Edit|Write|NotebookEdit|MultiEdit)$/.test(tool)) return "write";
  if (/^(Agent|Task|Workflow|SendMessage)$/.test(tool)) return "flock";
  if (/^Web|chrome|browser/i.test(tool)) return "surf";
  if (/^(Read|Grep|Glob|LSP|ToolSearch)$/.test(tool) || /^mcp__.*(search|read|get|list|find|query)/i.test(tool)) return "look";
  return "build";
}

const DUCK_CHEER = 2600, DUCK_OOPS = 2200, DUCK_NAP = 180000;
const duckIs = { key: "", busy: false, awake: 0, stopped: false, cheer: 0, oops: 0 };
// key: whose duck this is. steps: the run of steps going on now, if any. age: seconds since
// Claude last did something in this window.
function duckDo({ key, busy, asks, done, doing, steps, age, listening }) {
  const now = Date.now(), moved = key !== duckIs.key;
  if (moved) Object.assign(duckIs, { key, awake: now - age * 1000, cheer: 0, oops: 0, stopped: false });
  // Finished while you watched, not stopped by you.
  else if (duckIs.busy && !busy) { duckIs.awake = now; if (done && !duckIs.stopped) duckIs.cheer = now + DUCK_CHEER; }
  if (busy !== duckIs.busy) duckIs.stopped = false;
  if (busy || asks || listening) { duckIs.awake = now; duckIs.cheer = 0; }
  duckIs.busy = busy;
  const last = steps?.at(-1);
  let act = "float", kids = 0;
  if (asks) act = "ask";
  else if (busy && now < duckIs.oops) act = "oops";
  else if (busy && /^compact/i.test(doing)) act = "squash";
  else if (busy && last) {
    act = duckJob(last.n);
    if (act === "flock") for (let i = steps.length - 1; i >= 0 && duckJob(steps[i].n) === "flock" && kids < 3; i--) kids++;
  } else if (busy) act = "think";
  else if (now < duckIs.cheer) act = "cheer";
  else if (listening) act = "listen";
  else if (now - duckIs.awake > DUCK_NAP) act = "sleep";
  if (duckEl.dataset.act !== act) duckEl.dataset.act = act;
  if (duckEl.dataset.kids !== String(kids)) duckEl.dataset.kids = kids;
}
// A step went wrong while you watched.
function duckOops() { duckIs.oops = Date.now() + DUCK_OOPS; }
function duckStopped() { duckIs.stopped = true; }

duckEl.addEventListener("pointerdown", (e) => e.preventDefault());  // keeps the keyboard as it is
duckEl.onclick = () => {
  duckIs.awake = Date.now();
  if (navigator.vibrate) navigator.vibrate([12, 40, 20]);
  duckEl.classList.remove("squeak");
  void duckEl.offsetWidth;  // starts the squeeze again on a second tap
  duckEl.classList.add("squeak");
  clearTimeout(duckEl._quiet);
  duckEl._quiet = setTimeout(() => duckEl.classList.remove("squeak"), 700);
};
