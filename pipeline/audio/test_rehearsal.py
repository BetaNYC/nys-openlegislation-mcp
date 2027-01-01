"""The scheduler rehearsal (rehearse.py) as part of the test suite: the real nightly wrapper, end to
end, in a scratch folder with stubs. Run: python3 pipeline/audio/test_rehearsal.py"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import rehearse


@unittest.skipUnless(rehearse.SANDBOXED, rehearse.NO_SANDBOX)
class Rehearsal(unittest.TestCase):
    def test_every_scenario_passes(self):
        self.assertEqual(rehearse.main([]), 0)

    def test_missing_node_fails_the_export_import_checks(self):
        """No node, better-sqlite3 or dist/: a FAIL row, never a quiet skip (#177 review, round 2).
        ALLOW_MISSING_TOOLS=1 makes it a skip that says so."""
        real, env = rehearse.node_ready, os.environ.pop("ALLOW_MISSING_TOOLS", None)
        try:
            rehearse.node_ready = lambda: None
            r = rehearse.Report()
            rehearse.export_import(r)
            self.assertTrue(any(row[0] == "export_import" and "node" in row[1] for row in r.failed), r.rows)
            os.environ["ALLOW_MISSING_TOOLS"] = "1"
            r = rehearse.Report()
            rehearse.export_import(r)
            self.assertEqual(r.failed, [])
        finally:
            rehearse.node_ready = real
            os.environ.pop("ALLOW_MISSING_TOOLS", None)
            if env is not None:
                os.environ["ALLOW_MISSING_TOOLS"] = env


if __name__ == "__main__":
    unittest.main()
