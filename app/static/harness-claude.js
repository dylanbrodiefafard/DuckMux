// What the page has to know about Claude Code beyond what its plugin on the server sends
// (app/harness/claude.py): the keys it takes, and what it draws around its box.
HARNESS_UI.claude = {
  resume: "claude --resume",
  stop: "\x1b",
  nextMode: { keys: "\x1b[Z", label: "Next one (⇧Tab)" },
  // Commands that open something the reading view can't show.
  terminalCommands: new Set(("add-dir agents artifacts config context copy cost diff doctor effort export fast help hooks ide " +
    "keybindings login logout mcp memory model output-style permissions plugin privacy-settings resume rewind settings skills stats status statusline " +
    "tasks bashes theme tui usage usage-credits workflows").split(" ")),
  // From the bottom line of the screen up: its progress line and the permission mode.
  status(lines) {
    let doing = "", mode = "";
    for (const line of lines) {
      if (/^─+ @.+ ─+\s*$/.test(line)) break;  // a subagent's progress, not Claude's
      if (!mode) mode = line.match(/[⏸⏵]+\s*(.+?) on\b/)?.[1] || "";
      const m = line.match(/^\s*[^\w\s❯●⎿│>]\s+(\S[^(]*…)(?:\s*\((\d[\dhms ]*))?/);
      if (m) { doing = m[1] + (m[2] ? ` ${m[2].trim()}` : ""); break; }
    }
    return { doing, mode };
  },
};
