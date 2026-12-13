#!/usr/bin/env python3
"""Local web board for Mimir topics, backed by an Org file.

Serves web/ on 127.0.0.1, exposes a JSON API over the topics file (status
moves, action toggles, feedback comments), pushes file changes over SSE, and
delivers submitted feedback to an agent pane through Herdr.

  board.py [--topics PATH] [--port N] [--pane PANE] [--open] [--no-seed]
  board.py --check [--topics PATH]

Topics file: --topics, else $MIMIR_TOPICS, else ${NOTES_DIR:-~/notes}/mimir/topics.org.
Each process gets a random token that the page must echo in X-Board-Token on
every write; requests with a foreign Host or Origin are refused.
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import hmac
import json
import mimetypes
import os
import re
import secrets
import shutil
import subprocess
import sys
import threading
import time
import urllib.parse
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Optional

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import orgtopics  # noqa: E402

SKILL_DIR = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
WEB_DIR = os.path.join(SKILL_DIR, "web")
TEMPLATE = os.path.join(os.path.dirname(SKILL_DIR), "mimir", "templates", "topics.org")
MINIMAL_HEADER = ("#+title: Mimir topics\n#+startup: overview\n#+filetags: :mimir:\n"
                  "#+TODO: TODO | DONE\n#+TODO: QUESTION | ANSWERED\n#+TODO: FEEDBACK | ADDRESSED\n")
CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:"
SVG_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox"
IMAGE_TYPES = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
               ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml"}
STATIC_TYPES = {".mjs": "text/javascript", ".js": "text/javascript", ".css": "text/css",
                ".html": "text/html", ".txt": "text/plain", ".json": "application/json",
                ".svg": "image/svg+xml", ".woff2": "font/woff2"}
MAX_BODY = 1 << 20
POLL_SECONDS = 0.5
SETTLE_SECONDS = 0.7  # let Claude Code redraw before reading its input box
RULE = "\u2500" * 10
PASTED = re.compile(r"\[Pasted text #\d+ \+(\d+) lines?\]")
PING_SECONDS = 15.0


def default_topics() -> str:
    env = os.environ.get("MIMIR_TOPICS")
    if env:
        return os.path.expanduser(env)
    notes = os.path.expanduser(os.environ.get("NOTES_DIR") or "~/notes")
    return os.path.join(notes, "mimir", "topics.org")


def tilde(path: str) -> str:
    home = os.path.expanduser("~")
    return "~" + path[len(home):] if home not in ("", "/") and (path == home or path.startswith(home + os.sep)) else path


def seed(path: str) -> bool:
    """Create the topics file from the template (or a bare header). True if created."""
    if os.path.exists(path):
        return False
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    try:
        with open(TEMPLATE, "rb") as f:
            data = f.read()
    except OSError:
        data = MINIMAL_HEADER.encode()
    orgtopics.atomic_write(path, data)
    return True


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def inside(root: str, rel: str) -> Optional[str]:
    """Real path of rel under root, or None if it escapes root or names a hidden file."""
    if not rel or rel.startswith(("/", "~")) or "\x00" in rel:
        return None
    parts = rel.replace("\\", "/").split("/")
    if any(p in ("", ".", "..") or p.startswith(".") for p in parts):
        return None
    base = os.path.realpath(root)
    full = os.path.realpath(os.path.join(base, *parts))
    return full if full.startswith(base + os.sep) and os.path.isfile(full) else None


# --- herdr ----------------------------------------------------------------

def herdr_bin() -> str:
    return os.environ.get("HERDR_BIN") or os.environ.get("HERDR_BIN_PATH") or "herdr"


def herdr_available() -> bool:
    return shutil.which(herdr_bin()) is not None


def herdr(args: list[str], timeout: float = 10) -> tuple[bool, str, str]:
    """Run herdr; (ok, stdout, message). Never raises."""
    try:
        p = subprocess.run([herdr_bin()] + args, capture_output=True, text=True,
                           timeout=timeout, stdin=subprocess.DEVNULL)
    except FileNotFoundError:
        return False, "", "herdr not found"
    except subprocess.TimeoutExpired:
        return False, "", "timeout"
    except OSError as e:
        return False, "", str(e)
    if p.returncode == 0:
        return True, p.stdout, ""
    msg = (p.stderr + p.stdout).strip()
    try:
        err = json.loads(p.stderr or p.stdout).get("error") or {}
        msg = " ".join(str(x) for x in (err.get("code"), err.get("message")) if x) or msg
    except (ValueError, AttributeError):
        pass
    return False, p.stdout, msg or "exit %d" % p.returncode


def list_agents() -> list[dict]:
    if not herdr_available():
        return []
    ok, out, _ = herdr(["agent", "list"])
    try:
        agents = json.loads(out)["result"]["agents"] if ok else []
    except (ValueError, KeyError, TypeError):
        return []
    return [{"pane": a.get("pane_id"), "status": a.get("agent_status"), "agent": a.get("agent"),
             "title": a.get("terminal_title_stripped") or a.get("terminal_title") or "",
             "cwd": tilde(a.get("cwd") or "")} for a in agents if isinstance(a, dict)]


def input_box(screen: str) -> Optional[str]:
    """Text of Claude Code's `❯` input box (between the last two full-width rules), collapsed."""
    lines = screen.split("\n")
    rules = [i for i, ln in enumerate(lines)
             if ln.strip().startswith(RULE) and not ln.strip().replace("\u2500", "")]
    if len(rules) < 2:
        return None
    box = " ".join(lines[rules[-2] + 1:rules[-1]]).replace("\u00a0", " ")
    box = re.sub(r"^\s*\u276f", "", box)
    return re.sub(r"\s+", " ", box).strip()


def holds(box: str, text: str) -> bool:
    """Whether the input box still holds text, pasted-collapsed or inline (first 40 chars)."""
    newlines = text.count("\n")
    if any(abs(int(n) - newlines) <= 1 for n in PASTED.findall(box)):
        return True
    first = re.sub(r"\s+", " ", text.strip().split("\n", 1)[0])[:40]
    return bool(first) and first in box


def confirm_left_box(pane: str, text: str) -> tuple[bool, str]:
    """After a prompt to a 'working' Claude, check the text left its input box; Enter once if not."""
    for retried in (False, True):
        time.sleep(SETTLE_SECONDS)
        ok, out, msg = herdr(["pane", "read", pane, "--source", "detection"], timeout=5)
        if not ok:
            return False, "could not read the agent's screen: " + msg
        box = input_box(out)
        if box is None:
            return False, "could not find the agent's input box"
        if not holds(box, text):
            return True, "queued for %s%s" % (pane, " (pressed Enter again)" if retried else "")
        if retried:
            return False, "the prompt is still in %s's input box after a retried Enter" % pane
        sent, _, kmsg = herdr(["agent", "send-keys", pane, "enter"])
        if not sent:
            return False, "the prompt stuck in the input box and Enter failed: " + kmsg
    return False, "unreachable"


def deliver(pane: Optional[str], text: str) -> tuple[bool, str]:
    """Send text to an agent pane, monku-style. (delivered, detail)."""
    if not pane:
        return False, "no target pane (start with --pane or pick one on the board)"
    if not herdr_available():
        return False, "herdr not found (%s)" % herdr_bin()
    agent = next((a for a in list_agents() if a["pane"] == pane), None)
    if agent is None:
        return False, "pane %s is not a Herdr agent" % pane
    if agent["status"] == "working":
        # Herdr also reports Claude as working while it idles waiting on background agents,
        # so for Claude check the text actually left its input box.
        ok, _, msg = herdr(["agent", "prompt", pane, text], timeout=15)
        if not ok:
            return False, "prompt failed: " + msg
        if agent.get("agent") != "claude":
            return True, "queued for %s (working)" % pane
        return confirm_left_box(pane, text)
    started = ["--until", "working", "--until", "blocked"]
    ok, out, msg = herdr(["agent", "prompt", pane, text, "--wait", "--timeout", "6000"] + started,
                         timeout=15)
    stalled = any(w in (out + msg).lower() for w in ("stalled", "timeout"))
    if ok and not stalled:
        return True, "delivered to %s" % pane
    # Any failure or stall: the Enter may have been swallowed, so press it once more.
    why = msg or "stalled"
    sent, _, kmsg = herdr(["agent", "send-keys", pane, "enter"])
    if not sent:
        return False, "prompt failed (%s) and Enter failed: %s" % (why, kmsg)
    woke, _, wmsg = herdr(["agent", "wait", pane, "--timeout", "3000"] + started, timeout=10)
    if woke:
        return True, "delivered to %s (pressed Enter again after: %s; agent started)" % (pane, why)
    return False, "the prompt stalled (%s) and the agent did not start after a retried Enter: %s" % (
        why, wmsg)


def format_message(comments: list[dict], titles: dict[str, str], path: str) -> str:
    out = ["Topic board feedback: please address the following %d comment(s). Each is also "
           "recorded as a FEEDBACK entry under its topic's Comments in %s; reply under it and "
           "mark it ADDRESSED." % (len(comments), path)]
    for n, c in enumerate(comments, 1):
        tid = c["topic"]
        out.append("")
        out.append("## %d. %s (%s) · %s" % (n, titles.get(tid, tid), tid, c["anchor"]))
        quote = (c.get("quote") or "").strip("\n")
        if quote.strip():
            out += ["> " + ln for ln in quote.split("\n")]
            out.append("")
        out.append(c["text"].strip("\n"))
    return "\n".join(out) + "\n"


# --- server ---------------------------------------------------------------

class Board:
    """Shared state of one board process."""

    def __init__(self, topics: str, pane: Optional[str], source: str):
        self.topics = os.path.abspath(topics)
        self.dir = os.path.dirname(self.topics)
        self.pane, self.source = pane, source
        self.token = secrets.token_urlsafe(32)
        self.lock = threading.Lock()
        self.stop = threading.Event()
        self.port = 0
        self.web = WEB_DIR

    def read(self) -> bytes:
        try:
            with open(self.topics, "rb") as f:
                return f.read()
        except FileNotFoundError:
            return b""

    def state(self, data: Optional[bytes] = None) -> dict:
        data = self.read() if data is None else data
        return {
            "version": sha(data), "path": tilde(self.topics), "mtime": self.mtime(),
            "statuses": [{"id": i, "label": label} for i, label in orgtopics.STATUSES],
            "target": {"pane": self.pane, "source": self.source, "herdr": herdr_available()},
            "topics": orgtopics.topics_json(data.decode("utf-8", "replace")),
        }

    def mtime(self) -> Optional[str]:
        try:
            return dt.datetime.fromtimestamp(os.stat(self.topics).st_mtime).isoformat(timespec="seconds")
        except OSError:
            return None

    def signature(self) -> tuple:
        """Cheap change detector: mtimes/sizes of topics.org and everything under docs/."""
        sig = []
        for p in [self.topics] + self.doc_files():
            try:
                st = os.stat(p)
                sig.append((p, st.st_mtime_ns, st.st_size))
            except OSError:
                sig.append((p, None, None))
        return tuple(sig)

    def doc_files(self) -> list[str]:
        out = []
        for root, dirs, files in os.walk(os.path.join(self.dir, "docs")):
            dirs[:] = [d for d in dirs if not d.startswith(".")]
            out += [os.path.join(root, f) for f in files if not f.startswith(".")]
        return sorted(out)

    def edit(self, version: Optional[str], fn) -> tuple[int, dict]:
        """Read-check-modify-write under the lock; fn(text) -> new text."""
        with self.lock:
            data = self.read()
            if version is not None and version != sha(data):
                return 409, {"error": "conflict", "version": sha(data)}
            try:
                new = fn(data.decode("utf-8")).encode("utf-8")
            except orgtopics.TopicError as e:
                return 404, {"error": "not found: %s" % e.args[0]}
            except ValueError as e:
                return 400, {"error": str(e)}
            if new != data:
                orgtopics.atomic_write(self.topics, new)
            return 200, self.state(new)


class Handler(BaseHTTPRequestHandler):
    server_version = "TopicBoard/1"
    board: Board  # set on the subclass by make_server
    csp = CSP

    def log_message(self, fmt, *args):  # quiet
        pass

    def end_headers(self):
        self.send_header("Content-Security-Policy", self.csp)
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        super().end_headers()

    # helpers
    def send(self, code: int, body: bytes, ctype: str, csp: Optional[str] = None):
        self.csp = csp or CSP
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def json(self, code: int, obj: Any):
        self.send(code, json.dumps(obj, ensure_ascii=False).encode(), "application/json; charset=utf-8")

    def fail(self, code: int, msg: str):
        self.json(code, {"error": msg})

    def host_ok(self) -> bool:
        p = self.board.port
        return self.headers.get("Host", "") in ("127.0.0.1:%d" % p, "localhost:%d" % p)

    def write_ok(self) -> bool:
        p = self.board.port
        origin = self.headers.get("Origin")
        if origin is not None and origin not in ("http://127.0.0.1:%d" % p, "http://localhost:%d" % p):
            return False
        ctype = self.headers.get("Content-Type", "").split(";")[0].strip().lower()
        token = self.headers.get("X-Board-Token", "")
        return ctype == "application/json" and hmac.compare_digest(token.encode(), self.board.token.encode())

    def body(self) -> Any:
        n = int(self.headers.get("Content-Length") or 0)
        if n > MAX_BODY:
            raise ValueError("body too large")
        raw = self.rfile.read(n) if n > 0 else b""
        return json.loads(raw or b"{}")

    # routing
    def do_GET(self):
        if not self.host_ok():
            return self.fail(403, "forbidden")
        path = urllib.parse.urlsplit(self.path).path
        b = self.board
        if path in ("/", "/index.html"):
            try:
                with open(os.path.join(b.web, "index.html"), "rb") as f:
                    page = f.read().replace(b"__BOARD_TOKEN__", b.token.encode())
            except OSError:
                return self.fail(404, "web/index.html missing")
            return self.send(200, page, "text/html; charset=utf-8")
        if path.startswith("/static/"):
            full = inside(b.web, urllib.parse.unquote(path[len("/static/"):]))
            if not full:
                return self.fail(404, "not found")
            ext = os.path.splitext(full)[1].lower()
            ctype = STATIC_TYPES.get(ext) or mimetypes.guess_type(full)[0] or "application/octet-stream"
            if ctype.startswith("text/") or ctype.endswith(("javascript", "json")):
                ctype += "; charset=utf-8"
            with open(full, "rb") as f:
                return self.send(200, f.read(), ctype, SVG_CSP if ext == ".svg" else None)
        if path.startswith("/files/"):
            rel = urllib.parse.unquote(path[len("/files/"):])
            ext = os.path.splitext(rel)[1].lower()
            full = inside(b.dir, rel) if ext in IMAGE_TYPES else None
            if not full:
                return self.fail(404, "not found")
            with open(full, "rb") as f:
                return self.send(200, f.read(), IMAGE_TYPES[ext], SVG_CSP if ext == ".svg" else None)
        if path == "/api/state":
            return self.json(200, b.state())
        if path.startswith("/api/doc/"):
            return self.get_doc(urllib.parse.unquote(path[len("/api/doc/"):]))
        if path == "/api/agents":
            return self.json(200, list_agents())
        if path == "/events":
            return self.events()
        self.fail(404, "not found")

    def get_doc(self, tid: str):
        b = self.board
        data = b.read()
        topic = next((t for t in orgtopics.topics_json(data.decode("utf-8", "replace"))
                      if t["id"] == tid), None)
        rel = topic and topic["doc"]
        full = inside(b.dir, rel) if rel and rel.lower().endswith(".org") else None
        if not full:
            return self.fail(404, "no doc")
        with open(full, "rb") as f:
            raw = f.read()
        self.json(200, {"path": tilde(full), "version": sha(raw), "text": raw.decode("utf-8", "replace")})

    def events(self):
        b = self.board
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            sig = b.signature()
            self.wfile.write(b"retry: 2000\n\nevent: change\ndata: %s\n\n" % sha(b.read()).encode())
            self.wfile.flush()
            last_ping = time.monotonic()
            while not b.stop.wait(POLL_SECONDS):
                now = b.signature()
                if now != sig:
                    sig = now
                    self.wfile.write(b"event: change\ndata: %s\n\n" % sha(b.read()).encode())
                    self.wfile.flush()
                elif time.monotonic() - last_ping >= PING_SECONDS:
                    self.wfile.write(b": ping\n\n")
                    self.wfile.flush()
                    last_ping = time.monotonic()
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass

    def do_POST(self):
        if not self.host_ok() or not self.write_ok():
            return self.fail(403, "forbidden")
        try:
            req = self.body()
        except ValueError:
            return self.fail(400, "bad JSON")
        if not isinstance(req, dict):
            return self.fail(400, "expected a JSON object")
        path = urllib.parse.urlsplit(self.path).path
        b = self.board
        m = re.fullmatch(r"/api/topics/([^/]+)/status", path)
        if m:
            tid, status, version = urllib.parse.unquote(m.group(1)), req.get("status"), req.get("version")
            if status not in orgtopics.STATUS_IDS or not isinstance(version, str):
                return self.fail(400, "need a known status and the current version")
            return self.json(*b.edit(version, lambda t: orgtopics.set_status(t, tid, status)))
        m = re.fullmatch(r"/api/topics/([^/]+)/actions/(\d+)/toggle", path)
        if m:
            tid, n, version = urllib.parse.unquote(m.group(1)), int(m.group(2)), req.get("version")
            if not isinstance(version, str):
                return self.fail(400, "need the current version")
            return self.json(*b.edit(version, lambda t: orgtopics.toggle_action(t, tid, n)))
        if path == "/api/target":
            pane = req.get("pane")
            if pane is not None and not (isinstance(pane, str) and re.fullmatch(r"[\w:.@-]{1,100}", pane)):
                return self.fail(400, "bad pane")
            b.pane, b.source = pane or None, "board" if pane else "none"
            return self.json(200, b.state())
        if path == "/api/submit":
            return self.submit(req.get("comments"))
        self.fail(404, "not found")

    def submit(self, raw: Any):
        b = self.board
        if not isinstance(raw, list):
            return self.fail(400, "comments must be a list")
        comments = []
        for c in raw:
            if not isinstance(c, dict) or not isinstance(c.get("text"), str):
                return self.fail(400, "each comment needs text")
            if not c["text"].strip():
                continue
            topic = c.get("topic") or "general"
            if not isinstance(topic, str):
                return self.fail(400, "bad topic")
            comments.append({"topic": topic, "anchor": str(c.get("anchor") or "topic"),
                             "quote": str(c.get("quote") or ""), "text": c["text"]})
        if not comments:
            return self.fail(400, "no comments")
        known = {t["id"] for t in orgtopics.topics_json(b.read().decode("utf-8", "replace"))}
        missing = sorted({c["topic"] for c in comments} - known - {"general"})
        if missing:
            return self.fail(404, "unknown topic: %s" % ", ".join(missing))

        def apply(text: str) -> str:
            ts = orgtopics.timestamp()
            if any(c["topic"] == "general" for c in comments):
                text = orgtopics.ensure_topic(text, "general", "General", "backlog", ts)
            for c in comments:
                text = orgtopics.add_comment(text, c["topic"], c["anchor"], c["quote"], c["text"], ts)
            return text

        code, state = b.edit(None, apply)
        if code != 200:
            return self.json(code, state)
        titles = {t["id"]: t["title"] for t in state["topics"]}
        delivered, detail = deliver(b.pane, format_message(comments, titles, tilde(b.topics)))
        self.json(200, {"written": len(comments), "delivered": delivered, "detail": detail,
                        "state": state})

    def do_PUT(self):
        self.fail(405, "method not allowed")

    do_DELETE = do_PATCH = do_PUT


def make_server(board: Board, port: int) -> ThreadingHTTPServer:
    handler = type("BoundHandler", (Handler,), {"board": board})
    srv = ThreadingHTTPServer(("127.0.0.1", port), handler)
    srv.daemon_threads = True
    board.port = srv.server_address[1]
    return srv


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=(__doc__ or "Topic board").splitlines()[0])
    ap.add_argument("--topics", help="Org topics file (default: $MIMIR_TOPICS, "
                    "else ${NOTES_DIR:-~/notes}/mimir/topics.org)")
    ap.add_argument("--port", type=int, default=4387, help="port on 127.0.0.1 (0 = random)")
    ap.add_argument("--pane", help="Herdr pane to deliver feedback to (default: $HERDR_PANE_ID)")
    ap.add_argument("--open", action="store_true", help="open the board in a browser")
    ap.add_argument("--no-seed", action="store_true", help="do not create a missing topics file")
    ap.add_argument("--check", action="store_true", help="parse the topics file, print the count, exit")
    args = ap.parse_args(argv)
    topics = os.path.abspath(os.path.expanduser(args.topics)) if args.topics else default_topics()
    if args.check:
        try:
            with open(topics, encoding="utf-8") as f:
                n = len(orgtopics.parse(f.read()).topics)
        except OSError as e:
            print("cannot read %s: %s" % (tilde(topics), e.strerror), file=sys.stderr)
            return 1
        print("%d topic(s) in %s" % (n, tilde(topics)))
        return 0
    if not args.no_seed and seed(topics):
        print("Created %s" % tilde(topics))
    if args.pane:
        pane, source = args.pane, "flag"
    elif os.environ.get("HERDR_PANE_ID"):
        pane, source = os.environ["HERDR_PANE_ID"], "env"
    else:
        pane, source = None, "none"
    board = Board(topics, pane, source)
    srv = make_server(board, args.port)
    url = "http://127.0.0.1:%d/" % board.port
    print("Topic board: %s" % url)
    print("Topics: %s" % tilde(topics), flush=True)
    if args.open:
        webbrowser.open(url)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        board.stop.set()
        srv.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
