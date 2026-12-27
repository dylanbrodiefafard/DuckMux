"""What fills a Claude Code session's context, as JSON. Runs on the machine: claude.py sends it
along, so only the standard library, and argv[1] is the session.

Reads the session's transcript (path from ~/.cache/claude-usage/sessions/<id>.json, written by
host/duckmux-statusline, else found by its name). Every API call in the transcript records the exact
context size (input + cache read + cache write tokens), so:

  total     the last call's context size (exact)
  overhead  system prompt, tools, MCP, memory files: the first call's size minus
            the first prompt
  items     each prompt, reply, tool call, tool output and attachment since the
            last /compact; the exact growth between two calls is shared out over
            the items added in between, by text length (so per item it is ~)
  series    context size at every call, for a chart
"""

import itertools
import json
import re
import sys
from pathlib import Path

CACHE = Path.home() / ".cache/claude-usage/sessions"
CHARS_PER_TOKEN = 3.6
IMAGE_TOKENS = 1600
MAX_POINTS = 120
TOP = 12


def est(text) -> float:
    return len(text) / CHARS_PER_TOKEN if text else 0.0


def block_size(content) -> float:
    """Tokens (estimated) of a message's content: a string or a list of blocks."""
    if isinstance(content, str):
        return est(content)
    total = 0.0
    for b in content or []:
        if not isinstance(b, dict):
            continue
        if b.get("type") == "image":
            total += IMAGE_TOKENS
        elif b.get("type") == "text":
            total += est(b.get("text", ""))
        elif b.get("type") == "tool_result":
            total += block_size(b.get("content"))
        else:
            total += est(json.dumps(b))
    return total


def short(text: str, n: int = 70) -> str:
    text = " ".join(str(text).split())
    return text if len(text) <= n else text[: n - 1] + "…"


def tool_label(name: str, args: dict, cwd: str) -> str:
    def rel(p):
        p = str(p or "")
        return p[len(cwd) + 1:] if cwd and p.startswith(cwd + "/") else p.replace(str(Path.home()), "~", 1)

    if name == "Bash":
        return short(args.get("command", ""))
    if name in ("Read", "Write", "Edit", "NotebookEdit"):
        return rel(args.get("file_path") or args.get("notebook_path"))
    if name in ("Grep", "Glob"):
        return short(args.get("pattern", ""))
    if name in ("Agent", "Task"):
        return short(args.get("description") or args.get("prompt", ""))
    if name in ("WebFetch", "WebSearch"):
        return short(args.get("url") or args.get("query", ""))
    for v in args.values():
        if isinstance(v, str) and v:
            return short(v)
    return ""


def tool_kind(name: str) -> str:
    return name.split("__")[-1] if name.startswith("mcp__") else name


def attachment_item(a: dict, cwd: str):
    t = a.get("type", "")
    text = ""
    for k in ("content", "text", "snippet", "addedBlocks", "addedLines"):
        v = a.get(k)
        if v:
            text += v if isinstance(v, str) else json.dumps(v)
    if t == "invoked_skills":
        text = json.dumps(a.get("skills"))
    if not text:
        return None
    label = {"file": "file", "edited_text_file": "edited file", "skill_listing": "skill list",
             "invoked_skills": "skill", "mcp_instructions_delta": "MCP instructions",
             "agent_listing_delta": "agent list"}.get(t, t.replace("_", " "))
    name = a.get("displayPath") or a.get("filename")
    if name:
        label += " " + str(name).replace(cwd + "/", "")
    if t == "invoked_skills":
        label += " " + ", ".join(s.get("name", "") for s in a.get("skills") or [] if isinstance(s, dict))
    return {"kind": "other", "tool": "", "label": short(label), "est": est(text)}


def analyse(path: Path, cwd: str) -> dict:
    entries = []
    for line in path.open(errors="replace"):
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if not d.get("isSidechain"):
            entries.append(d)
    # Only what follows the last /compact (or auto-compact) is in context.
    start, compactions = 0, 0
    for i, d in enumerate(entries):
        if d.get("type") == "system" and d.get("subtype") == "compact_boundary":
            start, compactions = i + 1, compactions + 1
    entries = entries[start:]

    calls = []          # (timestamp, total, items-before-count)
    items = []          # {"kind", "tool", "label", "est"}
    tools = {}          # tool_use_id -> (name, label)
    seen_msgs = set()
    for d in entries:
        t, m = d.get("type"), d.get("message") or {}
        if t == "assistant":
            mid = m.get("id")
            u = m.get("usage")
            if u and mid not in seen_msgs:
                seen_msgs.add(mid)
                total = sum(int(u.get(k) or 0) for k in
                            ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"))
                if total:
                    calls.append((d.get("timestamp", ""), total, len(items)))
            for b in m.get("content") or []:
                if not isinstance(b, dict):
                    continue
                if b.get("type") == "text":
                    items.append({"kind": "reply", "tool": "", "label": short(b.get("text", "")),
                                  "est": est(b.get("text", ""))})
                elif b.get("type") == "thinking":
                    items.append({"kind": "reply", "tool": "", "label": "thinking",
                                  "est": est(b.get("thinking", ""))})
                elif b.get("type") == "tool_use":
                    name, args = b.get("name", ""), b.get("input") or {}
                    label = tool_label(name, args, cwd)
                    tools[b.get("id")] = (tool_kind(name), label)
                    items.append({"kind": "call", "tool": tool_kind(name), "label": label,
                                  "est": est(json.dumps(args))})
        elif t == "user":
            content = m.get("content")
            if isinstance(content, list) and any(isinstance(b, dict) and b.get("type") == "tool_result"
                                                 for b in content):
                for b in content:
                    if isinstance(b, dict) and b.get("type") == "tool_result":
                        name, label = tools.get(b.get("tool_use_id"), ("tool", ""))
                        items.append({"kind": "result", "tool": name, "label": label,
                                      "est": block_size(b.get("content"))})
                    elif isinstance(b, dict):
                        items.append({"kind": "other", "tool": "", "label": "note",
                                      "est": block_size([b])})
            else:
                if d.get("isCompactSummary"):
                    kind, label = "other", "summary of the earlier conversation"
                elif d.get("isMeta"):
                    kind, label = "other", "system note"
                else:
                    text = content if isinstance(content, str) else " ".join(
                        b.get("text", "") for b in content or [] if isinstance(b, dict))
                    if text.startswith(("<command-name>", "<local-command")):
                        kind, label = "other", short(re.sub(r"<[^>]+>", " ", text)) or "command"
                    else:
                        kind, label = "prompt", short(text)
                items.append({"kind": kind, "tool": "", "label": label, "est": block_size(content)})
        elif t == "attachment":
            it = attachment_item(d.get("attachment") or {}, cwd)
            if it:
                items.append(it)

    if not calls:
        return {"ok": False, "error": "no replies yet"}

    # Overhead: the first call's context minus what the conversation had by then.
    _first_ts, first_total, first_n = calls[0]
    before = sum(i["est"] for i in items[:first_n])
    overhead = max(0.0, first_total - before)
    for i in items[:first_n]:
        i["tokens"] = i["est"]
    # Between calls: share the exact growth over the new items, if it looks sane.
    for (_, prev, a), (_, total, b) in itertools.pairwise(calls):
        seg = items[a:b]
        guess = sum(i["est"] for i in seg)
        grow = total - prev
        scale = grow / guess if guess and grow > 0 else 1.0
        if not 0.3 <= scale <= 3.0:
            scale = 1.0  # context editing, cache churn: keep the estimate
        for i in seg:
            i["tokens"] = i["est"] * scale
    last_n = calls[-1][2]
    counted = items[:last_n]
    total = calls[-1][1]
    # Whatever the items don't explain is "other" (reminders, metadata, rounding).
    conv = sum(i["tokens"] for i in counted)
    gap = total - overhead - conv
    if gap < 0:
        # Old tool results cleared, or estimates high: scale the conversation down.
        f = max(0.0, total - overhead) / conv if conv else 0
        for i in counted:
            i["tokens"] *= f
        gap = 0

    cats = {"prompt": 0.0, "reply": 0.0, "call": 0.0, "result": 0.0, "other": gap}
    by_tool = {}
    for i in counted:
        cats[i["kind"]] += i["tokens"]
        if i["kind"] == "result":
            t = by_tool.setdefault(i["tool"], [0.0, 0])
            t[0] += i["tokens"]
            t[1] += 1
    top = sorted((i for i in counted if i["kind"] != "reply" or i["label"] != "thinking"),
                 key=lambda i: -i["tokens"])[:TOP]
    step = max(1, len(calls) // MAX_POINTS)
    series = [[c[0], c[1]] for c in calls[::step]]
    if series[-1][1] != total:
        series.append([calls[-1][0], total])
    return {
        "ok": True,
        "total": total,
        "overhead": round(overhead),
        "categories": [{"key": k, "tokens": round(v)} for k, v in cats.items()],
        "tools": sorted(({"name": k, "tokens": round(v[0]), "count": v[1]} for k, v in by_tool.items()),
                        key=lambda t: -t["tokens"])[:8],
        "top": [{"kind": i["kind"], "tool": i["tool"], "label": i["label"], "tokens": round(i["tokens"])}
                for i in top],
        "series": series,
        "calls": len(calls),
        "compactions": compactions,
    }


def main(argv) -> None:
    sid = argv[1] if len(argv) > 1 else ""
    if not re.fullmatch(r"[A-Za-z0-9-]{8,64}", sid):
        print(json.dumps({"ok": False, "error": "bad session id"}))
        return
    try:
        info = json.loads((CACHE / f"{sid}.json").read_text())
    except (OSError, ValueError):
        info = {}
    projects = Path.home() / ".claude/projects"
    path = Path(info.get("transcript") or next(projects.glob(f"*/{sid}.jsonl"), ""))
    if path.suffix != ".jsonl" or projects not in path.resolve().parents or not path.is_file():
        print(json.dumps({"ok": False, "error": "no transcript"}))
        return
    out = analyse(path, info.get("cwd") or "")
    out["session"] = info
    print(json.dumps(out, separators=(",", ":")))


if __name__ == "__main__":
    main(sys.argv)
