#!/usr/bin/env python3
"""Narrow Org parser and editor for the topic board's topics.org schema.

The file is kept as a list of lines; parsing records line spans and every edit
replaces or inserts only the lines it touches, so parse -> serialize with no
edits is byte-identical. Edits take and return the whole text; callers write it
back with atomic_write().

  orgtopics.py FILE        print the parsed topics as JSON
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import sys
from dataclasses import dataclass, field
from typing import Optional

STATUSES = [
    ("backlog", "Backlog"),
    ("in-progress", "In progress"),
    ("needs-you", "Needs you"),
    ("in-review", "In review"),
    ("waiting-merge", "Waiting on merge"),
    ("done", "Done"),
]
STATUS_IDS = [s for s, _ in STATUSES]
KNOWN = {"tl;dr": "tldr", "tldr": "tldr", "actions": "actions", "questions": "questions",
         "comments": "comments", "log": "log"}
SECTION_TITLES = {"tldr": "TL;DR", "actions": "Actions", "questions": "Questions",
                  "comments": "Comments", "log": "Log"}
HIDDEN_PROPS = {"ID", "STATUS", "UPDATED"}
DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]

HEADING = re.compile(r"^(\*+) +(.*?)[ \t]*\r?\n?$")
TAGS = re.compile(r"[ \t]+:[\w@#%:]+:$")
PROP = re.compile(r"^[ \t]*:([^:\s]+):(?:[ \t]+(.*?))?[ \t]*\r?\n?$")
PLANNING = re.compile(r"^[ \t]*(SCHEDULED|DEADLINE|CLOSED):")
TS_PREFIX = re.compile(r"^\[([^\]]+)\][ \t]*(.*)$")
ANCHOR_PREFIX = re.compile(r"^(\S+):\s+(.*)$")
FILE_LINK = re.compile(r"^\[\[(?:file:)?([^\]]+)\](?:\[[^\]]*\])?\]$")


class TopicError(KeyError):
    """Raised when a topic or item does not exist."""


@dataclass
class Item:
    start: int
    end: int
    level: int
    title: str


@dataclass
class Section:
    title: str
    key: Optional[str]
    start: int
    end: int


@dataclass
class Topic:
    title: str
    start: int
    end: int
    drawer: Optional[tuple[int, int]]
    props: dict[str, str]
    sections: list[Section] = field(default_factory=list)
    tags: list[str] = field(default_factory=list)

    @property
    def id(self) -> str:
        return self.props.get("ID") or slug(self.title)

    @property
    def status(self) -> str:
        s = (self.props.get("STATUS") or "").strip().lower()
        return s if s in STATUS_IDS else "backlog"

    def section(self, key: str) -> Optional[Section]:
        return next((s for s in self.sections if s.key == key), None)


@dataclass
class Doc:
    lines: list[str]
    topics: list[Topic]

    def topic(self, tid: str) -> Topic:
        for t in self.topics:
            if t.id == tid:
                return t
        raise TopicError(tid)


def slug(title: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-") or "topic"


def timestamp(now: Optional[dt.datetime] = None) -> str:
    """Org inactive timestamp body, e.g. '2026-12-12 Sat 16:00' (locale independent)."""
    now = now or dt.datetime.now()
    return "%s %s %s" % (now.strftime("%Y-%m-%d"), DAYS[now.weekday()], now.strftime("%H:%M"))


def split_lines(text: str) -> list[str]:
    """Split on '\\n' only, keeping line ends, so ''.join() restores the text exactly."""
    return re.findall(r"[^\n]*\n|[^\n]+$", text)


def heading(line: str) -> Optional[tuple[int, str]]:
    m = HEADING.match(line)
    return (len(m.group(1)), m.group(2)) if m else None


def find_drawer(lines: list[str], h: int, end: int) -> Optional[tuple[int, int]]:
    """(start, end) line indices of the property drawer right after heading h."""
    j = h + 1
    if j < end and PLANNING.match(lines[j]):
        j += 1
    if j >= end or lines[j].strip().upper() != ":PROPERTIES:":
        return None
    for k in range(j + 1, end):
        if lines[k].strip().upper() == ":END:":
            return j, k
        if heading(lines[k]):
            break
    return None


def drawer_props(lines: list[str], drawer: Optional[tuple[int, int]]) -> dict[str, str]:
    props: dict[str, str] = {}
    if drawer:
        for line in lines[drawer[0] + 1:drawer[1]]:
            m = PROP.match(line)
            if m:
                props.setdefault(m.group(1).upper(), m.group(2) or "")
    return props


def children(lines: list[str], start: int, end: int, level: int) -> list[Item]:
    """Headings of exactly `level` in (start, end), each with its span."""
    items: list[Item] = []
    for i in range(start + 1, end):
        h = heading(lines[i])
        if not h or h[0] > level:
            continue
        if items:
            items[-1].end = i
        if h[0] < level:
            break
        items.append(Item(i, end, level, h[1]))
    return items


def parse(text: str) -> Doc:
    lines = split_lines(text)
    starts = [i for i, line in enumerate(lines) if (h := heading(line)) and h[0] == 1]
    topics = []
    for n, s in enumerate(starts):
        e = starts[n + 1] if n + 1 < len(starts) else len(lines)
        drawer = find_drawer(lines, s, e)
        raw = heading(lines[s])[1]
        m = TAGS.search(raw)
        tags = [x for x in m.group(0).strip().split(":") if x] if m else []
        t = Topic(TAGS.sub("", raw), s, e, drawer, drawer_props(lines, drawer), tags=tags)
        for it in children(lines, s, e, 2):
            name = TAGS.sub("", it.title)
            t.sections.append(Section(name, KNOWN.get(name.strip().lower()), it.start, it.end))
        topics.append(t)
    return Doc(lines, topics)


def unescape(line: str) -> str:
    if line.startswith(",") and (line[1:].startswith(("*", "#+", ",*", ",#+"))):
        return line[1:]
    return line


def escape(line: str) -> str:
    return "," + line if line.startswith(("*", "#+", ",*", ",#+")) else line


def body(lines: list[str], start: int, end: int, raw: bool = False) -> str:
    """Text of lines[start:end], trimmed of surrounding blank lines."""
    out = [ln.rstrip("\r\n") for ln in lines[start:end]]
    if not raw:
        out = [unescape(ln) for ln in out]
    while out and not out[0].strip():
        out.pop(0)
    while out and not out[-1].strip():
        out.pop()
    return "\n".join(out)


def item_body_start(lines: list[str], it: Item) -> int:
    d = find_drawer(lines, it.start, it.end)
    return d[1] + 1 if d else it.start + 1


def keyword(title: str, words: tuple[str, ...]) -> tuple[Optional[str], str]:
    for w in words:
        if title == w or title.startswith(w + " "):
            return w, title[len(w):].strip()
    return None, title


def doc_path(value: str) -> Optional[str]:
    """Relative doc path from a :DOC: value ('docs/x.org' or '[[file:docs/x.org]]')."""
    v = (value or "").strip()
    m = FILE_LINK.match(v)
    v = (m.group(1) if m else v).strip()
    return v or None


def topic_dict(doc: Doc, t: Topic) -> dict:
    lines = doc.lines
    out: dict = {
        "id": t.id, "title": t.title, "status": t.status, "line": t.start + 1, "tags": t.tags,
        "updated": (t.props.get("UPDATED") or "").strip("[]<> ") or None,
        "props": {k: v for k, v in t.props.items() if k not in HIDDEN_PROPS},
        "doc": doc_path(t.props.get("DOC", "")),
        "tldr": "", "tldr_line": None, "actions": [], "questions": [], "comments": [], "log": [], "extra": [],
    }
    for sec in t.sections:
        if sec.key == "tldr":
            out["tldr"] = body(lines, sec.start + 1, sec.end)
            out["tldr_line"] = sec.start + 1
        elif sec.key == "actions":
            for n, it in enumerate(children(lines, sec.start, sec.end, 3)):
                kw, text = keyword(it.title, ("TODO", "DONE"))
                out["actions"].append({"index": n, "line": it.start + 1, "text": text,
                                       "done": kw == "DONE"})
        elif sec.key == "questions":
            for n, it in enumerate(children(lines, sec.start, sec.end, 3)):
                kw, text = keyword(it.title, ("QUESTION", "ANSWERED"))
                out["questions"].append({"index": n, "line": it.start + 1, "text": text, "answered": kw == "ANSWERED",
                                         "body": body(lines, item_body_start(lines, it), it.end)})
        elif sec.key == "comments":
            for it in children(lines, sec.start, sec.end, 3):
                kw, rest = keyword(it.title, ("FEEDBACK", "ADDRESSED"))
                if not kw:
                    continue
                props = drawer_props(lines, find_drawer(lines, it.start, it.end))
                m = TS_PREFIX.match(rest)
                ts, rest = (m.group(1), m.group(2)) if m else ("", rest)
                anchor = props.get("ANCHOR")
                if anchor is None:
                    am = ANCHOR_PREFIX.match(rest)
                    anchor = am.group(1) if am else "topic"
                replies = children(lines, it.start, it.end, 4)
                text_end = replies[0].start if replies else it.end
                text = body(lines, item_body_start(lines, it), text_end)
                if not text:
                    am = ANCHOR_PREFIX.match(rest)
                    text = am.group(2) if am else rest
                out["comments"].append({
                    "index": len(out["comments"]), "line": it.start + 1, "ts": ts, "anchor": anchor,
                    "quote": props.get("QUOTE", ""), "text": text,
                    "state": "open" if kw == "FEEDBACK" else "addressed",
                    "replies": [body(lines, r.start + 1, r.end) or r.title for r in replies],
                })
        elif sec.key == "log":
            for ln in body(lines, sec.start + 1, sec.end).split("\n"):
                if ln.lstrip().startswith("- "):
                    out["log"].append(ln.lstrip()[2:])
                elif ln.strip() and out["log"]:
                    out["log"][-1] += " " + ln.strip()
        else:
            out["extra"].append({"title": sec.title, "line": sec.start + 1, "body": body(lines, sec.start + 1, sec.end, raw=True)})
    return out


def topics_json(text: str) -> list[dict]:
    doc = parse(text)
    return [topic_dict(doc, t) for t in doc.topics]


# --- editing ---------------------------------------------------------------

def content_end(lines: list[str], start: int, end: int) -> int:
    """End of [start, end) ignoring trailing blank lines (never before start + 1)."""
    e = end
    while e > start + 1 and not lines[e - 1].strip():
        e -= 1
    return e


def insert(lines: list[str], idx: int, new: list[str]) -> None:
    if idx > 0 and not lines[idx - 1].endswith("\n"):
        lines[idx - 1] += "\n"
    lines[idx:idx] = [ln + "\n" for ln in new]


def eol(line: str) -> str:
    return "\r\n" if line.endswith("\r\n") else ("\n" if line.endswith("\n") else "")


def set_property(text: str, tid: str, key: str, value: str) -> str:
    doc = parse(text)
    lines, t = doc.lines, doc.topic(tid)
    if t.drawer:
        ds, de = t.drawer
        indent = re.match(r"^[ \t]*", lines[ds]).group(0)
        for i in range(ds + 1, de):
            m = PROP.match(lines[i])
            if m and m.group(1).upper() == key.upper():
                lead = re.match(r"^[ \t]*", lines[i]).group(0)
                lines[i] = "%s:%s: %s%s" % (lead, m.group(1), value, eol(lines[i]))
                return "".join(lines)
        insert(lines, de, ["%s:%s: %s" % (indent, key, value)])
    else:
        at = t.start + 1
        if at < t.end and PLANNING.match(lines[at]):
            at += 1
        insert(lines, at, [":PROPERTIES:", ":%s: %s" % (key, value), ":END:"])
    return "".join(lines)


def ensure_section(text: str, tid: str, key: str) -> str:
    doc = parse(text)
    t = doc.topic(tid)
    if t.section(key):
        return text
    insert(doc.lines, content_end(doc.lines, t.start, t.end), ["** " + SECTION_TITLES[key]])
    return "".join(doc.lines)


def append_to_section(text: str, tid: str, key: str, new: list[str]) -> str:
    text = ensure_section(text, tid, key)
    doc = parse(text)
    sec = doc.topic(tid).section(key)
    insert(doc.lines, content_end(doc.lines, sec.start, sec.end), new)
    return "".join(doc.lines)


def append_log(text: str, tid: str, message: str, ts: Optional[str] = None) -> str:
    return append_to_section(text, tid, "log", ["- [%s] %s" % (ts or timestamp(), message)])


def set_status(text: str, tid: str, status: str, ts: Optional[str] = None) -> str:
    if status not in STATUS_IDS:
        raise ValueError("unknown status: %s" % status)
    ts = ts or timestamp()
    old = parse(text).topic(tid).status
    text = set_property(text, tid, "STATUS", status)
    text = set_property(text, tid, "UPDATED", "[%s]" % ts)
    return append_log(text, tid, "status %s -> %s (board)" % (old, status), ts)


def toggle_action(text: str, tid: str, n: int) -> str:
    doc = parse(text)
    sec = doc.topic(tid).section("actions")
    items = children(doc.lines, sec.start, sec.end, 3) if sec else []
    if not 0 <= n < len(items):
        raise TopicError("action %d" % n)
    i = items[n].start
    line = doc.lines[i]
    m = re.match(r"^(\*+ +)(TODO|DONE)(?=[ \t\r\n]|$)", line)
    if m:
        new = "DONE" if m.group(2) == "TODO" else "TODO"
        doc.lines[i] = m.group(1) + new + line[m.end():]
    else:
        m = re.match(r"^\*+ +", line)
        doc.lines[i] = m.group(0) + "DONE " + line[m.end():]
    return "".join(doc.lines)


def one_line(s: str) -> str:
    return " / ".join(p.strip() for p in s.strip().splitlines() if p.strip())


def add_comment(text: str, tid: str, anchor: str, quote: str, comment: str,
                ts: Optional[str] = None) -> str:
    anchor = re.sub(r"\s+", "-", (anchor or "topic").strip()) or "topic"
    first = re.sub(r"\s+", " ", comment.strip().split("\n", 1)[0])
    if len(first) > 60:
        first = first[:59] + "…"
    new = ["*** FEEDBACK [%s] %s: %s" % (ts or timestamp(), anchor, first),
           ":PROPERTIES:", ":ANCHOR: " + anchor]
    if quote and quote.strip():
        new.append(":QUOTE: " + one_line(quote))
    new.append(":END:")
    new += [escape(ln.rstrip()) for ln in comment.strip("\n").split("\n")]
    return append_to_section(text, tid, "comments", new)


def ensure_topic(text: str, tid: str, title: str, status: str = "backlog",
                 ts: Optional[str] = None) -> str:
    try:
        parse(text).topic(tid)
        return text
    except TopicError:
        pass
    lines = split_lines(text)
    insert(lines, len(lines), ["* " + title, ":PROPERTIES:", ":ID: " + tid,
                               ":STATUS: " + status, ":UPDATED: [%s]" % (ts or timestamp()), ":END:"])
    return "".join(lines)


def atomic_write(path: str, data: bytes) -> None:
    """Write via a temp file in the same dir, fsync, os.replace; the temp never survives."""
    d = os.path.dirname(os.path.abspath(path))
    tmp = os.path.join(d, ".%s.tmp-%d" % (os.path.basename(path), os.getpid()))
    try:
        mode = os.stat(path).st_mode & 0o7777
    except OSError:
        mode = None
    try:
        with open(tmp, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        if mode is not None:
            os.chmod(tmp, mode)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    try:
        fd = os.open(d, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    except OSError:
        pass


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    ap.add_argument("file")
    args = ap.parse_args(argv)
    with open(args.file, encoding="utf-8") as f:
        print(json.dumps(topics_json(f.read()), indent=1, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
