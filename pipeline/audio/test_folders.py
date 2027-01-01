"""folders.py and folders.sh: one place for the two folders, env wins. The shell side (every scheduled
job) has no default since 2026-12-22: unset, missing or empty folders stop the job, saying why."""
import json, os, subprocess, sys, tempfile, unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import folders
from testkit import sandbox

HERE = os.path.dirname(os.path.abspath(__file__))


def sh(env):
    out = subprocess.run(["/bin/zsh", "-c", f'source "{HERE}/folders.sh"; print -r -- "$SENATE_AUDIO_ROOT|$SENATE_DIARIZE_HOME"'],
                         env=env, capture_output=True, text=True, check=True).stdout.strip()
    return tuple(out.split("|"))


class Folders(unittest.TestCase):
    def test_env_wins(self):
        env = {"HOME": "/tmp/h", "SENATE_AUDIO_ROOT": "/tmp/a", "SENATE_DIARIZE_HOME": "/tmp/d"}
        self.assertEqual(folders.audio_root(env), "/tmp/a")
        self.assertEqual(folders.diarize_home(env), "/tmp/d")
        self.assertEqual(sh(env), ("/tmp/a", "/tmp/d"))

    def test_shell_has_no_default_folder(self):
        env = {"HOME": "/tmp/h", "PATH": os.environ.get("PATH", "")}
        self.assertEqual(sh(env), ("", ""))

    def problem(self, env):
        r = subprocess.run(["/bin/zsh", "-f", "-c", f'source "{HERE}/folders.sh"; folders_problem'],
                           env=env, capture_output=True, text=True)
        return r.returncode, r.stdout.strip()

    def test_folders_problem_says_why(self):
        t = tempfile.mkdtemp()
        audio, pipe, empty = (os.path.join(t, n) for n in ("audio", "pipe", "empty"))
        for d, role in ((audio, "audio"), (pipe, "pipeline"), (empty, None)):
            os.makedirs(d)
            if role:
                open(os.path.join(d, ".pipeline-folder"), "w").write(role + "\n")
        base = {"PATH": os.environ.get("PATH", "")}
        self.assertEqual(self.problem({**base, "SENATE_AUDIO_ROOT": audio, "SENATE_DIARIZE_HOME": pipe}), (0, ""))
        for env, word in (({"SENATE_AUDIO_ROOT": audio}, "SENATE_DIARIZE_HOME is not set"),
                          ({"SENATE_AUDIO_ROOT": os.path.join(t, "nope"), "SENATE_DIARIZE_HOME": pipe}, "missing"),
                          ({"SENATE_AUDIO_ROOT": empty, "SENATE_DIARIZE_HOME": pipe}, ".pipeline-folder")):
            code, out = self.problem({**base, **env})
            self.assertNotEqual(code, 0, env)
            self.assertIn(word, out)
        # a script names only what it needs
        r = subprocess.run(["/bin/zsh", "-f", "-c", f'source "{HERE}/folders.sh"; folders_problem SENATE_AUDIO_ROOT'],
                           env={**base, "SENATE_AUDIO_ROOT": audio}, capture_output=True, text=True)
        self.assertEqual((r.returncode, r.stdout), (0, ""))

    def nightly(self, env):
        return subprocess.run(sandbox(["/bin/zsh", "-f", os.path.join(HERE, "nightly.sh")], tempfile.gettempdir()), env=env,
                              capture_output=True, text=True, timeout=30)

    def test_nightly_with_old_job_settings_says_why(self):
        # review round 2: an old-style job (no folder settings) exited 2 with nothing in any log
        base = {"PATH": "/usr/bin:/bin", "HOME": tempfile.mkdtemp()}
        r = self.nightly(base)
        self.assertEqual(r.returncode, 2)
        self.assertIn("SENATE_DIARIZE_HOME is not set", r.stderr)   # launchd keeps stderr in its log
        diar = tempfile.mkdtemp()
        open(os.path.join(diar, "nightly.sh"), "w").close()
        open(os.path.join(diar, ".pipeline-folder"), "w").write("pipeline\n")
        r = self.nightly({**base, "SENATE_DIARIZE_HOME": diar})
        self.assertEqual(r.returncode, 2)
        self.assertIn("SENATE_AUDIO_ROOT is not set", r.stderr)
        self.assertIn("SENATE_AUDIO_ROOT is not set", open(os.path.join(diar, "nightly.log")).read())

    def test_python_entry_points_refuse_unset_folders(self):
        # review round 2: a batch started straight from Python (launchd plist, old helper job) made
        # <HOME>/legislature-pipeline, logged "all done" and exited 0 with no folder settings at all
        cases = [("run_all.py", []), ("asr.py", ["vid", "2026"]), ("embed_sentences.py", ["vid"]),
                 ("diarize.py", ["vid"]), ("name.py", ["--", "vid"]), ("caption_offset.py", ["clip"]),
                 ("verify_guests.py", []), ("senators.py", []), ("export_dictionary.py", []), ("dictionary_candidates.py", [])]
        for script, args in cases:
            home = tempfile.mkdtemp()
            r = subprocess.run(sandbox([sys.executable, "-B", os.path.join(HERE, script)] + args, home), cwd=home,
                               env={"PATH": "/usr/bin:/bin", "HOME": home}, capture_output=True, text=True, timeout=60)
            self.assertEqual(r.returncode, 2, (script, r.stdout, r.stderr[-500:]))
            self.assertIn("SENATE_DIARIZE_HOME is not set", r.stderr, script)
            self.assertEqual(os.listdir(home), [], script)          # created nothing
        home, diar = tempfile.mkdtemp(), tempfile.mkdtemp()
        open(os.path.join(diar, ".pipeline-folder"), "w").write("pipeline\n")   # marker rule (A)
        os.mkdir(os.path.join(diar, "out"))
        open(os.path.join(diar, "out", "old1.failed"), "w").write('{"attempts": 9}')   # review round 1: broke the report
        r = subprocess.run(sandbox([sys.executable, "-B", os.path.join(HERE, "run_all.py")], tempfile.gettempdir()), cwd=home,
                           env={"PATH": "/usr/bin:/bin", "HOME": home, "SENATE_DIARIZE_HOME": diar},
                           capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 2)
        self.assertIn("SENATE_AUDIO_ROOT is not set", r.stderr)
        self.assertEqual(os.listdir(home), [])
        # #247 item 15, #205: the morning status reads this file; the batch stopped before it wrote it
        with open(os.path.join(diar, "out", "unresolved.json")) as f:
            u = json.load(f)
        self.assertEqual((len(u["unreadable_roots"]), [x["id"] for x in u["failed"]]), (1, ["old1"]))
        r = subprocess.run(sandbox([sys.executable, "-B", os.path.join(HERE, "run_all.py")], tempfile.gettempdir()), cwd=home,
                           env={"PATH": "/usr/bin:/bin", "HOME": home, "SENATE_DIARIZE_HOME": os.path.join(home, "gone"),
                                "SENATE_AUDIO_ROOT": diar}, capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 2)
        self.assertIn("missing", r.stderr)
        self.assertEqual(os.listdir(home), [])

    # --- maintainer decision, 2026-12-22: proof of the right folder is a marker file -----------------
    def marked(self, role, *files):
        d = tempfile.mkdtemp()
        if role:
            open(os.path.join(d, ".pipeline-folder"), "w").write(role + "\n")
        for f in files:
            open(os.path.join(d, f), "w").close()
        return d

    def test_marker_decides_the_folder(self):
        base = {"PATH": "/usr/bin:/bin"}
        audio_new, pipe = self.marked("audio"), self.marked("pipeline", "run_all.py")
        ok = {**base, "SENATE_AUDIO_ROOT": audio_new, "SENATE_DIARIZE_HOME": pipe}
        self.assertEqual(self.problem(ok), (0, ""))              # a new, empty audio folder can start
        self.assertIsNone(folders.problem(env=ok))
        bad = {"no marker": ({**ok, "SENATE_AUDIO_ROOT": self.marked(None, "x.m4a")}, ".pipeline-folder"),
               "wrong role": ({**ok, "SENATE_AUDIO_ROOT": pipe}, "pipeline"),
               "empty, no marker": ({**ok, "SENATE_DIARIZE_HOME": tempfile.mkdtemp()}, ".pipeline-folder")}
        for why, (env, word) in bad.items():
            with self.subTest(why=why):
                code, out = self.problem(env)
                self.assertNotEqual(code, 0)
                self.assertIn(word, out)
                self.assertIn(word, folders.problem(env=env) or "")

    def test_python_workers_refuse_unmarked_or_unset(self):
        for script in ("discover.py", "download.py", "run_all.py"):
            with self.subTest(script=script):
                home = tempfile.mkdtemp()
                r = subprocess.run(sandbox([sys.executable, "-B", os.path.join(HERE, script)], tempfile.gettempdir()), cwd=home,
                                   env={"PATH": "/usr/bin:/bin", "HOME": home}, capture_output=True, text=True, timeout=60)
                self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
                self.assertIn("SENATE_", r.stderr)
                self.assertNotIn("legislature-", r.stdout + r.stderr)
                self.assertEqual(os.listdir(home), [])
                unmarked = self.marked(None, "x")
                r = subprocess.run(sandbox([sys.executable, "-B", os.path.join(HERE, script)], tempfile.gettempdir()), cwd=home,
                                   env={"PATH": "/usr/bin:/bin", "HOME": home, "SENATE_AUDIO_ROOT": unmarked,
                                        "SENATE_DIARIZE_HOME": unmarked}, capture_output=True, text=True, timeout=60)
                self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
                self.assertIn(".pipeline-folder", r.stderr)
                self.assertEqual(sorted(os.listdir(unmarked)), ["x"])

    def test_run_all_main_names_the_setting_and_makes_nothing(self):
        # review round 2, L5: main() made <HOME>/legislature-pipeline/out, then named the placeholder
        home = tempfile.mkdtemp()
        r = subprocess.run(sandbox([sys.executable, "-c", "import sys, run_all; run_all.configure(); sys.exit(run_all.main())"], home),
                           cwd=HERE, env={"PATH": "/usr/bin:/bin", "HOME": home, "PYTHONDONTWRITEBYTECODE": "1"},
                           capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn("SENATE_DIARIZE_HOME is not set", r.stdout + r.stderr)
        self.assertNotIn("legislature-", r.stdout + r.stderr)
        self.assertEqual(os.listdir(home), [])

    def test_wrapper_copied_without_folders_sh_says_why(self):
        # review round 2, L6 (nightly.sh) and the same for helper_loop.sh: no set -u death
        for script, extra in (("nightly.sh", {}), ("helper_loop.sh", {"MAIN": "main-host", "YEARS": "2025"})):
            with self.subTest(script=script):
                d = tempfile.mkdtemp()
                open(os.path.join(d, script), "w").write(open(os.path.join(HERE, script)).read())
                r = subprocess.run(sandbox(["/bin/zsh", "-f", os.path.join(d, script)], d), capture_output=True, text=True, timeout=30,
                                   env={"PATH": "/usr/bin:/bin", "HOME": d, **extra})
                self.assertEqual(r.returncode, 2, r.stderr)
                self.assertIn("folders.sh", r.stderr)
                self.assertNotIn("parameter not set", r.stderr)

    def test_helper_loop_needs_main_folders(self):
        # review round 2, L10: the main machine's folders defaulted to the helper's own paths
        audio, pipe = self.marked("audio"), self.marked("pipeline")
        base = {"PATH": "/usr/bin:/bin", "HOME": pipe, "MAIN": "main-host", "YEARS": "2025",
                "SENATE_AUDIO_ROOT": audio, "SENATE_DIARIZE_HOME": pipe}
        for env, word in ((base, "MAIN_AUDIO_ROOT"), ({**base, "MAIN_AUDIO_ROOT": "/x"}, "MAIN_DIARIZE_HOME")):
            r = subprocess.run(sandbox(["/bin/zsh", "-f", os.path.join(HERE, "helper_loop.sh")], tempfile.gettempdir()), env=env,
                               capture_output=True, text=True, timeout=30)
            self.assertEqual(r.returncode, 2, r.stderr)
            self.assertIn(word + " is not set", r.stderr)
        self.assertEqual(sorted(os.listdir(audio)), [".pipeline-folder"])     # nothing made, nothing copied

    def test_dictionary_left_out_count_reaches_the_last_line(self):
        # review round 2 MED: nightly.sh logs only dictionary_pr.sh's last line, so the export's
        # "left out" count never reached nightly.log
        sys.path.insert(0, HERE)
        from testkit import Scratch
        with Scratch() as s:
            open(os.path.join(s.diar, "export_dictionary.py"), "w").write(
                "print('sessions 3; new rows 0; skipped {}; left out 2 session file(s) whose date is not known"
                " (date differs from the metadata: 2)')\n")
            r = subprocess.run(s.sandboxed(["/bin/zsh", "-f", os.path.join(HERE, "dictionary_pr.sh")]),
                               env=s.env(PIPELINE_PYTHON=sys.executable), capture_output=True, text=True, timeout=60)
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
            last = r.stdout.strip().splitlines()[-1]
            self.assertIn("left out 2 session file(s)", last)
            self.assertTrue(last.startswith("dictionary: "), last)

    def test_scripts_read_folders_through_the_helper(self):
        # No script names a fixed home folder of its own.
        for f in sorted(os.listdir(HERE)):
            if not f.endswith((".py", ".sh")) or f.startswith("test_") or f.startswith("folders."):
                continue
            src = open(os.path.join(HERE, f)).read()
            self.assertNotIn('expanduser("~/', src, f)
            self.assertNotIn("~/.config/", src, f)


if __name__ == "__main__":
    unittest.main()
