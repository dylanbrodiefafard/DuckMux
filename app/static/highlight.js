// Colours for code in the reading view: shell commands properly (most blocks are those), a
// light touch for the rest. highlight(text, lang) gives strings and <span class="hl-…">
// nodes that always add up to exactly the text. The colours are the terminal's own palette
// (--ansi-*, set from themes.js), so they change with the theme.
const HL_MAX = 30000;
const SHELL_WORDS = new Set("if then elif else fi for while until do done case esac in function select".split(" "));
// Words in front of the actual command.
const SHELL_PREFIX = new Set("sudo env time nohup exec command xargs watch".split(" "));
const CODE_WORDS = new Set(("abstract and as assert async await break case catch class const continue def default del delete do elif else " +
  "enum except export extends extern finally fn for from func function global go if impl import in instanceof interface is lambda let " +
  "match mod module mut new not of or package pass private protected pub public raise return select self static struct super switch " +
  "this throw trait try type typeof use using var void where while with yield " +
  "SELECT FROM WHERE INSERT INTO UPDATE SET DELETE CREATE TABLE JOIN LEFT ON GROUP ORDER BY LIMIT AND OR NOT AS VALUES").split(" "));
const HASH_COMMENTS = /^(py|python|ya?ml|toml|ini|conf|cfg|properties|dockerfile|docker|make|makefile|rb|ruby|r|perl|nix|hcl|tf|terraform|env|dotenv)$/;
const PLAIN = /^(|text|txt|plain|plaintext|output|log|markdown|md)$/;

function span(kind, text) { const s = document.createElement("span"); s.className = `hl-${kind}`; s.textContent = text; return s; }

// Runs a sticky pattern with named groups over the text; pick() names the colour of a match.
function scan(text, pattern, pick) {
  const out = [];
  let rest = 0;
  for (const m of text.matchAll(pattern)) {
    const [kind] = Object.entries(m.groups).find(([, v]) => v !== undefined) || [];
    const colour = pick(kind, m[0], m.index);
    if (!colour) continue;
    if (m.index > rest) out.push(text.slice(rest, m.index));
    out.push(span(colour, m[0]));
    rest = m.index + m[0].length;
  }
  if (rest < text.length) out.push(text.slice(rest));
  return out;
}

const SHELL = /(?<comment>(?<![^\s;])#[^\n]*)|(?<string>"(?:\\[^]|[^"\\])*"|'[^']*')|(?<variable>\$\{[^}\n]*\}|\$[\w@?!*#]+)|(?<join>\\\n)|(?<op>\$\(|&&|\|\||[|;&()`]|[<>]+&?|\n)|(?<word>(?:\\.|[^\s"'$|;&()<>`\\])+|\$|\\)/g;
function shell(text) {
  let command = true; // the next word is a command's name
  return scan(text, SHELL, (kind, t, at) => {
    if (kind === "op") { if (!/[<>]/.test(t)) command = t !== ")"; return t === "\n" ? null : "op"; }
    if (kind === "join") return null;
    if (kind !== "word") { if (kind !== "comment") command = false; return kind; }
    const lineStart = at === 0 || text[at - 1] === "\n";
    if (t === "$" && lineStart) return "comment"; // the prompt in "$ command"
    if (command) {
      if (SHELL_WORDS.has(t)) return "keyword";
      if (/^\w+=/.test(t)) return "variable";
      if (SHELL_PREFIX.has(t)) return "command";
      command = false;
      return "command";
    }
    if (SHELL_WORDS.has(t) && /^(do|then|else|done|fi|in)$/.test(t)) { command = t !== "in"; return "keyword"; }
    return /^--?[\w]/.test(t) ? "flag" : null;
  });
}

const STRINGS = String.raw`(?<string>"""[^]*?"""|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|${"`"}(?:\\.|[^${"`"}\\])*${"`"})`;
const REST = String.raw`(?<number>\b(?:0x[\da-fA-F]+|\d[\d_]*(?:\.\d+)?)\b)|(?<call>\b[A-Za-z_]\w*(?=\())|(?<word>[A-Za-z_]\w*)`;
const KEY = String.raw`(?<key>"(?:\\.|[^"\\\n])*"(?=\s*:)|^[ \t]*(?:- +)?[\w./-]+(?=\s*[:=](?:\s|$)))`;
const HASH = new RegExp(String.raw`(?<comment>(?<![^\s])#[^\n]*)|${KEY}|${STRINGS}|${REST}`, "gm");
const SLASH = new RegExp(String.raw`(?<comment>\/\/[^\n]*|\/\*[^]*?\*\/)|(?<key>"(?:\\.|[^"\\\n])*"(?=\s*:))|${STRINGS}|${REST}`, "gm");
const MARKUP = /(?<comment><!--[^]*?-->)|(?<keyword><\/?[\w:-]+|\/?>)|(?<string>"[^"\n]*")|(?<key>[\w:-]+(?==))/g;
const DIFF = /(?<added>^\+.*)|(?<removed>^-.*)|(?<comment>^(?:@@|diff |index ).*)/gm;

function highlight(text, lang) {
  lang = (lang || "").toLowerCase();
  if (PLAIN.test(lang) || text.length > HL_MAX) return [text];
  if (/^(bash|sh|shell|zsh|console|shell-session|fish)$/.test(lang)) return shell(text);
  if (/^(html|xml|svg|vue|jinja)$/.test(lang)) return scan(text, MARKUP, (kind) => kind);
  if (/^(diff|patch)$/.test(lang)) return scan(text, DIFF, (kind) => kind);
  return scan(text, HASH_COMMENTS.test(lang) ? HASH : SLASH, (kind, t) => {
    if (kind === "call") return CODE_WORDS.has(t) ? "keyword" : "command";
    if (kind !== "word") return kind;
    return /^(true|false|null|none|nil|undefined|yes|no)$/i.test(t) ? "number" : CODE_WORDS.has(t) ? "keyword" : null;
  });
}
