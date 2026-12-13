#!/usr/bin/env python3
"""Tests for orgtopics.py. Run: python3 test_orgtopics.py"""

import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import orgtopics as ot  # noqa: E402

SAMPLE = """#+title: Mimir topics
#+TODO: TODO | DONE

* Example project :work:
:PROPERTIES:
:ID: example-project
:STATUS: needs-you
:UPDATED: [2026-12-12 Sat 16:00]
:REPO: ~/src/example
:DOC: [[file:docs/example.org]]
:END:
** TL;DR
Summarise the example change.
Second line.
** Actions
*** TODO Approve the plan
*** DONE Read the doc
** Questions
*** QUESTION Option A or option B?
Some context.
*** ANSWERED Which branch?
main
** Comments
*** FEEDBACK [2026-12-12 Sat 16:05] tldr: tighten it
:PROPERTIES:
:ANCHOR: tldr
:QUOTE: Summarise the example change.
:END:
Tighten it.
,* not a heading
**** Reply [2026-12-12 Sat 16:20]
Done.
*** ADDRESSED [2026-12-12 Sat 16:06] action:0: old
** Log
- [2026-12-12 Sat 16:00] status backlog -> needs-you
** Notes
Free text
  indented

* Second topic
Preamble text.
** Notes
x"""


def ln(prefix):
    """1-based line of the first SAMPLE line starting with prefix."""
    return next(i for i, x in enumerate(SAMPLE.split("\n"), 1) if x.startswith(prefix))


class OrgTopicsTest(unittest.TestCase):
    def test_round_trip(self):
        for text in (SAMPLE, SAMPLE + "\n", "", "#+title: x\n", "* A\r\n** Log\r\n- x\r\n", "no newline"):
            doc = ot.parse(text)
            self.assertEqual("".join(doc.lines), text)

    def test_parse(self):
        topics = ot.topics_json(SAMPLE)
        self.assertEqual([t["id"] for t in topics], ["example-project", "second-topic"])
        t = topics[0]
        self.assertEqual(t["title"], "Example project")
        self.assertEqual(t["status"], "needs-you")
        self.assertEqual(t["updated"], "2026-12-12 Sat 16:00")
        self.assertEqual(t["props"], {"REPO": "~/src/example", "DOC": "[[file:docs/example.org]]"})
        self.assertEqual(t["doc"], "docs/example.org")
        self.assertEqual(t["tldr"], "Summarise the example change.\nSecond line.")
        self.assertEqual(t["actions"], [
            {"index": 0, "line": ln("*** TODO Approve"), "text": "Approve the plan", "done": False},
            {"index": 1, "line": ln("*** DONE Read"), "text": "Read the doc", "done": True}])
        self.assertEqual((t["line"], t["tags"]), (ln("* Example project"), ["work"]))
        self.assertEqual(t["tldr_line"], ln("** TL;DR"))
        self.assertEqual(t["questions"][1]["line"], ln("*** ANSWERED"))
        self.assertEqual(t["comments"][1]["line"], ln("*** ADDRESSED"))
        self.assertEqual(t["questions"][0], {
            "index": 0, "line": ln("*** QUESTION"), "text": "Option A or option B?",
            "answered": False, "body": "Some context."})
        self.assertTrue(t["questions"][1]["answered"])
        c = t["comments"]
        self.assertEqual(c[0]["anchor"], "tldr")
        self.assertEqual(c[0]["quote"], "Summarise the example change.")
        self.assertEqual(c[0]["text"], "Tighten it.\n* not a heading")
        self.assertEqual(c[0]["replies"], ["Done."])
        self.assertEqual(c[0]["state"], "open")
        self.assertEqual((c[1]["anchor"], c[1]["text"], c[1]["state"]), ("action:0", "old", "addressed"))
        self.assertEqual(t["log"], ["[2026-12-12 Sat 16:00] status backlog -> needs-you"])
        self.assertEqual(t["extra"], [{"title": "Notes", "line": ln("** Notes"),
                                       "body": "Free text\n  indented"}])
        self.assertEqual(topics[1]["status"], "backlog")
        self.assertEqual((topics[1]["tags"], topics[1]["tldr_line"]), ([], None))
        self.assertIsNone(topics[1]["doc"])
        self.assertEqual(ot.doc_path("docs/a.org"), "docs/a.org")

    def test_set_status(self):
        out = ot.set_status(SAMPLE, "example-project", "in-review", ts="2026-12-13 Sun 09:00")
        t = ot.topics_json(out)[0]
        self.assertEqual(t["status"], "in-review")
        self.assertEqual(t["updated"], "2026-12-13 Sun 09:00")
        self.assertEqual(t["log"][-1], "[2026-12-13 Sun 09:00] status needs-you -> in-review (board)")
        # Only touched lines change: the diff is two replaced lines plus one inserted.
        a, b = SAMPLE.split("\n"), out.split("\n")
        self.assertEqual(len(b), len(a) + 1)
        self.assertEqual(sum(1 for x in b if x not in a), 3)
        with self.assertRaises(ValueError):
            ot.set_status(SAMPLE, "example-project", "bogus")
        with self.assertRaises(ot.TopicError):
            ot.set_status(SAMPLE, "nope", "done")

    def test_set_status_creates_drawer_and_log(self):
        out = ot.set_status(SAMPLE, "second-topic", "done", ts="2026-12-13 Sun 09:00")
        t = ot.topics_json(out)[1]
        self.assertEqual(t["status"], "done")
        self.assertEqual(t["log"], ["[2026-12-13 Sun 09:00] status backlog -> done (board)"])
        self.assertTrue(out.endswith("** Notes\nx\n** Log\n- [2026-12-13 Sun 09:00] status backlog -> done (board)\n"))
        self.assertIn("* Second topic\n:PROPERTIES:\n:STATUS: done\n:UPDATED: [2026-12-13 Sun 09:00]\n:END:\n", out)
        self.assertTrue(out.startswith(SAMPLE.split("* Second topic")[0]))

    def test_toggle_action(self):
        out = ot.toggle_action(SAMPLE, "example-project", 0)
        self.assertIn("*** DONE Approve the plan\n", out)
        out = ot.toggle_action(out, "example-project", 1)
        self.assertIn("*** TODO Read the doc\n", out)
        self.assertEqual(ot.toggle_action(ot.toggle_action(SAMPLE, "example-project", 0), "example-project", 0), SAMPLE)
        with self.assertRaises(ot.TopicError):
            ot.toggle_action(SAMPLE, "example-project", 5)
        with self.assertRaises(ot.TopicError):
            ot.toggle_action(SAMPLE, "second-topic", 0)

    def test_add_comment(self):
        out = ot.add_comment(SAMPLE, "example-project", "question:0", "Option A or\noption B?",
                             "Use option B.\n* starred line\nthird", ts="2026-12-13 Sun 09:00")
        c = ot.topics_json(out)[0]["comments"][-1]
        self.assertEqual(c["anchor"], "question:0")
        self.assertEqual(c["quote"], "Option A or / option B?")
        self.assertEqual(c["text"], "Use option B.\n* starred line\nthird")
        self.assertEqual(c["state"], "open")
        self.assertIn("*** FEEDBACK [2026-12-13 Sun 09:00] question:0: Use option B.\n", out)
        self.assertEqual(len(ot.parse(out).topics), 2)
        # Missing section and the Log after it stay intact.
        out2 = ot.add_comment(SAMPLE, "second-topic", "topic", "", "hi", ts="t")
        t2 = ot.topics_json(out2)[1]
        self.assertEqual(t2["comments"][0]["text"], "hi")
        self.assertEqual([(e["title"], e["body"]) for e in t2["extra"]], [("Notes", "x")])

    def test_append_log_and_ensure_topic(self):
        out = ot.append_log(SAMPLE, "example-project", "hello", ts="t")
        self.assertEqual(ot.topics_json(out)[0]["log"][-1], "[t] hello")
        self.assertIn("- [t] hello\n** Notes", out)
        out = ot.ensure_topic(SAMPLE, "general", "General", ts="t")
        self.assertTrue(out.startswith(SAMPLE + "\n* General\n"))
        g = ot.topics_json(out)[-1]
        self.assertEqual((g["id"], g["status"]), ("general", "backlog"))
        self.assertEqual(ot.ensure_topic(out, "general", "General"), out)
        self.assertEqual(ot.topics_json(ot.ensure_topic("", "general", "General"))[0]["id"], "general")

    def test_timestamp(self):
        import datetime as dt
        self.assertEqual(ot.timestamp(dt.datetime(2026, 12, 12, 16, 5)), "2026-12-12 Sat 16:05")

    def test_atomic_write(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "topics.org")
            ot.atomic_write(p, b"one")
            os.chmod(p, 0o640)
            ot.atomic_write(p, b"two")
            with open(p, "rb") as f:
                self.assertEqual(f.read(), b"two")
            self.assertEqual(os.stat(p).st_mode & 0o777, 0o640)
            self.assertEqual(os.listdir(d), ["topics.org"])
            with self.assertRaises(TypeError):
                ot.atomic_write(p, "not bytes")
            self.assertEqual(os.listdir(d), ["topics.org"])


if __name__ == "__main__":
    unittest.main()
