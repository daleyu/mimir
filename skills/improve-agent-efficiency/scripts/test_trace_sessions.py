#!/usr/bin/env python3
"""Tests for trace_sessions.py with synthetic transcripts. Run: python3 test_trace_sessions.py"""

import contextlib
import io
import json
import os
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import trace_sessions as tr  # noqa: E402

SID = "11111111-2222-3333-4444-555555555555"
T = "2026-01-10T10:%02d:00Z"


def user(text, minute=0, meta=None):
    r = {"type": "user", "timestamp": T % minute, "message": {"role": "user", "content": text}}
    if meta:
        r["isMeta"] = True
    return r


def tool_use(name, inp, tid, minute=0):
    return {"type": "assistant", "timestamp": T % minute, "message": {"content": [
        {"type": "tool_use", "id": tid, "name": name, "input": inp}]}}


def reply(text, minute=0, tokens=0):
    return {"type": "assistant", "timestamp": T % minute, "message": {
        "content": [{"type": "text", "text": text}],
        "usage": {"input_tokens": tokens, "output_tokens": 0}}}


def result(tid, text="ok", error=False, extra=None):
    r = {"type": "user", "message": {"content": [
        {"type": "tool_result", "tool_use_id": tid, "content": text, "is_error": error}]}}
    if extra:
        r["toolUseResult"] = extra
    return r


SESSION = [
    user("<command-message>mimir</command-message>\n<command-name>/mimir</command-name>"),
    tool_use("Bash", {"command": "cat ~/.mimir/notes/state.md"}, "t0"),
    result("t0"),
    user("make a todos skill", 1),
    tool_use("Agent", {"subagent_type": "claude", "description": "Draft plan",
                       "prompt": "Write a plan first.", "run_in_background": True}, "t1", 1),
    result("t1", "launched", extra={"agentId": "aaa"}),
    reply("Drafting a plan.", 2),
    user("you dont need a plan just make the changes", 3),
    tool_use("SendMessage", {"to": "aaa", "message": "skip the plan"}, "t2", 3),
    result("t2"),
    tool_use("Bash", {"command": "ls ~/notes; git -C ~/notes status"}, "t3", 4),
    result("t3"),
    tool_use("Bash", {"command": "cd /tmp && codex exec -s read-only 'x' </dev/null"}, "t4", 4),
    result("t4"),
    user("Another Claude session sent a message:\n<agent-message from=\"aaa\">done", 5, meta=True),
]
AGENT = [
    user("Write a plan first.", 1),
    tool_use("Bash", {"command": "false"}, "s1", 1),
    result("s1", "exit 1", error=True),
    user("skip the plan", 3),
    tool_use("Agent", {"subagent_type": "worker", "description": "nested",
                       "prompt": "do it"}, "s2", 3),
    result("s2"),
    reply("BLOCKED: which repo?", 6, tokens=500),
]
NESTED = [user("do it", 3), reply("done", 4, tokens=10)]


class TraceTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = self.tmp.name
        self.claude = os.path.join(root, "claude")
        self.codex = os.path.join(root, "codex")
        self.home = os.path.join(root, "mimir")
        proj = os.path.join(self.claude, "projects", "-proj")
        sub = os.path.join(proj, SID, "subagents")
        os.makedirs(sub)
        self.path = os.path.join(proj, SID + ".jsonl")
        self.dump(self.path, SESSION)
        self.dump(os.path.join(sub, "agent-aaa.jsonl"), AGENT)
        self.dump(os.path.join(sub, "agent-bbb.jsonl"), NESTED)
        self.meta(sub, "aaa", {"agentType": "claude", "description": "Draft plan",
                               "toolUseId": "t1", "spawnDepth": 1, "finished": True})
        self.meta(sub, "bbb", {"agentType": "worker", "description": "nested",
                               "toolUseId": "s2", "spawnDepth": 2, "finished": True})
        # A non-Mimir session that only mentions the word.
        self.dump(os.path.join(proj, "other.jsonl"), [user("tell me about mimir")])
        codex_dir = os.path.join(self.codex, "sessions", "2026", "01", "10")
        os.makedirs(codex_dir)
        self.dump(os.path.join(codex_dir, "rollout-2026-01-10T10-00-00-"
                               "01a1de13-9efa-7290-8a70-fccf0c98220e.jsonl"), [
            {"type": "response_item", "payload": {"type": "message", "role": "user",
                                                  "content": [{"type": "input_text", "text": "$mimir"}]}},
            {"type": "response_item", "payload": {"type": "function_call", "name": "shell",
                                                  "arguments": "{\"cmd\": \"herdr agent list\"}"}},
        ])
        self.saved = (tr.CLAUDE_DIR, tr.CODEX_DIR)
        tr.CLAUDE_DIR, tr.CODEX_DIR = self.claude, self.codex

    def tearDown(self):
        tr.CLAUDE_DIR, tr.CODEX_DIR = self.saved
        self.tmp.cleanup()

    @staticmethod
    def dump(path, recs):
        with open(path, "w") as f:
            for r in recs:
                f.write(json.dumps(r) + "\n")
            f.write("{not json\n")  # truncated last line must be skipped

    @staticmethod
    def meta(sub, aid, m):
        with open(os.path.join(sub, "agent-%s.meta.json" % aid), "w") as f:
            json.dump(m, f)

    def run_cli(self, *argv):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            tr.main(list(argv) + ["--home", self.home])
        return buf.getvalue()

    def test_list(self):
        out = self.run_cli("list", "--days", "100000")
        self.assertIn(SID, out)
        self.assertIn("codex", out)
        self.assertNotIn("other", out)
        self.assertNotIn("(reviewed)", out)
        os.makedirs(os.path.join(self.home, "reviews"))
        open(os.path.join(self.home, "reviews", "2026-01-11-%s.md" % SID[:8]), "w").close()
        self.assertIn("(reviewed)", self.run_cli("list", "--days", "100000"))

    def test_show_claude(self):
        t = tr.trace_claude(tr.resolve(SID[:8]), 200)
        flags = "\n".join(t["flags"])
        self.assertIn("dispatched type 'claude'", flags)
        self.assertIn("user pushback or correction: you dont need a plan", flags)
        self.assertIn("mid-flight message to aaa", flags)
        self.assertIn("orchestrator did task work itself: Bash ls ~/notes", flags)
        self.assertNotIn("~/.mimir/notes", flags)          # notes bookkeeping is allowed
        self.assertNotIn("codex exec", flags)              # shell dispatch is allowed
        self.assertIn("agent aaa returned BLOCKED", flags)
        self.assertIn("agent aaa needed 1 follow-up", flags)
        a = t["agents"]["aaa"]
        self.assertEqual((a["errors"], a["tokens"], a["minutes"]), (1, 500, 5.0))
        self.assertEqual(t["agents"]["bbb"]["parent"], "aaa")
        kinds = [e["kind"] for e in t["events"]]
        self.assertIn("hand-back", kinds)
        self.assertIn("redirect", kinds)

    def test_show_codex_and_render(self):
        out = self.run_cli("show", "01a1de13")
        self.assertIn("DISPATCH shell", out)
        out = self.run_cli("show", self.path)
        self.assertIn("DISPATCH claude -> agent aaa bg: Draft plan", out)

    def test_unknown_session(self):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            self.run_cli("show", "ffff")


if __name__ == "__main__":
    unittest.main()
