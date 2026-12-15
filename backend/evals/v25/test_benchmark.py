"""Test the measurement, not whether the product still makes a particular mistake."""

import json
import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from evals.v25 import run


def sample(expected, actual):
    return dict(expected=expected, actual=actual, refs=[])


class BenchmarkTests(unittest.TestCase):
    def test_inputs_are_paired(self):
        _, cases = run.load_cases()
        original = [c for c in cases if c["group"] == "blind"]
        self.assertEqual((len(original), sum(len(c["keys"]) for c in original)), (29, 92))
        by_id = {c["case"]: c for c in cases}
        personal, ref = by_id["A01_related"], by_id["A13_reference"]
        self.assertEqual(personal["files"], ref["files"])
        self.assertNotEqual(personal["role"], ref["role"])
        self.assertEqual(personal["files"], by_id["C03_signup_v1"]["files"])
        self.assertEqual(by_id["C04_signup_v2"]["version"], 2)
        for a, b in [
            ("B01_group_oneline", "B02_group_multiline"),
            ("B06_plan", "B07_plan_one_line"),
        ]:
            left, right = (next(iter(by_id[k]["files"].values())) for k in [a, b])
            self.assertEqual(left.split(), right.split())

    def test_partial_is_not_green_and_unassessed_is_not_success(self):
        out = run.stats(
            [
                sample("partial", "supported"),
                sample("supported", "partial"),
                sample("gap", "gap"),
                sample("supported", "unsupported"),
                sample("coverage", "unsupported"),
            ]
        )
        self.assertEqual((out["judged"], out["exact"], out["coverage_only"]), (4, 1, 1))
        self.assertEqual((out["false_green"], out["missed_green"]), (1, 2))
        self.assertEqual(out["unassessed"], 2)
        self.assertEqual(out["true_green"], 0)

    def test_all_gap_and_all_green_cannot_win(self):
        for verdict in ("gap", "supported"):
            out = run.stats([sample(k, verdict) for k in ("gap", "supported", "coverage")])
            self.assertEqual(out["exact"], 1)
            self.assertEqual(out["false_green"] + out["missed_green"], 1)
            self.assertEqual(out["coverage_green"], int(verdict == "supported"))

    def test_malformed_reference_is_reported(self):
        row = sample("supported", "supported")
        row["refs"] = [dict(role="portfolio", exact=False), dict(role="reference", exact=True)]
        out = run.stats([row])
        self.assertEqual((out["bad_refs"], out["unbacked"]), (1, 1))

    def test_no_connections(self):
        for event in ("socket.connect", "socket.getaddrinfo", "socket.bind", "sqlite3.connect"):
            with self.assertRaises(RuntimeError):
                run.offline(event, ())

    def test_replay_and_output_contract(self):
        with TemporaryDirectory() as temp:
            dest = Path(temp) / "trial"
            cmd = [
                sys.executable,
                "-I",
                "-B",
                "-X",
                "utf8",
                str(run.HERE / "run.py"),
                "--strict",
                "--output",
                str(dest),
            ]
            proc = subprocess.run(cmd, cwd=temp, capture_output=True, encoding="utf8", timeout=60)
            self.assertTrue((dest / "result.json").is_file(), proc.stderr)
            raw = (dest / "result.json").read_bytes()
            data = json.loads(raw)
            self.assertEqual(proc.returncode, int(not data["quality_passed"]))
            self.assertTrue(data["repeat_equal"])
            self.assertEqual(len(data["rows"]), 108)
            self.assertEqual(len(data["comparisons"]), 11)
            self.assertEqual(data["groups"]["blind"]["judged"], 86)
            self.assertEqual(len(data["guards"]), 8)
            self.assertIn("evals/v25/expected.json", data["sha256"])
            self.assertIn("app/tools/matcher.py", data["sha256"])
            self.assertIn("受控回答", (dest / "report.md").read_text("utf8"))
            again = subprocess.run(cmd, cwd=temp, capture_output=True, timeout=20)
            self.assertEqual(again.returncode, 2)
            self.assertEqual((dest / "result.json").read_bytes(), raw)


if __name__ == "__main__":
    unittest.main()
