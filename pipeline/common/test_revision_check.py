"""Tests for revision_check.py (#193 item 4): installed copies against a reviewed revision.

Every test makes its own scratch git repository and install folder. No network.
Run: python3 -m unittest pipeline/common/test_revision_check.py
"""
import hashlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import revision_check as rc  # noqa: E402


def git(repo, *args):
    env = {"PATH": "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin", "HOME": repo,
           "GIT_CONFIG_NOSYSTEM": "1", "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.org",
           "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.org"}
    return subprocess.run(["git", "-C", repo, *args], env=env, check=True, capture_output=True, text=True).stdout.strip()


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class Scratch(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="revcheck-")
        self.root = os.path.realpath(self.tmp.name)
        self.repo = os.path.join(self.root, "repo")
        self.install = os.path.join(self.root, "install")
        os.makedirs(os.path.join(self.repo, "pipeline", "audio"))
        os.makedirs(os.path.join(self.repo, "pipeline", "common"))
        os.makedirs(self.install)
        git(self.repo, "init", "-q")
        self.files = {"pipeline/audio/nightly.sh": b"#!/bin/zsh\necho night\n",
                      "pipeline/audio/run_all.py": b"print('batch')\n",
                      "pipeline/common/session_clock.py": b"YEAR = 2027\n"}
        for p, data in self.files.items():
            with open(os.path.join(self.repo, p), "wb") as f:
                f.write(data)
        git(self.repo, "add", "-A")
        git(self.repo, "commit", "-q", "-m", "reviewed")
        self.rev = git(self.repo, "rev-parse", "HEAD")
        for p, data in self.files.items():
            with open(os.path.join(self.install, os.path.basename(p)), "wb") as f:
                f.write(data)
        self.specs = list(self.files)

    def tearDown(self):
        self.tmp.cleanup()

    def run_main(self, argv):
        out = io.StringIO()
        with redirect_stdout(out):
            code = rc.main(argv)
        return code, out.getvalue()


class Check(Scratch):
    def test_all_match_pass_and_print_the_revision(self):
        code, out = self.run_main(["check", "--repo", self.repo, "--rev", "HEAD", "--install", self.install, *self.specs])
        self.assertEqual(code, 0, out)
        self.assertIn(f"revision {self.rev}", out)
        self.assertEqual(out.count("PASS "), 3, out)
        self.assertNotIn("FAIL", out)

    def test_a_changed_installed_copy_fails_by_name(self):
        with open(os.path.join(self.install, "run_all.py"), "ab") as f:
            f.write(b"# hand edit\n")
        code, out = self.run_main(["check", "--repo", self.repo, "--rev", self.rev, "--install", self.install, *self.specs])
        self.assertEqual(code, 1, out)
        line = next(l for l in out.splitlines() if "run_all.py" in l)
        self.assertTrue(line.startswith("FAIL "), line)
        self.assertIn("differs", line)
        self.assertEqual(out.count("PASS "), 2, out)

    def test_a_missing_installed_copy_fails(self):
        os.rename(os.path.join(self.install, "nightly.sh"), os.path.join(self.root, "moved-nightly.sh"))
        code, out = self.run_main(["check", "--repo", self.repo, "--rev", self.rev, "--install", self.install, *self.specs])
        self.assertEqual(code, 1)
        self.assertRegex(out, r"FAIL nightly\.sh .*not installed")

    def test_a_file_not_in_the_revision_fails(self):
        code, out = self.run_main(["check", "--repo", self.repo, "--rev", self.rev, "--install", self.install,
                                   *self.specs, "pipeline/audio/new_step.py"])
        self.assertEqual(code, 1)
        self.assertRegex(out, r"FAIL new_step\.py .*not in revision")

    def test_a_later_commit_is_judged_against_the_named_revision(self):
        with open(os.path.join(self.repo, "pipeline/audio/run_all.py"), "wb") as f:
            f.write(b"print('newer, unreviewed')\n")
        git(self.repo, "commit", "-q", "-am", "newer")
        code, out = self.run_main(["check", "--repo", self.repo, "--rev", self.rev, "--install", self.install, *self.specs])
        self.assertEqual(code, 0, out)
        code, out = self.run_main(["check", "--repo", self.repo, "--rev", "HEAD", "--install", self.install, *self.specs])
        self.assertEqual(code, 1, out)

    def test_working_tree_edits_do_not_count(self):
        with open(os.path.join(self.repo, "pipeline/audio/run_all.py"), "wb") as f:
            f.write(b"uncommitted\n")
        code, out = self.run_main(["check", "--repo", self.repo, "--rev", self.rev, "--install", self.install, *self.specs])
        self.assertEqual(code, 0, out)

    def test_install_name_can_differ(self):
        os.rename(os.path.join(self.install, "session_clock.py"), os.path.join(self.install, "clock.py"))
        specs = self.specs[:2] + ["pipeline/common/session_clock.py=clock.py"]
        code, out = self.run_main(["check", "--repo", self.repo, "--rev", self.rev, "--install", self.install, *specs])
        self.assertEqual(code, 0, out)

    def test_manifest_file_lists_the_files(self):
        man = os.path.join(self.root, "files.txt")
        with open(man, "w") as f:
            f.write("# the night job's files\n\n" + "\n".join(self.specs) + "\n")
        code, out = self.run_main(["check", "--repo", self.repo, "--rev", self.rev, "--install", self.install, "--files", man])
        self.assertEqual(code, 0, out)
        self.assertEqual(out.count("PASS "), 3)

    def test_unknown_revision_is_a_usage_error(self):
        code, out = self.run_main(["check", "--repo", self.repo, "--rev", "no-such-rev", "--install", self.install, *self.specs])
        self.assertEqual(code, 2, out)

    def test_no_files_is_a_usage_error(self):
        code, _ = self.run_main(["check", "--repo", self.repo, "--rev", self.rev, "--install", self.install])
        self.assertEqual(code, 2)

    def test_a_path_escaping_the_install_folder_is_refused(self):
        code, out = self.run_main(["check", "--repo", self.repo, "--rev", self.rev, "--install", self.install,
                                   "pipeline/audio/run_all.py=../repo/pipeline/audio/run_all.py"])
        self.assertEqual(code, 2, out)

    def test_compare_returns_rows(self):
        rows = rc.compare(self.repo, self.rev, self.install, rc.parse_specs(self.specs))
        self.assertEqual([r.ok for r in rows], [True, True, True])
        self.assertEqual(rows[0].installed_sha, sha(self.files["pipeline/audio/nightly.sh"]))


class RecordAndStamp(Scratch):
    def test_record_writes_revision_json_only_when_all_pass(self):
        code, out = self.run_main(["check", "--repo", self.repo, "--rev", self.rev, "--install", self.install, "--record", *self.specs])
        self.assertEqual(code, 0, out)
        with open(os.path.join(self.install, rc.RECORD_NAME)) as f:
            rec = json.load(f)
        self.assertEqual(rec["revision"], self.rev)
        self.assertEqual(rec["files"]["run_all.py"], {"path": "pipeline/audio/run_all.py", "sha256": sha(self.files["pipeline/audio/run_all.py"])})
        self.assertNotIn(self.root, json.dumps(rec))   # no machine paths in the record

    def test_record_is_not_written_on_a_failure(self):
        with open(os.path.join(self.install, "run_all.py"), "ab") as f:
            f.write(b"#\n")
        code, out = self.run_main(["check", "--repo", self.repo, "--rev", self.rev, "--install", self.install, "--record", *self.specs])
        self.assertEqual(code, 1)
        self.assertFalse(os.path.exists(os.path.join(self.install, rc.RECORD_NAME)))
        self.assertIn("not recorded", out)

    def test_stamp_prints_the_recorded_revision_and_each_hash(self):
        self.run_main(["check", "--repo", self.repo, "--rev", self.rev, "--install", self.install, "--record", *self.specs])
        lines = rc.stamp(self.install, ["nightly.sh", "run_all.py"], job="nightly")
        self.assertEqual(lines[0], f"revision: nightly runs {self.rev}")
        self.assertIn(f"revision: nightly.sh {sha(self.files['pipeline/audio/nightly.sh'])} matches", lines[1])
        self.assertEqual(len(lines), 3)

    def test_stamp_flags_a_file_changed_since_the_check(self):
        self.run_main(["check", "--repo", self.repo, "--rev", self.rev, "--install", self.install, "--record", *self.specs])
        with open(os.path.join(self.install, "run_all.py"), "ab") as f:
            f.write(b"# later hand edit\n")
        lines = rc.stamp(self.install, ["run_all.py"], job="nightly")
        self.assertIn("CHANGED since the revision check", lines[1])

    def test_stamp_without_a_record_says_unchecked(self):
        lines = rc.stamp(self.install, ["nightly.sh"], job="nightly")
        self.assertEqual(lines[0], "revision: nightly runs UNCHECKED (no revision record; run revision_check.py check --record)")
        self.assertIn("not in the record", lines[1])

    def test_stamp_with_no_record_and_no_names_hashes_every_script_in_the_folder(self):
        with open(os.path.join(self.install, "notes.txt"), "w") as f:
            f.write("not a script\n")
        lines = rc.stamp(self.install, job="nightly")
        self.assertTrue(lines[0].startswith("revision: nightly runs UNCHECKED"), lines)
        self.assertEqual([l.split()[1] for l in lines[1:]], ["nightly.sh", "run_all.py", "session_clock.py"])
        self.assertTrue(all(l.endswith("not in the record") for l in lines[1:]), lines)

    def test_log_stamp_writes_through_the_jobs_own_log(self):
        got = []
        rc.log_stamp("export", got.append, install=self.install, names=["run_all.py"])
        self.assertEqual(got[0], "revision: export runs UNCHECKED (no revision record; run revision_check.py check --record)")
        self.assertIn(sha(self.files["pipeline/audio/run_all.py"]), got[1])

    def test_log_stamp_never_raises(self):
        got = []
        rc.log_stamp("export", got.append, install=os.path.join(self.root, "no-such-folder"))
        self.assertTrue(got and got[0].startswith("revision: export runs UNCHECKED"), got)

    def test_stamp_never_raises_on_a_missing_file(self):
        lines = rc.stamp(self.install, ["gone.py"], job="nightly")
        self.assertIn("gone.py missing", lines[1])

    def test_stamp_with_no_names_lists_every_recorded_file(self):
        self.run_main(["check", "--repo", self.repo, "--rev", self.rev, "--install", self.install, "--record", *self.specs])
        code, out = self.run_main(["stamp", "--install", self.install, "--job", "nightly"])
        self.assertEqual(code, 0)
        lines = out.strip().splitlines()
        self.assertEqual(lines[0], f"revision: nightly runs {self.rev}")
        self.assertEqual(sorted(l.split()[1] for l in lines[1:]), ["nightly.sh", "run_all.py", "session_clock.py"])
        self.assertTrue(all(l.endswith("matches") for l in lines[1:]), lines)

    def test_stamp_cli_exits_zero_even_when_unchecked(self):
        code, out = self.run_main(["stamp", "--install", self.install, "--job", "nightly", "nightly.sh"])
        self.assertEqual(code, 0)
        self.assertIn("UNCHECKED", out)


class NoMachinePaths(unittest.TestCase):
    def test_source_names_no_machine_or_home_path(self):
        with open(os.path.join(HERE, "revision_check.py")) as f:
            src = f.read()
        for bad in ("/Users/", "/Volumes/", "LaunchAgents"):
            self.assertNotIn(bad, src)


if __name__ == "__main__":
    unittest.main()
