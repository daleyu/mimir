#!/usr/bin/env python3
"""Read-only status sweep for the todos skill.

Collects live state (in-session agents, Herdr agents and machines, Mimir-home
notes and plans, Org topics file, git state of configured repos, optional
Org TODOs) and prints
a compact report grouped as Running / Needs you / Stale / Done since last
check, plus Reconcile hints for the notes. Nothing here edits notes or repos;
the only file written is the snapshot behind "Done since last check", kept in
HOME/.cache/todos-last.json so it never dirties the notes (skip it with
--no-snapshot).

  sweep.py [--home DIR] [--topics FILE] [--agents FILE] [--json] [--no-snapshot]
           [--today YYYY-MM-DD]

--topics defaults to $MIMIR_TOPICS, else ${NOTES_DIR:-~/notes}/mimir/topics.org.

--agents FILE is a JSON list of in-session background agents supplied by the
caller: [{"name": ..., "status": "running|completed|failed|killed",
"objective": ...}]. Only the session that launched them can list them.
"""

from __future__ import annotations

import argparse
import datetime as dt
import glob
import json
import os
import re
import shutil
import subprocess
import sys
from typing import Any, Optional, TypedDict

DATE = re.compile(r"\b(\d{4}-\d{2}-\d{2})\b")
ORG_TS = re.compile(r"(SCHEDULED|DEADLINE): <(\d{4}-\d{2}-\d{2})")
DEFAULTS = {"repos": [], "org_files": [], "stale_after_days": 1, "herdr_machines": True}
# state.md sections whose undated bullets count as stale (time-sensitive).
TIME_SENSITIVE = {"active managers", "projects", "recent results (managers done)"}
TOPIC_STATUSES = ("backlog", "in-progress", "needs-you", "in-review", "waiting-merge", "done")
FINISHED = {"completed", "done", "failed", "killed", "stopped", "cancelled"}


class HerdrAgent(TypedDict):
    name: str
    kind: str
    status: str
    where: str
    title: str


class Herdr(TypedDict):
    agents: list[HerdrAgent]
    errors: list[str]
    skipped: Optional[str]  # reason the whole source was skipped


def run(cmd: list[str], timeout: int = 10) -> tuple[Optional[str], Optional[str]]:
    """Run a read-only command; return (stdout, error) and never raise."""
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout,
                           stdin=subprocess.DEVNULL)
    except (OSError, subprocess.TimeoutExpired) as e:
        return None, type(e).__name__
    if p.returncode != 0:
        return None, (p.stderr.strip().splitlines() or ["exit %d" % p.returncode])[-1][:120]
    return p.stdout, None


def parse_json(raw: Optional[str]) -> Any:
    """Parse command output; None when it is missing or not JSON."""
    try:
        return json.loads(raw) if raw else None
    except ValueError:
        return None


def dig(obj: Any, *keys: str) -> list:
    """obj[k1][k2]... as a list, [] when any level is missing or the wrong type."""
    for k in keys:
        obj = obj.get(k) if isinstance(obj, dict) else None
    return obj if isinstance(obj, list) else []


def load_json(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def read_lines(path):
    with open(path) as f:
        return f.read().splitlines()


def age_days(date_str: str, today: dt.date) -> Optional[int]:
    try:
        return (today - dt.date.fromisoformat(date_str)).days
    except ValueError:
        return None


# --- sources ---------------------------------------------------------------

def herdr_agents(cfg: dict[str, Any]) -> Herdr:
    if os.environ.get("HERDR_ENV") != "1" or not shutil.which("herdr"):
        return {"agents": [], "errors": [], "skipped": "not inside Herdr"}
    out: Herdr = {"agents": [], "errors": [], "skipped": None}
    targets: list[Optional[str]] = [None]
    if cfg.get("herdr_machines"):
        raw, err = run(["herdr", "machine", "list", "--json"])
        machines = parse_json(raw)
        if isinstance(machines, dict):
            machines = dig(machines, "result", "machines")
        elif not isinstance(machines, list):
            out["errors"].append("machine list: %s" % (err or "not JSON"))
            machines = []
        for m in machines:
            if isinstance(m, dict) and m.get("enabled", True) is not False:
                targets.append(m.get("id") or m.get("label"))
    self_pane = os.environ.get("HERDR_PANE_ID")
    for machine in targets:
        prefix = ["herdr"] + (["--machine", machine] if machine else [])
        raw, err = run(prefix + ["agent", "list"], timeout=10 if machine is None else 15)
        if raw is None:
            out["errors"].append("%s: %s" % (machine or "local", err or "no output"))
            continue
        parsed = parse_json(raw)
        if not isinstance(parsed, dict):
            out["errors"].append("%s: agent list not JSON" % (machine or "local"))
            continue
        labels: dict[str, str] = {}
        wraw, _ = run(prefix + ["workspace", "list"])
        for w in dig(parse_json(wraw), "result", "workspaces"):
            if isinstance(w, dict):
                labels[str(w.get("workspace_id"))] = str(w.get("label") or w.get("workspace_id"))
        for a in dig(parsed, "result", "agents"):
            if not isinstance(a, dict):
                continue
            if machine is None and a.get("pane_id") == self_pane:
                continue
            ws = str(a.get("workspace_id") or "?")
            out["agents"].append({
                "name": str(a.get("name") or a.get("pane_id") or "?"),
                "kind": str(a.get("agent") or "?"),
                "status": str(a.get("agent_status") or "unknown"),
                "where": "%s%s" % (machine + ":" if machine else "",
                                   labels.get(ws) or ws),
                "title": str(a.get("terminal_title_stripped") or ""),
            })
    return out


def parse_notes(home, today, stale_days):
    """Bullets of state.md and queue.md with section, line, and latest date."""
    items = []
    for fname in ("state.md", "queue.md"):
        path = os.path.join(home, "notes", fname)
        try:
            lines = read_lines(path)
        except OSError:
            continue
        section = "queue" if fname == "queue.md" else ""
        cur = None
        for i, line in enumerate(lines, 1):
            if line.startswith("## "):
                section, cur = line[3:].strip().lower(), None
            elif line.startswith("- "):
                cur = {"file": fname, "line": i, "section": section, "text": line[2:].strip()}
                items.append(cur)
            elif cur and line.startswith("  ") and line.strip():
                cur["text"] += " " + line.strip()
            else:
                cur = None
    for it in items:
        dates = DATE.findall(it["text"])
        it["date"] = max(dates) if dates else None
        it["age"] = age_days(it["date"], today) if it["date"] else None
        undated_matters = it["section"] in TIME_SENSITIVE or it["section"] == "queue"
        it["stale"] = (it["age"] is not None and it["age"] > stale_days) or (
            it["date"] is None and undated_matters)
        name = re.split(r"[ (:]", it["text"], maxsplit=1)[0].strip("`*")
        it["name"] = name
    return items


def parse_plans(home):
    plans = []
    for path in sorted(glob.glob(os.path.join(home, "plans", "*.org"))):
        try:
            lines = read_lines(path)
        except OSError:
            continue
        p = {"file": os.path.basename(path), "status": None, "feedback": [], "questions": []}
        for line in lines:
            m = re.match(r"#\+STATUS:\s*(\S+)", line)
            if m:
                p["status"] = m.group(1)
            m = re.match(r"\*+ (FEEDBACK|QUESTION)\s+(.*)", line)
            if m:
                (p["feedback"] if m.group(1) == "FEEDBACK" else p["questions"]).append(m.group(2).strip())
            m = re.match(r"\s*# FEEDBACK:\s*(.*)", line)
            if m and m.group(1).strip():
                p["feedback"].append(m.group(1).strip())
        # The plan template's sample heading is not real feedback.
        p["feedback"] = [f for f in p["feedback"] if f != "Example (delete me)"]
        plans.append(p)
    return plans


def repo_state(path: str) -> dict[str, Any]:
    full = os.path.expanduser(path)
    raw, err = run(["git", "-C", full, "status", "--porcelain=v2", "--branch"])
    if raw is None:
        return {"repo": path, "error": err or "git failed"}
    r: dict[str, Any] = {"repo": path, "branch": None, "dirty": 0, "ahead": 0, "behind": 0,
         "upstream": False, "unpushed_branches": []}
    for line in raw.splitlines():
        if line.startswith("# branch.head "):
            r["branch"] = line.split(" ", 2)[2]
        elif line.startswith("# branch.upstream "):
            r["upstream"] = True
        elif line.startswith("# branch.ab "):
            a, b = line.split()[2:4]
            r["ahead"], r["behind"] = int(a), -int(b)
        elif not line.startswith("#"):
            r["dirty"] += 1
    refs, _ = run(["git", "-C", full, "for-each-ref",
                   "--format=%(refname:short)\t%(upstream:track)", "refs/heads"])
    for line in (refs or "").splitlines():
        name, _, track = line.partition("\t")
        if "ahead" in track and name != r["branch"]:
            r["unpushed_branches"].append(name)
    return r


def org_todos(paths, today):
    out = []
    for path in paths:
        for f in sorted(glob.glob(os.path.expanduser(path), recursive=True)):
            try:
                lines = read_lines(f)
            except OSError:
                continue
            open_kw = {"TODO", "NEXT", "WAITING"}
            for line in lines:
                m = re.match(r"#\+TODO:(.*)", line)
                if m:
                    words = m.group(1).split("|")[0].split()
                    open_kw |= {re.sub(r"\(.*\)", "", w) for w in words}
            cur = None
            for line in lines:
                m = re.match(r"\*+ (\S+) (.*)", line)
                if m:
                    cur = None
                    if m.group(1) in open_kw:
                        title = re.sub(r"\s+:[\w:@]+:\s*$", "", m.group(2)).strip()
                        cur = {"file": os.path.basename(f), "kw": m.group(1), "title": title, "due": None}
                        out.append(cur)
                elif cur:
                    for kind, d in ORG_TS.findall(line):
                        age = age_days(d, today)
                        if age is not None and age >= 0:
                            cur["due"] = "%s %s" % (kind.lower(), d)
    return out


def topics_path(arg: Optional[str] = None) -> str:
    if arg:
        return os.path.expanduser(arg)
    if os.environ.get("MIMIR_TOPICS"):
        return os.path.expanduser(os.environ["MIMIR_TOPICS"])
    notes = os.environ.get("NOTES_DIR") or "~/notes"
    return os.path.join(os.path.expanduser(notes), "mimir", "topics.org")


def tilde(path: str) -> str:
    home = os.path.expanduser("~")
    return "~" + path[len(home):] if path.startswith(home + os.sep) else path


def parse_topics(path):
    """Topics of the Org topics file: id, title, status, updated date, open
    actions, questions, and feedback. None when the file is missing."""
    try:
        lines = read_lines(path)
    except OSError:
        return None
    topics, cur, section = [], None, None
    for line in lines:
        if line.startswith("* "):
            title = re.sub(r"\s+:[\w:@]+:\s*$", "", line[2:]).strip()
            cur = {"title": title, "id": None, "status": "backlog", "updated": None,
                   "actions": [], "questions": [], "feedback": []}
            topics.append(cur)
            section = None
            continue
        if cur is None:
            continue
        if line.startswith("** "):
            section = line[3:].strip().lower()
            continue
        m = re.match(r"\*\*\* (TODO|QUESTION|FEEDBACK)\s+(.*)", line)
        if m:
            kind = {"TODO": "actions", "QUESTION": "questions", "FEEDBACK": "feedback"}[m.group(1)]
            if section == {"actions": "actions", "questions": "questions",
                           "feedback": "comments"}[kind]:
                cur[kind].append(m.group(2).strip())
            continue
        m = re.match(r"\s*:(ID|STATUS|UPDATED):\s*(.*)", line)
        if m and section is None:
            key, val = m.group(1).lower(), m.group(2).strip()
            if key == "updated":
                d = DATE.search(val)
                cur["updated"] = d.group(1) if d else None
            elif val:
                cur[key] = val.lower() if key == "status" else val
    for t in topics:
        if t["status"] not in TOPIC_STATUSES:
            t["status"] = "backlog"
        t["id"] = t["id"] or re.sub(r"[^a-z0-9]+", "-", t["title"].lower()).strip("-")
    return topics


# --- report ----------------------------------------------------------------

def snapshot_path(home: str) -> str:
    return os.path.join(home, ".cache", "todos-last.json")


def build(home, cfg, agents_in, today, snapshot, topics_file=None):
    stale_days = int(cfg.get("stale_after_days", 1))
    tpath = topics_path(topics_file)
    topics = parse_topics(tpath)
    herdr = herdr_agents(cfg)
    notes = parse_notes(home, today, stale_days)
    plans = parse_plans(home)
    repos = [repo_state(p) for p in cfg.get("repos", [])]
    org = org_todos(cfg.get("org_files", []), today)

    live = {}  # key -> status, for the snapshot
    running, needs, done, stale, reconcile, notes_out = [], [], [], [], [], []
    for a in agents_in or []:
        key = "session:" + str(a.get("name"))
        status = str(a.get("status", "unknown")).lower()
        live[key] = status
        line = "%s (subagent) %s: %s" % (a.get("name"), status, a.get("objective", ""))
        if status in FINISHED:
            done.append((line.rstrip(": "), key))
        else:
            running.append(line.rstrip(": "))
    for a in herdr["agents"]:
        key = "herdr:%s/%s" % (a["where"], a["name"])
        live[key] = a["status"]
        line = "%s [%s @ %s] %s %s" % (a["name"], a["kind"], a["where"], a["status"], a["title"])
        if a["status"] == "blocked":
            needs.append("blocked: " + line.strip())
        elif a["status"] == "working":
            running.append(line.strip())
    for p in plans:
        if p["status"] in ("DONE", "DROPPED"):
            continue
        if p["status"] == "REVIEW":
            needs.append("plan in REVIEW: plans/%s" % p["file"])
        if p["feedback"]:
            needs.append("open FEEDBACK (%d) in plans/%s: %s" % (
                len(p["feedback"]), p["file"], "; ".join(p["feedback"][:3])))
        if p["questions"]:
            needs.append("open QUESTION (%d) in plans/%s: %s" % (
                len(p["questions"]), p["file"], "; ".join(p["questions"][:3])))
    for t in topics or []:
        ref = "%s (%s)" % (t["title"][:80], t["id"])
        if t["status"] == "needs-you":
            needs.append("topic needs you: %s%s" % (
                ref, ", %d open actions" % len(t["actions"]) if t["actions"] else ""))
        if t["questions"]:
            needs.append("open QUESTION (%d) in topic %s: %s" % (
                len(t["questions"]), t["id"], "; ".join(q[:80] for q in t["questions"][:3])))
        if t["feedback"]:
            needs.append("open FEEDBACK (%d) in topic %s: %s" % (
                len(t["feedback"]), t["id"], "; ".join(f[:80] for f in t["feedback"][:3])))
        if t["status"] != "done":
            age = age_days(t["updated"], today) if t["updated"] else None
            if age is None or age > stale_days:
                stale.append("topic %s [%s] %s" % (
                    ref, t["status"], "%dd old" % age if age is not None else "no :UPDATED:"))
    for it in notes:
        if it["file"] == "queue.md":
            needs.append("queue: %s" % it["text"][:140])
    for r in repos:
        if "error" in r:
            notes_out.append("repo %s: %s" % (r["repo"], r["error"]))
            continue
        bits = []
        if r["dirty"]:
            bits.append("%d dirty" % r["dirty"])
        if r["ahead"]:
            bits.append("%d unpushed on %s" % (r["ahead"], r["branch"]))
        elif not r["upstream"] and r["branch"] not in (None, "(detached)"):
            bits.append("%s has no upstream" % r["branch"])
        if r["behind"]:
            bits.append("%d behind" % r["behind"])
        if r["unpushed_branches"]:
            bits.append("unpushed branches: " + ", ".join(r["unpushed_branches"][:5]))
        if bits:
            needs.append("repo %s: %s" % (r["repo"], ", ".join(bits)))
    for t in org:
        if t["due"] or t["kw"] in ("NEXT", "WAITING"):
            needs.append("org %s %s%s (%s)" % (t["kw"], t["title"][:80],
                                              " [%s]" % t["due"] if t["due"] else "", t["file"]))

    # Managers listed in state.md vs. live sources.
    session_status = {k.split(":", 1)[1]: v for k, v in live.items() if k.startswith("session:")}
    for it in notes:
        if it["section"] != "active managers":
            # Queue items are already listed under Needs you.
            if it["stale"] and it["file"] != "queue.md":
                stale.append("%s:%d [%s] %s%s" % (
                    it["file"], it["line"], it["section"] or "-",
                    "%dd old: " % it["age"] if it["age"] is not None else "undated: ",
                    it["text"][:120]))
            continue
        st = session_status.get(it["name"])
        ref = "state.md:%d %s" % (it["line"], it["name"])
        if st in FINISHED:
            reconcile.append("%s finished (%s): move to Recent results with the outcome" % (ref, st))
        elif st is None and agents_in is not None:
            reconcile.append("%s not live in this session: confirm it ended, then move or recreate" % ref)
        elif it["stale"]:
            stale.append("%s last signal %s" % (ref, it["date"] or "undated"))

    prev = load_json(snapshot_path(home), {})
    if not isinstance(prev, dict):
        prev = {}
    prev_agents = prev.get("agents") or {}
    # Report a finished agent only the first time it is seen finished.
    done = [d for d, key in done if prev_agents.get(key) not in FINISHED]
    for key, old in prev_agents.items():
        if key not in live and old not in FINISHED:
            done.append("%s: was %s, now gone" % (key, old))
    plan_status = {p["file"]: p["status"] for p in plans}
    for f, old in (prev.get("plans") or {}).items():
        if plan_status.get(f) != old:
            done.append("plans/%s: %s -> %s" % (f, old, plan_status.get(f, "removed")))
    topic_status = {t["id"]: t["status"] for t in topics or []}
    for tid, old in (prev.get("topics") or {}).items():
        if topic_status.get(tid) != old:
            done.append("topic %s: %s -> %s" % (tid, old, topic_status.get(tid, "removed")))
    for a in herdr["agents"]:
        key = "herdr:%s/%s" % (a["where"], a["name"])
        if a["status"] == "done" and prev_agents.get(key) != "done":
            done.append("%s [%s @ %s] done, unseen" % (a["name"], a["kind"], a["where"]))

    if agents_in is None:
        notes_out.append("in-session agents: not supplied (pass --agents)")
    idle = [a for a in herdr["agents"] if a["status"] in ("idle", "unknown")]
    if idle:
        notes_out.append("herdr: %d idle or unclassified agents (%s)" % (
            len(idle), ", ".join(sorted({a["where"] for a in idle}))[:120]))
    if herdr["skipped"]:
        notes_out.append("herdr: " + herdr["skipped"])
    notes_out += ["herdr " + e for e in herdr["errors"]]
    if topics is None:
        notes_out.append("no topics file at %s: topic checks off" % tilde(tpath))
    if not os.path.exists(os.path.join(home, "todos.json")):
        notes_out.append("no todos.json in the Mimir home: repo and Org checks off")

    if snapshot:
        try:
            os.makedirs(os.path.dirname(snapshot_path(home)), exist_ok=True)
            with open(snapshot_path(home), "w") as f:
                json.dump({"at": today.isoformat(), "agents": live, "plans": plan_status,
                           "topics": topic_status}, f, indent=1)
        except OSError as e:
            notes_out.append("snapshot not saved: %s" % e)

    return {
        "today": today.isoformat(), "since": prev.get("at"),
        "groups": {"Running": running, "Needs you": needs, "Stale": stale,
                   "Done since last check": done, "Reconcile": reconcile, "Notes": notes_out},
        "sources": {"herdr": herdr, "notes": notes, "plans": plans, "topics": topics,
                    "repos": repos, "org": org},
    }


def render(result):
    out = ["Sweep %s (last check %s)" % (result["today"], result["since"] or "never")]
    for name, items in result["groups"].items():
        if items:
            out.append("%s:" % name)
            out += ["- " + i for i in items]
    if len(out) == 1:
        out.append("Nothing running, nothing open.")
    return "\n".join(out)


def main(argv=None):
    ap = argparse.ArgumentParser(description=(__doc__ or "Status sweep").splitlines()[0])
    ap.add_argument("--home", default=os.environ.get("MIMIR_HOME") or os.path.expanduser("~/.mimir"))
    ap.add_argument("--topics", help="Org topics file (default: $MIMIR_TOPICS, "
                    "else ${NOTES_DIR:-~/notes}/mimir/topics.org)")
    ap.add_argument("--agents", help="JSON list of in-session background agents")
    ap.add_argument("--json", action="store_true", help="print full JSON instead of the report")
    ap.add_argument("--no-snapshot", action="store_true", help="do not update notes/todos-last.json")
    ap.add_argument("--today", help=argparse.SUPPRESS)
    args = ap.parse_args(argv)
    today = dt.date.fromisoformat(args.today) if args.today else dt.date.today()
    cfg = dict(DEFAULTS, **load_json(os.path.join(args.home, "todos.json"), {}))
    agents_in = None
    if args.agents:
        agents_in = load_json(args.agents, None)
        if not isinstance(agents_in, list) or not all(isinstance(a, dict) for a in agents_in):
            ap.error("--agents %s: not a readable JSON list of objects" % args.agents)
    result = build(args.home, cfg, agents_in, today,
                   snapshot=not args.no_snapshot and os.path.isdir(args.home),
                   topics_file=args.topics)
    print(json.dumps(result, indent=1) if args.json else render(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
