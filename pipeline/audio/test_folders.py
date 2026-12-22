"""folders.py and folders.sh: one place for the two folders, same defaults, env wins."""
import os, subprocess, sys, unittest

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

    def test_defaults_match_between_python_and_shell(self):
        env = {"HOME": "/tmp/h", "PATH": os.environ.get("PATH", "")}
        py = (folders.audio_root(env), folders.diarize_home(env))
        self.assertEqual(py, sh(env))
        self.assertTrue(all(p.startswith("/tmp/h/") for p in py))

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
