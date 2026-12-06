#!/usr/bin/env python3
"""Read-only trace of Mimir sessions for the improve-agent-efficiency skill.

Finds Claude Code and Codex sessions that invoked the mimir skill and prints a
compact timeline of what the orchestrator did and what it delegated: user turns,
its own tool calls, dispatches (Agent, SendMessage redirects, `codex exec`,
Herdr), each subagent's type, brief, tool use, errors, cost, and final report,
plus heuristic flags where the run likely went wrong. Flags are leads to check
in the transcript, not verdicts.

  trace_sessions.py list [--days N] [--home DIR]
  trace_sessions.py show SESSION [--home DIR] [--json] [--width N]

SESSION is a session id (or unique prefix) from `list`, or a transcript path.
Transcript formats are internal to each tool and change between versions; this
script skips what it cannot parse instead of failing.
"""

from __future__ import annotations

import argparse
import datetime as dt
import glob
import json
import os
import re
import sys
from typing import Any, Iterator, Optional

CLAUDE_DIR = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.expanduser("~/.claude")
CODEX_DIR = os.environ.get("CODEX_HOME") or os.path.expanduser("~/.codex")
MIMIR_TYPES = {"manager", "worker", "researcher", "codex-researcher"}
# Orchestrator tools that count as dispatching or bookkeeping, not task work.
DISPATCH_TOOLS = {"Agent", "Task", "SendMessage", "TaskStop", "ToolSearch", "Skill",
                  "ListAgents", "AskUserQuestion"}
CORRECTION = re.compile(
    r"^\s*(no\b|nope|don'?t|do not|stop|why (did|didn'?t|dont|don'?t|is|are|do)|"
    r"that'?s (not|wrong)|wrong|i (said|asked|meant|told)|not what|instead|"
    r"you (didn'?t|forgot|should))|\b\w*u don'?t need\b|\bi (don'?t|do not) (want|need)\b|"
    r"\bwhy (dont|don'?t|didn'?t|did|is|are)\b|\bnot what i\b", re.I)
# A shell call that hands work to another agent rather than doing it.
SHELL_DISPATCH = re.compile(r"(^|[;&|(]\s*|\n\s*)(cd [^;&]+&&\s*)?(codex exec|herdr )")


def records(path: str) -> Iterator[dict]:
    try:
        with open(path, errors="replace") as f:
            for line in f:
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                if isinstance(r, dict):
                    yield r
    except OSError:
        return


def short(text: Any, width: int) -> str:
    s = " ".join(str(text or "").split())
    return s if len(s) <= width else s[: width - 1] + "…"


def ts(r: dict) -> Optional[dt.datetime]:
    t = r.get("timestamp")
    if not isinstance(t, str):
        return None
    try:
        return dt.datetime.fromisoformat(t.replace("Z", "+00:00"))
    except ValueError:
        return None


def blocks(r: dict) -> list:
    c = (r.get("message") or {}).get("content")
    if isinstance(c, str):
        return [{"type": "text", "text": c}]
    return [b for b in c if isinstance(b, dict)] if isinstance(c, list) else []


def result_text(b: dict) -> str:
    c = b.get("content")
    if isinstance(c, list):
        return " ".join(x.get("text", "") for x in c if isinstance(x, dict))
    return str(c or "")


def mimir_home(arg: Optional[str]) -> str:
    return arg or os.environ.get("MIMIR_HOME") or os.path.expanduser("~/.mimir")


# --- discovery ---------------------------------------------------------------

def is_mimir_claude(path: str) -> bool:
    """The session ran /mimir or called the Skill tool for mimir itself."""
    for r in records(path):
        if r.get("isSidechain"):
            continue
        for b in blocks(r):
            if (r.get("type") == "user" and b.get("type") == "text"
                    and b.get("text", "").lstrip().startswith("<command-message>mimir")
                    or "<command-name>/mimir</command-name>" in b.get("text", "")[:200]):
                return True
            if (r.get("type") == "assistant" and b.get("type") == "tool_use"
                    and b.get("name") == "Skill"
                    and (b.get("input") or {}).get("skill") == "mimir"):
                return True
    return False


def has(path: str, needle: str) -> bool:
    try:
        with open(path, errors="replace") as f:
            return any(needle in line for line in f)
    except OSError:
        return False


def is_mimir_codex(path: str) -> bool:
    for r in records(path):
        p = r.get("payload") or {}
        if p.get("type") == "message" and p.get("role") == "user":
            text = " ".join(str(c.get("text", "")) for c in p.get("content") or []
                            if isinstance(c, dict))
            if "$mimir" in text or "skills/mimir/SKILL.md" in text:
                return True
    return False


def sessions(days: int) -> list[dict]:
    cutoff = dt.datetime.now().timestamp() - days * 86400
    out = []
    for path in glob.glob(os.path.join(CLAUDE_DIR, "projects", "*", "*.jsonl")):
        if os.path.getmtime(path) >= cutoff and has(path, "mimir") and is_mimir_claude(path):
            out.append({"tool": "claude", "path": path,
                        "id": os.path.basename(path)[:-6]})
    for path in glob.glob(os.path.join(CODEX_DIR, "sessions", "*", "*", "*",
                                       "rollout-*.jsonl")):
        if os.path.getmtime(path) >= cutoff and has(path, "mimir") and is_mimir_codex(path):
            m = re.search(r"([0-9a-f]{8}-[0-9a-f-]{27})\.jsonl$", path)
            out.append({"tool": "codex", "path": path,
                        "id": m.group(1) if m else os.path.basename(path)})
    out.sort(key=lambda s: os.path.getmtime(s["path"]), reverse=True)
    return out


def resolve(session: str, days: int = 3650) -> dict:
    if os.path.isfile(session):
        tool = "codex" if "/sessions/" in session and "rollout-" in session else "claude"
        return {"tool": tool, "path": session, "id": os.path.basename(session)[:-6]}
    hits = [s for s in sessions(days) if s["id"].startswith(session)]
    if len(hits) != 1:
        sys.exit("session %r: %s" % (session, "not found" if not hits else
                                     "ambiguous (%d matches)" % len(hits)))
    return hits[0]


def reviewed(home: str, sid: str) -> bool:
    return bool(glob.glob(os.path.join(home, "reviews", "*%s*.md" % sid[:8])))


# --- Claude Code -------------------------------------------------------------

def summarize_agent(path: str) -> dict:
    """Tool use, errors, tokens, duration, and final report of one subagent."""
    tools: dict[str, int] = {}
    errors, tokens, first, last, final, followups = 0, 0, None, None, "", 0
    dispatched: list[str] = []
    n_user = 0
    for r in records(path):
        t = ts(r)
        if t:
            first, last = first or t, t
        if r.get("type") == "assistant":
            u = (r.get("message") or {}).get("usage") or {}
            tokens += sum(int(u.get(k) or 0) for k in (
                "input_tokens", "output_tokens", "cache_creation_input_tokens"))
            for b in blocks(r):
                if b.get("type") == "tool_use":
                    tools[b.get("name", "?")] = tools.get(b.get("name", "?"), 0) + 1
                    if b.get("name") in ("Agent", "Task"):
                        dispatched.append(str(b.get("id")))
                elif b.get("type") == "text" and b.get("text", "").strip():
                    final = b["text"]
        elif r.get("type") == "user":
            for b in blocks(r):
                if b.get("type") == "tool_result" and b.get("is_error"):
                    errors += 1
                elif b.get("type") == "text" and not r.get("isMeta"):
                    n_user += 1
    followups = max(0, n_user - 1)  # the first user message is the brief
    return {"tools": tools, "errors": errors, "tokens": tokens, "final": final,
            "minutes": round((last - first).total_seconds() / 60, 1) if first and last else None,
            "followups": followups, "dispatched": dispatched,
            "blocked": "BLOCKED:" in final}


def trace_claude(sess: dict, width: int) -> dict:
    path = sess["path"]
    sub_dir = path[:-6] + "/subagents"
    metas = {}
    for m in glob.glob(os.path.join(sub_dir, "agent-*.meta.json")):
        aid = os.path.basename(m)[len("agent-"):-len(".meta.json")]
        try:
            with open(m) as f:
                metas[aid] = json.load(f)
        except (OSError, ValueError):
            metas[aid] = {}
    by_tool_use = {m.get("toolUseId"): aid for aid, m in metas.items() if m.get("toolUseId")}

    events, flags = [], []
    pending: dict[str, dict] = {}  # tool_use id -> dispatch event
    n = 0
    own_tools: dict[str, int] = {}
    for r in records(path):
        kind = r.get("type")
        if kind == "assistant":
            for b in blocks(r):
                if b.get("type") == "text" and b.get("text", "").strip():
                    n += 1
                    events.append({"n": n, "kind": "reply", "text": short(b["text"], width)})
                elif b.get("type") == "tool_use":
                    name, inp = b.get("name", "?"), b.get("input") or {}
                    own_tools[name] = own_tools.get(name, 0) + 1
                    n += 1
                    if name in ("Agent", "Task"):
                        ev = {"n": n, "kind": "dispatch",
                              "type": inp.get("subagent_type") or "(default)",
                              "description": inp.get("description"),
                              "background": inp.get("run_in_background"),
                              "brief_chars": len(str(inp.get("prompt") or "")),
                              "brief": short(inp.get("prompt"), width * 2),
                              "agent_id": by_tool_use.get(b.get("id"))}
                        pending[str(b.get("id"))] = ev
                        if ev["type"] not in MIMIR_TYPES:
                            flags.append("#%d dispatched type %r, not a Mimir agent type "
                                         "(manager/worker/researcher/codex-researcher)"
                                         % (n, ev["type"]))
                        events.append(ev)
                    elif name == "SendMessage":
                        events.append({"n": n, "kind": "redirect", "to": inp.get("to"),
                                       "text": short(inp.get("message") or inp.get("summary"), width)})
                        flags.append("#%d mid-flight message to %s: was the brief missing "
                                     "this?" % (n, inp.get("to")))
                    else:
                        cmd = str(inp.get("command") or inp.get("file_path") or
                                  inp.get("pattern") or inp.get("query") or "")
                        dispatchy = name == "Bash" and SHELL_DISPATCH.search(cmd)
                        notes = ".mimir" in cmd or "MIMIR_HOME" in cmd
                        events.append({"n": n, "kind": "dispatch" if dispatchy else "tool",
                                       "tool": name, "text": short(cmd, width)})
                        if name not in DISPATCH_TOOLS and not dispatchy and not notes:
                            flags.append("#%d orchestrator did task work itself: %s %s"
                                         % (n, name, short(cmd, 80)))
        elif kind == "user":
            for b in blocks(r):
                if b.get("type") == "tool_result":
                    ev = pending.get(str(b.get("tool_use_id")))
                    tur = r.get("toolUseResult")
                    if ev and isinstance(tur, dict) and tur.get("agentId"):
                        ev["agent_id"] = ev["agent_id"] or tur["agentId"]
                    if b.get("is_error"):
                        flags.append("tool error after #%d: %s" % (n, short(result_text(b), 100)))
                elif b.get("type") == "text":
                    text = b.get("text", "")
                    if "<agent-message" in text or "task-notification" in text:
                        n += 1
                        m = re.search(r'from="([^"]+)"', text)
                        events.append({"n": n, "kind": "hand-back",
                                       "from": m.group(1) if m else "?"})
                    elif r.get("isMeta") or text.startswith(("<system-reminder>",
                                                             "<command-", "Base directory")):
                        continue
                    else:
                        n += 1
                        events.append({"n": n, "kind": "user", "text": short(text, width)})
                        if CORRECTION.search(text):
                            flags.append("#%d user pushback or correction: %s"
                                         % (n, short(text, 100)))

    agents = {}
    for aid in metas:
        s = summarize_agent(os.path.join(sub_dir, "agent-%s.jsonl" % aid))
        m = metas[aid]
        s.update({"type": m.get("agentType"), "description": m.get("description"),
                  "depth": m.get("spawnDepth"), "model": m.get("pickedEffortModel"),
                  "finished": m.get("finished")})
        s["final"] = short(s["final"], width * 3)
        agents[aid] = s
        if s["blocked"]:
            flags.append("agent %s returned BLOCKED" % aid)
        if s["errors"] >= 3:
            flags.append("agent %s hit %d tool errors" % (aid, s["errors"]))
        if s["followups"]:
            flags.append("agent %s needed %d follow-up message(s)" % (aid, s["followups"]))
    # Parent of nested agents: the transcript that holds the dispatching tool use.
    for aid, s in agents.items():
        for tid in s.pop("dispatched"):
            child = by_tool_use.get(tid)
            if child in agents:
                agents[child]["parent"] = aid
    return {"session": sess, "own_tools": own_tools, "events": events,
            "agents": agents, "flags": flags}


# --- Codex -------------------------------------------------------------------

def trace_codex(sess: dict, width: int) -> dict:
    events, flags, own_tools = [], [], {}
    n = 0
    for r in records(sess["path"]):
        if r.get("type") != "response_item":
            continue
        p = r.get("payload") or {}
        t = p.get("type")
        if t == "message" and p.get("role") in ("user", "assistant"):
            text = " ".join(str(c.get("text", "")) for c in p.get("content") or []
                            if isinstance(c, dict))
            if not text.strip() or text.lstrip().startswith(("<environment_context",
                                                            "<user_instructions", "# AGENTS.md")):
                continue
            n += 1
            role = p["role"]
            events.append({"n": n, "kind": "user" if role == "user" else "reply",
                           "text": short(text, width)})
            if role == "user" and CORRECTION.search(text):
                flags.append("#%d user pushback or correction: %s" % (n, short(text, 100)))
        elif t in ("function_call", "custom_tool_call"):
            name = p.get("name", "?")
            own_tools[name] = own_tools.get(name, 0) + 1
            n += 1
            args = p.get("arguments") or p.get("input") or ""
            try:
                parsed = json.loads(args) if isinstance(args, str) else args
            except ValueError:
                parsed = None
            if isinstance(parsed, dict):  # shell calls carry the command in cmd/command
                cmd = parsed.get("cmd") or parsed.get("command")
                if cmd:
                    args = " ".join(cmd) if isinstance(cmd, list) else str(cmd)
            dispatchy = bool(SHELL_DISPATCH.search(str(args)))
            events.append({"n": n, "kind": "dispatch" if dispatchy else "tool",
                           "tool": name, "text": short(args, width)})
    return {"session": sess, "own_tools": own_tools, "events": events,
            "agents": {}, "flags": flags}


# --- output ------------------------------------------------------------------

def render(t: dict) -> str:
    s = t["session"]
    out = ["%s session %s" % (s["tool"], s["id"]), "transcript: %s" % s["path"],
           "orchestrator tool calls: %s" % ", ".join(
               "%s %d" % kv for kv in sorted(t["own_tools"].items(), key=lambda kv: -kv[1])),
           "", "Timeline:"]
    for e in t["events"]:
        k = e["kind"]
        if k == "dispatch" and "type" in e:
            out.append("#%d DISPATCH %s -> agent %s%s: %s (brief %d chars)" % (
                e["n"], e["type"], e.get("agent_id") or "?",
                " bg" if e.get("background") in (True, "true") else "",
                e.get("description") or "", e["brief_chars"]))
            out.append("     brief: %s" % e["brief"])
        elif k == "redirect":
            out.append("#%d REDIRECT -> %s: %s" % (e["n"], e["to"], e["text"]))
        elif k == "hand-back":
            out.append("#%d HAND-BACK from %s" % (e["n"], e["from"]))
        elif k in ("tool", "dispatch"):
            out.append("#%d %s %s: %s" % (e["n"], "DISPATCH" if k == "dispatch" else "tool",
                                          e["tool"], e["text"]))
        else:
            out.append("#%d %s: %s" % (e["n"], k.upper(), e["text"]))
    if t["agents"]:
        out += ["", "Agents:"]
        for aid, a in t["agents"].items():
            out.append("%s [%s, depth %s%s] %s: %s min, %s tokens, %d errors, %d follow-ups" % (
                aid, a["type"], a["depth"], ", parent " + a["parent"] if a.get("parent") else "",
                a["description"], a["minutes"], a["tokens"], a["errors"], a["followups"]))
            out.append("     tools: %s" % ", ".join("%s %d" % kv for kv in sorted(
                a["tools"].items(), key=lambda kv: -kv[1])))
            out.append("     report: %s" % a["final"])
    out += ["", "Flags (leads to verify, not verdicts):"]
    out += ["- " + f for f in t["flags"]] or ["- none"]
    return "\n".join(out)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    ls = sub.add_parser("list", help="Mimir sessions, newest first")
    ls.add_argument("--days", type=int, default=7)
    ls.add_argument("--home")
    sh = sub.add_parser("show", help="timeline, agents, and flags for one session")
    sh.add_argument("session")
    sh.add_argument("--home")
    sh.add_argument("--json", action="store_true")
    sh.add_argument("--width", type=int, default=160)
    args = ap.parse_args(argv)
    home = mimir_home(args.home)

    if args.cmd == "list":
        found = sessions(args.days)
        if not found:
            print("no Mimir sessions in the last %d days" % args.days)
        for s in found:
            mtime = dt.datetime.fromtimestamp(os.path.getmtime(s["path"]))
            print("%s  %-6s %s  %s%s" % (
                mtime.strftime("%Y-%m-%d %H:%M"), s["tool"], s["id"],
                os.path.basename(os.path.dirname(s["path"])) if s["tool"] == "claude" else "",
                "  (reviewed)" if reviewed(home, s["id"]) else ""))
        return 0

    sess = resolve(args.session)
    t = trace_claude(sess, args.width) if sess["tool"] == "claude" else trace_codex(sess, args.width)
    print(json.dumps(t, indent=1, default=str) if args.json else render(t))
    return 0


if __name__ == "__main__":
    sys.exit(main())
