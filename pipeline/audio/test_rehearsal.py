"""The scheduler rehearsal (rehearse.py) as part of the test suite: the real nightly wrapper, end to
end, in a scratch folder with stubs. Run: python3 pipeline/audio/test_rehearsal.py"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import rehearse


class Rehearsal(unittest.TestCase):
    def test_every_scenario_passes(self):
        self.assertEqual(rehearse.main([]), 0)


if __name__ == "__main__":
    unittest.main()
