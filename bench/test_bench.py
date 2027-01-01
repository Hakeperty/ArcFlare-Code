"""python3 bench/test_bench.py: the checks pass right answers and catch planted wrong ones."""

import copy
import json
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import sandbox
import tasks

ALL = tasks.build()
BY = {t["id"]: t for t in ALL}


class Tasks(unittest.TestCase):
    def test_count_and_repeatable(self):
        self.assertEqual(len(ALL), 200)
        self.assertEqual(len(BY), 200)
        self.assertEqual([t["prompt"] for t in ALL], [t["prompt"] for t in tasks.build()])
        kinds = [t["kind"] for t in ALL]
        self.assertEqual({k: kinds.count(k) for k in kinds}, {"code": 50, "maths": 50, "tools": 50, "long": 25, "exact": 25})

    def test_right_answers_pass(self):
        self.assertEqual([t["id"] for t in ALL if t["check"](t["gold"]) is not True], [])

    def test_empty_and_wrong_answers_fail(self):
        for t in ALL:
            self.assertFalse(t["check"]({"content": ""}) and t["gold"].get("tool_calls") != [], t["id"])
            g = t["gold"]
            if t["kind"] == "tools":
                if g["tool_calls"]:
                    for c in range(len(g["tool_calls"])):
                        bad = copy.deepcopy(g)
                        f = bad["tool_calls"][c]["function"]
                        a = json.loads(f["arguments"])
                        for k, v in a.items():
                            b = {**a, k: (not v) if isinstance(v, bool) else v + 1 if isinstance(v, (int, float)) else v + "x"}
                            f["arguments"] = json.dumps(b)
                            self.assertFalse(t["check"](bad), (t["id"], k))
                    self.assertFalse(t["check"]({"tool_calls": g["tool_calls"] * 2}), t["id"])
                else:
                    self.assertFalse(t["check"]({"tool_calls": [{"function": {"name": "set_timer", "arguments": "{}"}}]}))
            elif t["kind"] == "exact":
                self.assertFalse(t["check"]({"content": "Here it is: " + g["content"]}), t["id"])
            elif t["kind"] == "code":
                name = t["prompt"].split("`")[1]
                self.assertFalse(t["check"]({"content": f"```python\ndef {name}(*a): return None\n```"}), t["id"])
                self.assertFalse(t["check"]({"content": f"```python\ndef {name}(*a): return a[0]\n```"}), t["id"])
            else:
                self.assertFalse(t["check"]({"content": g["content"] + "7"}), t["id"])

    def test_format_variants_that_are_right(self):
        t = BY["maths-00"]
        n = t["gold"]["content"].split()[-1]
        self.assertTrue(t["check"]({"content": f"So 1 + 1.\n\n**Answer: {int(n):,}**"}))
        self.assertTrue(t["check"]({"content": f"<think>Answer: 1</think>Answer: {n}"}))

    def test_sandbox_refuses(self):
        for body in ("open('/etc/passwd').read()", "__import__('os').listdir('/')", "__import__('os').system('true')",
                     "__import__('socket').create_connection(('127.0.0.1', 9))", "open('x', 'w')", "exit()"):
            self.assertIsNone(sandbox.run(f"def f():\n    {body}\n    return 1", "f", [[]]), body)
        self.assertIsNotNone(sandbox.run("import colorsys, graphlib\ndef f(): return 1", "f", [[]]))  # not loaded beforehand
        self.assertEqual(sandbox.run("def f(): return 1", "f", [[]]), [["ok", ["number", 1.0]]])
        self.assertIsNone(sandbox.run("def f():\n    while True: pass", "f", [[]]))


if __name__ == "__main__":
    unittest.main()
