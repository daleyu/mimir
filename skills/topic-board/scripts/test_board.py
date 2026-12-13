#!/usr/bin/env python3
"""Tests for board.py: a live server on port 0 with a fake herdr. Run: python3 test_board.py"""

import contextlib
import http.client
import io
import json
import os
import stat
import sys
import tempfile
import threading
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import board  # noqa: E402

TOPICS = """#+title: Mimir topics

* Example project
:PROPERTIES:
:ID: example
:STATUS: needs-you
:DOC: docs/example.org
:END:
** TL;DR
Summarise the change.
** Actions
*** TODO Approve the plan
"""
# Records argv (one arg per line, calls separated by ---) and answers like herdr.
FAKE_HERDR = r"""#!/bin/sh
dir=$FAKE_HERDR_DIR
{ for a in "$@"; do printf '%s\n' "$a"; done; echo ---; } >>"$dir/calls"
[ "$1 $2" = "agent prompt" ] && printf '%s' "$4" >"$dir/last-prompt"
rule=──────────────────────────────────────────────────
case "$1 $2" in
  "pane read") # one reply per call from $dir/read: delivered | pasted | inline | fail
     reply=$(head -n 1 "$dir/read" 2>/dev/null); reply=${reply:-delivered}
     [ -f "$dir/read" ] && tail -n +2 "$dir/read" >"$dir/read.rest" && mv "$dir/read.rest" "$dir/read"
     first=$(head -n 1 "$dir/last-prompt")
     case $reply in
       delivered) printf '❯ %s\n\n✻ Working…\n%s\n❯ \n%s\n  status ────── 0%%\n' "$first" "$rule" "$rule" ;;
       pasted) printf '%s\n❯ [Pasted text #1 +%d lines]\n%s\n' "$rule" "$(wc -l <"$dir/last-prompt")" "$rule" ;;
       inline) printf '%s\n❯ %s\n  more\n%s\n' "$rule" "$first" "$rule" ;;
       nobox) echo 'plain screen' ;;
       *) echo '{"error":{"code":"read_failed"}}' >&2; exit 1 ;;
     esac ;;
  "agent wait") r=$(cat "$dir/wait" 2>/dev/null || echo ok)
     [ "$r" = ok ] && echo '{"result":{}}' && exit 0
     printf '{"error":{"code":"%s","message":"fake"}}\n' "$r" >&2; exit 1 ;;
  "agent list") printf '{"result":{"agents":[{"agent":"claude","pane_id":"w1:p2","agent_status":"%s","cwd":"/tmp/x","terminal_title_stripped":"demo"}]}}\n' "$(cat "$dir/status")" ;;
  "agent prompt") r=$(cat "$dir/prompt" 2>/dev/null || echo ok)
     [ "$r" = ok ] && echo '{"result":{}}' && exit 0
     [ "$r" = stdout-stalled ] && echo 'Prompt STALLED waiting for agent' && exit 0
     printf '{"error":{"code":"%s","message":"fake"}}\n' "$r" >&2; exit 1 ;;
  "agent send-keys") [ -f "$dir/keys-fail" ] && echo '{"error":{"code":"x"}}' >&2 && exit 1
     echo '{"result":{}}' ;;
  *) echo '{"result":{}}' ;;
esac
"""
PNG = b"\x89PNG\r\n\x1a\nfake"


class BoardTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        d = self.d = self.tmp.name
        self.notes = os.path.join(d, "notes")
        os.makedirs(os.path.join(self.notes, "docs"))
        os.makedirs(os.path.join(self.notes, "assets"))
        self.topics = os.path.join(self.notes, "topics.org")
        self.write(self.topics, TOPICS)
        self.write(os.path.join(self.notes, "docs", "example.org"), "#+title: Example plan\n* Goal\n")
        with open(os.path.join(self.notes, "assets", "a.png"), "wb") as f:
            f.write(PNG)
        self.write(os.path.join(self.notes, "assets", "d.svg"), "<svg/>")
        self.write(os.path.join(self.notes, "assets", "x.txt"), "secret")
        self.write(os.path.join(d, "outside.png"), "outside")
        self.web = os.path.join(d, "web")
        os.makedirs(self.web)
        self.write(os.path.join(self.web, "index.html"),
                   '<meta name="board-token" content="__BOARD_TOKEN__">')
        self.write(os.path.join(self.web, "app.js"), "export {}")
        self.herdr_dir = os.path.join(d, "herdr")
        os.makedirs(self.herdr_dir)
        self.write(os.path.join(self.herdr_dir, "status"), "idle")
        self.fake = os.path.join(d, "bin", "herdr")
        os.makedirs(os.path.dirname(self.fake))
        self.write(self.fake, FAKE_HERDR)
        os.chmod(self.fake, stat.S_IRWXU)
        self.env = {k: os.environ.get(k) for k in ("HERDR_BIN", "HERDR_BIN_PATH", "FAKE_HERDR_DIR")}
        os.environ.pop("HERDR_BIN_PATH", None)
        os.environ["HERDR_BIN"] = self.fake
        os.environ["FAKE_HERDR_DIR"] = self.herdr_dir
        self.old_poll = board.POLL_SECONDS
        board.POLL_SECONDS = 0.05
        self.old_settle = board.SETTLE_SECONDS
        board.SETTLE_SECONDS = 0

        self.board = board.Board(self.topics, "w1:p2", "flag")
        self.board.web = self.web
        self.srv = board.make_server(self.board, 0)
        self.port = self.board.port
        self.thread = threading.Thread(target=self.srv.serve_forever, args=(0.05,), daemon=True)
        self.thread.start()

    def tearDown(self):
        self.board.stop.set()
        self.srv.shutdown()
        self.srv.server_close()
        board.POLL_SECONDS = self.old_poll
        board.SETTLE_SECONDS = self.old_settle
        for k, v in self.env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.tmp.cleanup()

    def write(self, path, text):
        with open(path, "w") as f:
            f.write(text)

    def read(self, path):
        with open(path) as f:
            return f.read()

    def req(self, method, path, body=None, headers=None, token=True):
        h = {"Host": "127.0.0.1:%d" % self.port}
        data = None
        if method != "GET":
            h["Content-Type"] = "application/json"
            if token:
                h["X-Board-Token"] = self.board.token
            data = json.dumps(body if body is not None else {}).encode()
        h.update(headers or {})
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        c.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
        for k, v in h.items():
            if v is not None:
                c.putheader(k, v)
        if data is not None:
            c.putheader("Content-Length", str(len(data)))
        c.endheaders(data)
        r = c.getresponse()
        raw = r.read()
        c.close()
        try:
            parsed = json.loads(raw)
        except ValueError:
            parsed = raw
        return r.status, parsed, r

    def calls(self):
        try:
            raw = self.read(os.path.join(self.herdr_dir, "calls"))
        except FileNotFoundError:
            return []
        return [c.strip("\n").split("\n") for c in raw.split("---\n") if c.strip()]

    # --- reads -----------------------------------------------------------
    def test_state(self):
        code, s, r = self.req("GET", "/api/state")
        self.assertEqual(code, 200)
        self.assertEqual(len(s["version"]), 64)
        self.assertRegex(s["mtime"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$")
        self.assertEqual([x["id"] for x in s["statuses"]][0], "backlog")
        self.assertEqual(s["target"], {"pane": "w1:p2", "source": "flag", "herdr": True})
        t = s["topics"][0]
        self.assertEqual((t["id"], t["status"], t["doc"]), ("example", "needs-you", "docs/example.org"))
        self.assertEqual((t["line"], t["tags"], t["tldr_line"]), (3, [], 9))
        self.assertEqual(t["actions"][0]["line"], 12)
        csp = r.getheader("Content-Security-Policy")
        self.assertIn("default-src 'self'", csp)
        self.assertIn("img-src 'self' data:", csp)
        self.assertEqual(r.getheader("X-Frame-Options"), "DENY")
        self.assertIsNone(r.getheader("Access-Control-Allow-Origin"))

    def test_index_token_and_static(self):
        code, page, _ = self.req("GET", "/")
        self.assertEqual(code, 200)
        self.assertIn(self.board.token.encode(), page)
        self.assertNotIn(b"__BOARD_TOKEN__", page)
        code, js, r = self.req("GET", "/static/app.js")
        self.assertEqual((code, js), (200, b"export {}"))
        self.assertTrue(r.getheader("Content-Type").startswith("text/javascript"))

    def test_path_traversal(self):
        for p in ("/static/../scripts/board.py", "/static/%2e%2e/notes/topics.org",
                  "/static/..%2fnotes%2ftopics.org", "/static//etc/passwd",
                  "/files/../outside.png", "/files/%2e%2e/outside.png", "/files/assets/x.txt",
                  "/files/topics.org", "/files/docs/example.org", "/files//etc/hosts.png"):
            code, _, _ = self.req("GET", p)
            self.assertEqual(code, 404, p)

    def test_files(self):
        code, body, r = self.req("GET", "/files/assets/a.png")
        self.assertEqual((code, body, r.getheader("Content-Type")), (200, PNG, "image/png"))
        code, body, r = self.req("GET", "/files/assets/d.svg")
        self.assertEqual((code, r.getheader("Content-Type")), (200, "image/svg+xml"))
        self.assertIn("sandbox", r.getheader("Content-Security-Policy"))

    def test_doc(self):
        code, d, _ = self.req("GET", "/api/doc/example")
        self.assertEqual(code, 200)
        self.assertEqual(d["text"], "#+title: Example plan\n* Goal\n")
        self.assertEqual(len(d["version"]), 64)
        self.assertTrue(d["path"].endswith("docs/example.org"))
        self.assertEqual(self.req("GET", "/api/doc/nope")[0], 404)
        for bad in ("../outside.org", "/etc/passwd", "docs/x.txt", "[[file:../x.org]]"):
            self.write(self.topics, TOPICS.replace("docs/example.org", bad))
            self.assertEqual(self.req("GET", "/api/doc/example")[0], 404, bad)
        self.write(self.topics, TOPICS.replace("docs/example.org", "[[file:docs/example.org]]"))
        self.assertEqual(self.req("GET", "/api/doc/example")[0], 200)

    # --- security --------------------------------------------------------
    def test_security_rejections(self):
        body = {"status": "done", "version": "x"}
        path = "/api/topics/example/status"
        self.assertEqual(self.req("POST", path, body, token=False)[0], 403)
        self.assertEqual(self.req("POST", path, body, {"X-Board-Token": "wrong"})[0], 403)
        self.assertEqual(self.req("POST", path, body, {"Host": "evil.example:%d" % self.port})[0], 403)
        self.assertEqual(self.req("GET", "/api/state", headers={"Host": "evil.example"})[0], 403)
        self.assertEqual(self.req("POST", path, body, {"Origin": "http://evil.example"})[0], 403)
        self.assertEqual(self.req("POST", path, body, {"Content-Type": "text/plain"})[0], 403)
        # The real origin passes the checks and only fails on the stale version.
        ok = {"Origin": "http://localhost:%d" % self.port, "Host": "localhost:%d" % self.port}
        self.assertEqual(self.req("POST", path, body, ok)[0], 409)
        self.assertEqual(self.read(self.topics), TOPICS)

    # --- edits -----------------------------------------------------------
    def test_status_and_conflict(self):
        v = self.req("GET", "/api/state")[1]["version"]
        code, s, _ = self.req("POST", "/api/topics/example/status", {"status": "in-review", "version": v})
        self.assertEqual(code, 200)
        self.assertEqual(s["topics"][0]["status"], "in-review")
        self.assertIn("status needs-you -> in-review (board)", s["topics"][0]["log"][-1])
        self.assertIn(":STATUS: in-review", self.read(self.topics))
        code, err, _ = self.req("POST", "/api/topics/example/status", {"status": "done", "version": v})
        self.assertEqual((code, err["error"], err["version"]), (409, "conflict", s["version"]))
        self.assertEqual(self.req("POST", "/api/topics/example/status",
                                  {"status": "bogus", "version": s["version"]})[0], 400)
        self.assertEqual(self.req("POST", "/api/topics/nope/status",
                                  {"status": "done", "version": s["version"]})[0], 404)
        self.assertEqual(sorted(os.listdir(self.notes)), ["assets", "docs", "topics.org"])

    def test_toggle(self):
        v = self.req("GET", "/api/state")[1]["version"]
        code, s, _ = self.req("POST", "/api/topics/example/actions/0/toggle", {"version": v})
        self.assertEqual(code, 200)
        self.assertTrue(s["topics"][0]["actions"][0]["done"])
        self.assertEqual(self.req("POST", "/api/topics/example/actions/0/toggle", {"version": v})[0], 409)
        self.assertEqual(self.req("POST", "/api/topics/example/actions/9/toggle",
                                  {"version": s["version"]})[0], 404)

    def test_target_and_agents(self):
        code, agents, _ = self.req("GET", "/api/agents")
        self.assertEqual(agents, [{"pane": "w1:p2", "status": "idle", "agent": "claude",
                                   "title": "demo", "cwd": "/tmp/x"}])
        code, s, _ = self.req("POST", "/api/target", {"pane": "w2:p1"})
        self.assertEqual(s["target"]["pane"], "w2:p1")
        self.assertEqual(s["target"]["source"], "board")
        self.assertEqual(self.req("POST", "/api/target", {"pane": "bad pane;rm"})[0], 400)

    # --- submit ----------------------------------------------------------
    def submit(self):
        return self.req("POST", "/api/submit", {"comments": [
            {"topic": "example", "anchor": "tldr", "quote": "Summarise the change.", "text": "Too vague.\nSay more."},
            {"topic": None, "anchor": "topic", "quote": "", "text": "General note"},
            {"topic": "example", "anchor": "x", "text": "   "},
        ]})

    def test_submit_idle(self):
        code, r, _ = self.submit()
        self.assertEqual(code, 200)
        self.assertEqual(r["written"], 2)
        self.assertTrue(r["delivered"], r["detail"])
        text = self.read(self.topics)
        self.assertIn("*** FEEDBACK [", text)
        self.assertIn(":QUOTE: Summarise the change.\n:END:\nToo vague.\nSay more.\n", text)
        ids = [t["id"] for t in r["state"]["topics"]]
        self.assertEqual(ids, ["example", "general"])
        self.assertEqual(r["state"]["topics"][1]["comments"][0]["text"], "General note")
        calls = self.calls()
        self.assertEqual(calls[0], ["agent", "list"])
        prompt = calls[1]
        self.assertEqual(prompt[:3], ["agent", "prompt", "w1:p2"])
        self.assertEqual(prompt[-7:], ["--wait", "--timeout", "6000", "--until", "working",
                                       "--until", "blocked"])
        msg = "\n".join(prompt[3:-7])
        self.assertTrue(msg.startswith("Topic board feedback: please address the following 2 comment(s)."))
        self.assertIn("## 1. Example project (example) · tldr\n> Summarise the change.\n\nToo vague.\nSay more.", msg)
        self.assertIn("## 2. General (general) · topic\nGeneral note", msg)

    def test_submit_working(self):
        self.write(os.path.join(self.herdr_dir, "status"), "working")
        read = ["pane", "read", "w1:p2", "--source", "detection"]
        enter = ["agent", "send-keys", "w1:p2", "enter"]
        cases = [  # pane read replies -> delivered, expected calls after list + prompt
            ("delivered\n", True, [read]),
            ("pasted\ndelivered\n", True, [read, enter, read]),
            ("inline\ndelivered\n", True, [read, enter, read]),
            ("inline\npasted\n", False, [read, enter, read]),
            ("fail\n", False, [read]),
            ("nobox\n", False, [read]),
        ]
        for replies, ok, tail in cases:
            with self.subTest(replies=replies):
                self.write(self.topics, TOPICS)
                with contextlib.suppress(FileNotFoundError):
                    os.unlink(os.path.join(self.herdr_dir, "calls"))
                self.write(os.path.join(self.herdr_dir, "read"), replies)
                r = self.submit()[1]
                self.assertEqual(r["delivered"], ok, r["detail"])
                calls = self.calls()
                self.assertEqual(calls[1][:3], ["agent", "prompt", "w1:p2"])
                self.assertNotIn("--wait", calls[1])
                self.assertEqual(calls[2:], tail)

    def test_input_box(self):
        rule = "\u2500" * 40
        screen = "out\n%s\n\u276f\u00a0hello   world\n  more\n%s\n status \u2500\u2500 x" % (rule, rule)
        self.assertEqual(board.input_box(screen), "hello world more")
        self.assertIsNone(board.input_box("no rules"))
        self.assertTrue(board.holds("[Pasted text #2 +3 lines]", "a\nb\nc\nd"))
        self.assertFalse(board.holds("[Pasted text #2 +30 lines]", "zz\nqq"))
        self.assertTrue(board.holds("x hello world y", "hello   world\nsecond"))
        self.assertFalse(board.holds("", "hello"))

    def test_herdr_bin_env(self):
        os.environ.pop("HERDR_BIN")
        os.environ["HERDR_BIN_PATH"] = "/x/herdr"
        self.assertEqual(board.herdr_bin(), "/x/herdr")
        os.environ["HERDR_BIN"] = "/y/herdr"
        self.assertEqual(board.herdr_bin(), "/y/herdr")
        del os.environ["HERDR_BIN_PATH"]
        del os.environ["HERDR_BIN"]
        self.assertEqual(board.herdr_bin(), "herdr")

    def test_submit_retries_enter(self):
        # stderr stall code, any other non-zero exit, and "stalled" on stdout with exit 0.
        for reply in ("agent_prompt_stalled", "pane_busy", "stdout-stalled"):
            with self.subTest(reply=reply):
                self.write(self.topics, TOPICS)
                with contextlib.suppress(FileNotFoundError):
                    os.unlink(os.path.join(self.herdr_dir, "calls"))
                self.write(os.path.join(self.herdr_dir, "prompt"), reply)
                r = self.submit()[1]
                self.assertTrue(r["delivered"], r["detail"])
                self.assertIn("pressed Enter again", r["detail"])
                calls = self.calls()
                self.assertEqual(len(calls), 4)
                self.assertEqual(calls[2], ["agent", "send-keys", "w1:p2", "enter"])
                self.assertEqual(calls[3], ["agent", "wait", "w1:p2", "--timeout", "3000",
                                            "--until", "working", "--until", "blocked"])

    def test_submit_wait_fails_after_enter(self):
        self.write(os.path.join(self.herdr_dir, "prompt"), "agent_prompt_stalled")
        self.write(os.path.join(self.herdr_dir, "wait"), "timeout")
        r = self.submit()[1]
        self.assertFalse(r["delivered"])
        self.assertIn("did not start after a retried Enter", r["detail"])
        self.assertIn("timeout", r["detail"])

    def test_submit_enter_fails(self):
        self.write(os.path.join(self.herdr_dir, "prompt"), "pane_busy")
        self.write(os.path.join(self.herdr_dir, "keys-fail"), "")
        r = self.submit()[1]
        self.assertFalse(r["delivered"])
        self.assertIn("Enter failed", r["detail"])
        self.assertIn("Too vague.", self.read(self.topics))

    def test_submit_ok_sends_no_enter(self):
        self.submit()
        self.assertEqual([c[:2] for c in self.calls()], [["agent", "list"], ["agent", "prompt"]])

    def test_submit_without_herdr(self):
        os.environ["HERDR_BIN"] = os.path.join(self.d, "missing-herdr")
        code, r, _ = self.submit()
        self.assertEqual(code, 200)
        self.assertFalse(r["delivered"])
        self.assertIn("herdr not found", r["detail"])
        self.assertIn("Too vague.", self.read(self.topics))
        self.assertFalse(self.req("GET", "/api/state")[1]["target"]["herdr"])
        self.assertEqual(self.req("GET", "/api/agents")[1], [])

    def test_submit_without_target(self):
        self.board.pane = None
        r = self.submit()[1]
        self.assertFalse(r["delivered"])
        self.assertIn("no target pane", r["detail"])

    def test_submit_bad(self):
        self.assertEqual(self.req("POST", "/api/submit", {"comments": []})[0], 400)
        self.assertEqual(self.req("POST", "/api/submit",
                                  {"comments": [{"topic": "nope", "text": "x"}]})[0], 404)
        self.assertEqual(self.read(self.topics), TOPICS)

    # --- SSE -------------------------------------------------------------
    def test_events(self):
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        c.request("GET", "/events", headers={"Host": "127.0.0.1:%d" % self.port})
        r = c.getresponse()
        self.assertEqual(r.getheader("Content-Type"), "text/event-stream")

        def next_event():
            lines = []
            while True:
                line = r.fp.readline().decode()
                if line == "\n" and lines and lines[0].startswith("event:"):
                    return lines
                if line == "\n":
                    lines = []
                if line.strip():
                    lines.append(line.strip())
        first = next_event()
        self.assertIn("event: change", first)
        time.sleep(0.1)
        self.write(self.topics, TOPICS + "* New\n")
        ev = next_event()
        self.assertEqual(ev[0], "event: change")
        self.assertEqual(ev[1], "data: " + board.sha((TOPICS + "* New\n").encode()))
        time.sleep(0.1)
        self.write(os.path.join(self.notes, "docs", "example.org"), "changed, longer text\n")
        self.assertEqual(next_event()[0], "event: change")
        c.close()


class CliTest(unittest.TestCase):
    def test_seed_and_check(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "a", "mimir", "topics.org")
            self.assertTrue(board.seed(p))
            with open(p) as f:
                self.assertIn("#+title: Mimir topics", f.read())
            self.assertFalse(board.seed(p))
            self.assertEqual(os.listdir(os.path.dirname(p)), ["topics.org"])
            old = board.TEMPLATE
            board.TEMPLATE = os.path.join(d, "missing.org")
            try:
                q = os.path.join(d, "b", "topics.org")
                board.seed(q)
                with open(q) as f:
                    self.assertEqual(f.read(), board.MINIMAL_HEADER)
            finally:
                board.TEMPLATE = old
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                self.assertEqual(board.main(["--check", "--topics", p]), 0)
            self.assertIn("0 topic(s)", buf.getvalue())
            with contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(board.main(["--check", "--topics", os.path.join(d, "none.org")]), 1)

    def test_default_topics(self):
        old = {k: os.environ.get(k) for k in ("MIMIR_TOPICS", "NOTES_DIR")}
        try:
            os.environ["MIMIR_TOPICS"] = "/x/t.org"
            self.assertEqual(board.default_topics(), "/x/t.org")
            del os.environ["MIMIR_TOPICS"]
            os.environ["NOTES_DIR"] = "/n"
            self.assertEqual(board.default_topics(), "/n/mimir/topics.org")
        finally:
            for k, v in old.items():
                os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v)


if __name__ == "__main__":
    unittest.main()
