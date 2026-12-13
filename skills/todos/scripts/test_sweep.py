#!/usr/bin/env python3
"""Tests for sweep.py with synthetic fixtures. Run: python3 test_sweep.py"""

import contextlib
import io
import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import sweep  # noqa: E402

STATE = """# State

## Active managers

- alpha (claude subagent, bg): ship feature A. Dispatched 2026-01-10.
- beta (claude subagent, bg): investigate B. Dispatched 2026-01-08.
- gamma (claude subagent, bg): research C.

## Projects

- proj-x: main at abc123, checked 2026-01-01.
- proj-y: no date here

## Tooling

- static tool note without a date
"""
QUEUE = """# Decision queue

- Pick a default repo? Rec: proj-x. (2026-01-09)
"""
PLAN = """#+TITLE: Sample
#+STATUS: REVIEW
* Goal
# FEEDBACK: tighten the scope
* FEEDBACK Example (delete me)
* ADDRESSED Old note
* QUESTION Which branch?
* ANSWERED Settled one
"""
TOPICS = """#+title: Mimir topics
#+TODO: TODO | DONE
#+TODO: QUESTION | ANSWERED
#+TODO: FEEDBACK | ADDRESSED

# * Commented example
# :STATUS: needs-you

* Ship the thing
:PROPERTIES:
:ID: ship
:STATUS: needs-you
:UPDATED: [2026-01-10 Sat 09:00]
:END:
** TL;DR
Almost there.
** Actions
*** TODO Approve the release
*** DONE Read the plan
** Questions
*** QUESTION Tag it v2?
*** ANSWERED Which remote?
main
** Comments
*** FEEDBACK [2026-01-10 Sat 09:05] tldr: wording is off
:PROPERTIES:
:ANCHOR: tldr
:END:
Please fix.
*** ADDRESSED [2026-01-09 Fri 09:05] topic: done already
* Old work
:PROPERTIES:
:STATUS: in-progress
:UPDATED: [2026-01-02 Fri]
:END:
* Undated idea
* Finished
:PROPERTIES:
:ID: fin
:STATUS: done
:UPDATED: [2025-12-01 Mon]
:END:
"""
HERDR = r"""#!/bin/sh
case "$*" in
  "machine list --json") echo '[]' ;;
  "agent list") echo '{"result":{"agents":[
    {"agent":"claude","agent_status":"blocked","pane_id":"w1:p1","workspace_id":"w1","terminal_title_stripped":"needs ok"},
    {"agent":"codex","agent_status":"working","pane_id":"w1:p2","workspace_id":"w1"},
    {"agent":"claude","agent_status":"working","pane_id":"w9:p9","workspace_id":"w9"}]}}' ;;
  "workspace list") echo '{"result":{"workspaces":[{"workspace_id":"w1","label":"demo"}]}}' ;;
  *) exit 1 ;;
esac
"""


class SweepTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = self.tmp.name
        os.makedirs(os.path.join(self.home, "notes"))
        os.makedirs(os.path.join(self.home, "plans"))
        self.write("notes/state.md", STATE)
        self.write("notes/queue.md", QUEUE)
        self.write("plans/2026-01-09-sample.org", PLAN)
        bindir = os.path.join(self.home, "bin")
        os.makedirs(bindir)
        self.write("bin/herdr", HERDR)
        os.chmod(os.path.join(bindir, "herdr"), stat.S_IRWXU)
        self.env = {k: os.environ.get(k)
                    for k in ("PATH", "HERDR_ENV", "HERDR_PANE_ID", "MIMIR_TOPICS", "NOTES_DIR")}
        self.topics = os.path.join(self.home, "topics.org")  # absent unless a test writes it
        os.environ["MIMIR_TOPICS"] = self.topics
        os.environ.pop("NOTES_DIR", None)
        os.environ["PATH"] = bindir + os.pathsep + os.environ["PATH"]
        os.environ["HERDR_ENV"] = "1"
        os.environ["HERDR_PANE_ID"] = "w9:p9"  # the caller's own pane is skipped

    def tearDown(self):
        for k, v in self.env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.tmp.cleanup()

    def write(self, rel, text):
        with open(os.path.join(self.home, rel), "w") as f:
            f.write(text)

    def sweep(self, agents=None, today="2026-01-10", cfg=None, snapshot=True):
        import datetime as dt
        conf = dict(sweep.DEFAULTS, **(cfg or {}))
        return sweep.build(self.home, conf, agents, dt.date.fromisoformat(today), snapshot)

    def test_groups(self):
        agents = [{"name": "alpha", "status": "running", "objective": "A"},
                  {"name": "beta", "status": "completed", "objective": "B"}]
        g = self.sweep(agents)["groups"]
        running, needs = "\n".join(g["Running"]), "\n".join(g["Needs you"])
        self.assertIn("alpha (subagent) running", running)
        self.assertIn("demo", running)                     # herdr workspace label
        self.assertNotIn("w9:p9", running)                 # own pane skipped
        self.assertIn("blocked: w1:p1", needs)
        self.assertIn("plan in REVIEW", needs)
        self.assertIn("open FEEDBACK (1)", needs)          # inline only; example ignored
        self.assertIn("Which branch?", needs)
        self.assertNotIn("Settled one", needs)
        self.assertIn("queue: Pick a default repo", needs)
        self.assertTrue(any("beta" in d for d in g["Done since last check"]))
        rec = "\n".join(g["Reconcile"])
        self.assertIn("beta finished (completed)", rec)
        self.assertIn("gamma not live", rec)
        self.assertNotIn("alpha", rec)

    def test_stale(self):
        stale = "\n".join(self.sweep([])["groups"]["Stale"])
        self.assertIn("9d old: proj-x", stale)
        self.assertIn("undated: proj-y", stale)            # time-sensitive section
        self.assertNotIn("static tool note", stale)        # Tooling: undated is fine
        self.assertNotIn("Pick a default repo", stale)     # 1 day old is fresh

    def test_no_agents_supplied(self):
        g = self.sweep(None)["groups"]
        self.assertEqual(g["Reconcile"], [])               # cannot judge liveness
        self.assertIn("in-session agents: not supplied (pass --agents)", g["Notes"])

    def test_snapshot_diff(self):
        self.sweep([{"name": "alpha", "status": "running"}])
        self.write("plans/2026-01-09-sample.org", PLAN.replace("REVIEW", "APPROVED"))
        done = "\n".join(self.sweep([], today="2026-01-11")["groups"]["Done since last check"])
        self.assertIn("session:alpha: was running, now gone", done)
        self.assertIn("REVIEW -> APPROVED", done)

    def test_repo_and_org(self):
        repo = os.path.join(self.home, "repo")
        git = ["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@t"]
        subprocess.run(["git", "init", "-q", "-b", "main", repo], check=True)
        subprocess.run(git + ["commit", "-q", "--allow-empty", "-m", "x"], check=True)
        self.write("repo/new.txt", "x")
        self.write("todo.org", "#+TODO: TODO NEXT WAITING | DONE\n* NEXT Write tests :work:\n"
                               "* TODO Later\n  DEADLINE: <2026-01-05 Mon>\n* DONE Finished\n")
        cfg = {"repos": [repo], "org_files": [os.path.join(self.home, "*.org")]}
        needs = "\n".join(self.sweep([], cfg=cfg)["groups"]["Needs you"])
        self.assertIn("1 dirty", needs)
        self.assertIn("main has no upstream", needs)
        self.assertIn("org NEXT Write tests (todo.org)", needs)
        self.assertIn("[deadline 2026-01-05]", needs)
        self.assertNotIn("Finished", needs)

    def test_finished_reported_once(self):
        beta = [{"name": "beta", "status": "completed", "objective": "B"}]
        first = self.sweep(beta)["groups"]["Done since last check"]
        again = self.sweep(beta, today="2026-01-11")["groups"]["Done since last check"]
        self.assertTrue(any("beta" in d for d in first))
        self.assertFalse(any("beta" in d for d in again))
        self.assertTrue(os.path.exists(sweep.snapshot_path(self.home)))
        self.assertFalse(os.path.exists(os.path.join(self.home, "notes", "todos-last.json")))

    def test_queue_not_duplicated_as_stale(self):
        stale = "\n".join(self.sweep([], today="2026-01-20")["groups"]["Stale"])
        self.assertNotIn("Pick a default repo", stale)

    def test_herdr_bad_json(self):
        self.write("bin/herdr", "#!/bin/sh\necho not-json\n")
        g = self.sweep([])["groups"]
        self.assertTrue(any("not JSON" in n for n in g["Notes"]))

    def test_cli_bad_agents_file(self):
        missing = os.path.join(self.home, "missing.json")
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            sweep.main(["--home", self.home, "--agents", missing, "--no-snapshot"])

    def test_cli_empty_home(self):
        os.environ["HERDR_ENV"] = ""
        empty = tempfile.mkdtemp(dir=self.home)
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            sweep.main(["--home", empty])
        self.assertIn("herdr: not inside Herdr", buf.getvalue())
        self.assertIn("no todos.json", buf.getvalue())

    def test_topics(self):
        self.write("topics.org", TOPICS)
        g = self.sweep([])["groups"]
        needs, stale = "\n".join(g["Needs you"]), "\n".join(g["Stale"])
        self.assertIn("topic needs you: Ship the thing (ship), 1 open actions", needs)
        self.assertIn("open QUESTION (1) in topic ship: Tag it v2?", needs)
        self.assertNotIn("Which remote?", needs)
        self.assertIn("open FEEDBACK (1) in topic ship: [2026-01-10 Sat 09:05] tldr: wording", needs)
        self.assertNotIn("done already", needs)
        self.assertNotIn("Commented example", needs + stale)
        self.assertIn("topic Old work (old-work) [in-progress] 8d old", stale)
        self.assertIn("topic Undated idea (undated-idea) [backlog] no :UPDATED:", stale)
        self.assertNotIn("Ship the thing", stale)          # 0 days old
        self.assertNotIn("Finished", stale)                # done topics never go stale
        self.assertFalse(any("topics file" in n for n in g["Notes"]))

    def test_topics_status_change(self):
        self.write("topics.org", TOPICS)
        self.sweep([])
        self.write("topics.org", TOPICS.replace(":STATUS: needs-you", ":STATUS: in-review"))
        done = "\n".join(self.sweep([], today="2026-01-11")["groups"]["Done since last check"])
        self.assertIn("topic ship: needs-you -> in-review", done)

    def test_topics_missing_and_paths(self):
        g = self.sweep([])["groups"]
        self.assertTrue(any("no topics file at" in n for n in g["Notes"]))
        os.environ.pop("MIMIR_TOPICS")
        os.environ["NOTES_DIR"] = "/n"
        self.assertEqual(sweep.topics_path(), "/n/mimir/topics.org")
        self.assertEqual(sweep.topics_path("/x.org"), "/x.org")

    def test_cli_topics_flag(self):
        os.environ["HERDR_ENV"] = ""
        other = os.path.join(self.home, "other.org")
        with open(other, "w") as f:
            f.write(TOPICS)
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            sweep.main(["--home", self.home, "--topics", other, "--no-snapshot"])
        self.assertIn("topic needs you: Ship the thing", buf.getvalue())


if __name__ == "__main__":
    unittest.main()
