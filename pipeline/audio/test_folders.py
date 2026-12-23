"""folders.py and folders.sh: one place for the two folders, env wins. The shell side (every scheduled
job) has no default since 2026-12-22: unset, missing or empty folders stop the job, saying why."""
import os, subprocess, sys, tempfile, unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import folders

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
        full, empty = os.path.join(t, "full"), os.path.join(t, "empty")
        os.makedirs(os.path.join(full, "x")); os.makedirs(empty)
        base = {"PATH": os.environ.get("PATH", "")}
        self.assertEqual(self.problem({**base, "SENATE_AUDIO_ROOT": full, "SENATE_DIARIZE_HOME": full}), (0, ""))
        for env, word in (({"SENATE_AUDIO_ROOT": full}, "SENATE_DIARIZE_HOME is not set"),
                          ({"SENATE_AUDIO_ROOT": os.path.join(t, "nope"), "SENATE_DIARIZE_HOME": full}, "missing"),
                          ({"SENATE_AUDIO_ROOT": empty, "SENATE_DIARIZE_HOME": full}, "empty")):
            code, out = self.problem({**base, **env})
            self.assertNotEqual(code, 0, env)
            self.assertIn(word, out)
        # a script names only what it needs; VAR:any lets a folder be empty (a new helper's audio)
        r = subprocess.run(["/bin/zsh", "-f", "-c", f'source "{HERE}/folders.sh"; folders_problem SENATE_AUDIO_ROOT:any'],
                           env={**base, "SENATE_AUDIO_ROOT": empty}, capture_output=True, text=True)
        self.assertEqual((r.returncode, r.stdout), (0, ""))

    def nightly(self, env):
        return subprocess.run(["/bin/zsh", "-f", os.path.join(HERE, "nightly.sh")], env=env,
                              capture_output=True, text=True, timeout=30)

    def test_nightly_with_old_job_settings_says_why(self):
        # review round 2: an old-style job (no folder settings) exited 2 with nothing in any log
        base = {"PATH": "/usr/bin:/bin", "HOME": tempfile.mkdtemp()}
        r = self.nightly(base)
        self.assertEqual(r.returncode, 2)
        self.assertIn("SENATE_DIARIZE_HOME is not set", r.stderr)   # launchd keeps stderr in its log
        diar = tempfile.mkdtemp()
        open(os.path.join(diar, "nightly.sh"), "w").close()
        r = self.nightly({**base, "SENATE_DIARIZE_HOME": diar})
        self.assertEqual(r.returncode, 2)
        self.assertIn("SENATE_AUDIO_ROOT is not set", r.stderr)
        self.assertIn("SENATE_AUDIO_ROOT is not set", open(os.path.join(diar, "nightly.log")).read())

    def test_python_entry_points_refuse_unset_folders(self):
        # review round 2: a batch started straight from Python (launchd plist, old helper job) made
        # <HOME>/legislature-pipeline, logged "all done" and exited 0 with no folder settings at all
        cases = [("run_all.py", []), ("asr.py", ["vid", "2026"]), ("embed_sentences.py", ["vid"]),
                 ("diarize.py", ["vid"]), ("name.py", ["--", "vid"]), ("caption_offset.py", ["clip"]),
                 ("verify_guests.py", []), ("export_dictionary.py", []), ("dictionary_candidates.py", [])]
        for script, args in cases:
            home = tempfile.mkdtemp()
            r = subprocess.run([sys.executable, os.path.join(HERE, script)] + args, cwd=home,
                               env={"PATH": "/usr/bin:/bin", "HOME": home}, capture_output=True, text=True, timeout=60)
            self.assertEqual(r.returncode, 2, (script, r.stdout, r.stderr[-500:]))
            self.assertIn("SENATE_DIARIZE_HOME is not set", r.stderr, script)
            self.assertEqual(os.listdir(home), [], script)          # created nothing
        home, diar = tempfile.mkdtemp(), tempfile.mkdtemp()
        r = subprocess.run([sys.executable, os.path.join(HERE, "run_all.py")], cwd=home,
                           env={"PATH": "/usr/bin:/bin", "HOME": home, "SENATE_DIARIZE_HOME": diar},
                           capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 2)
        self.assertIn("SENATE_AUDIO_ROOT is not set", r.stderr)
        self.assertEqual((os.listdir(home), os.listdir(diar)), ([], []))
        r = subprocess.run([sys.executable, os.path.join(HERE, "run_all.py")], cwd=home,
                           env={"PATH": "/usr/bin:/bin", "HOME": home, "SENATE_DIARIZE_HOME": os.path.join(home, "gone"),
                                "SENATE_AUDIO_ROOT": diar}, capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 2)
        self.assertIn("missing", r.stderr)
        self.assertEqual(os.listdir(home), [])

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
