"""The list of senators (senators.py) and the names it puts on voices (name.py). Offline: made-up lists,
words and voiceprints, and file:// addresses for the releases."""
import importlib.util, json, os, subprocess, sys, tempfile, unittest
from pathlib import Path
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import senators


def row(session, id, short, full):
    return {"session": session, "id": id, "district": id, "short": short, "full": full}


def chamber(session, extra=()):
    return [row(session, k, f"SENATOR{chr(65 + k // 26)}{chr(65 + k % 26)}", f"Some Person{k}") for k in range(60)] + list(extra)


WAS = [row(2025, 101, "MURRAY", "Dean Murray"), row(2025, 102, "RYAN C", "Christopher Ryan"), row(2025, 103, "RYAN S", "Sean Ryan"),
       row(2025, 104, "GONZALEZ", "Kristen Gonzalez"), row(2025, 105, "PALUMBO", "Anthony H. Palumbo"),
       row(2025, 108, "MAY", "Rachel May"), row(2025, 106, "MYRIE", "Zellnor Myrie"), row(2025, 107, "ZELLNER", "Jeremy Zellner")]
IS = [row(2027, 101, "MURRAY D", "Dean Murray"), row(2027, 102, "RYAN", "Christopher Ryan"), row(2027, 104, "GONZALEZ", "Kristen Gonzalez"),
      row(2027, 201, "MURRAY C", "Christopher Murray"), row(2027, 202, "GONZALEZ-ROJAS", "Jessica Gonzalez-Rojas"),
      row(2027, 203, "HE", "Larry He"), row(2027, 204, "LEE", "Grace Lee"), row(2027, 205, "KAUL", "Lisa Kaul"),
      row(2027, 210, "RIVERA G", "Gustavo Rivera"), row(2027, 211, "RIVERA J", "Jonathan Rivera"), row(2027, 206, "RAND", "Joe Rand"), row(2027, 207, "LANDER", "Devin Lander"), row(2027, 108, "MAY", "Rachel May"),
      row(2027, 208, "SEPULVEDA", "Luis R. Sepúlveda"), row(2027, 209, "BORRELLO", "George Borrello")]


ALL = chamber(2025, WAS) + chamber(2027, IS)


class Home(unittest.TestCase):
    def setUp(self):
        t = tempfile.TemporaryDirectory()
        self.addCleanup(t.cleanup)
        self.dd = t.name
        for d in ("work", "out", "audio"):
            os.makedirs(os.path.join(self.dd, d))
        self.put(".pipeline-folder", "pipeline\n")
        self.put("audio/.pipeline-folder", "audio\n")

    def put(self, name, text):
        Path(self.dd, name).write_text(text)
        return Path(self.dd, name).resolve().as_uri()

    def env(self, **more):
        return dict(os.environ, SENATE_DIARIZE_HOME=self.dd, SENATE_AUDIO_ROOT=os.path.join(self.dd, "audio"), **more)


class TheList(Home):
    def release(self, rows, tag="corpus-2027-01-06-abcdef0", when="2027-01-06T09:00:00Z", **more):
        url = self.put(f"{tag}.json", rows if isinstance(rows, str) else json.dumps(rows))
        return {"tag_name": tag, "published_at": when, "assets": [{"name": "senators.json", "browser_download_url": url}], **more}

    def fetch(self, *releases):
        url = self.put("releases.json", json.dumps(releases))
        p = subprocess.run([sys.executable, "-B", os.path.join(HERE, "senators.py")], capture_output=True, text=True, timeout=60,
                           env=self.env(SENATORS_RELEASES=url))
        f = Path(self.dd, "work", "senators.json")
        return p.returncode, p.stdout.strip().splitlines()[-1], json.loads(f.read_text()) if f.exists() else None

    def setUp(self):
        super().setUp()
        self.now = senators.session_clock.current_session_year()

    def test_the_newest_release_that_has_a_list(self):
        new, old = chamber(self.now), chamber(self.now, [row(self.now, 900, "OLD", "Old One")])
        code, line, got = self.fetch({"tag_name": "corpus-2027-01-07-abcdef1", "published_at": "2027-01-07T09:00:00Z", "assets": []},
                                     self.release(old, "corpus-2027-01-05-abcdef2", "2027-01-05T09:00:00Z"), self.release(new),
                                     self.release(old, "corpus-2027-01-08-abcdef3", "2027-01-08T09:00:00Z", draft=True),
                                     self.release(old, "v9.9.9", "2027-01-09T09:00:00Z"))
        self.assertEqual((code, line, got), (0, f"senators: 60 for session {self.now}", new))

    def test_a_bad_list_never_replaces_the_one_in_place(self):
        good = chamber(self.now)
        self.assertEqual(self.fetch(self.release(good))[0], 0)
        bad = {"half a chamber": chamber(self.now)[:20], "empty": [], "cut off": "[{", "another shape": {"a": 1},
               "one twice": chamber(self.now) + chamber(self.now)[:1], "only last session": chamber(self.now - 2),
               "one lost": [row(self.now, 900, "NEW", "New One")] + chamber(self.now)[1:], "no name": chamber(self.now, [{"session": self.now, "id": 1, "short": "", "full": "x"}]), "a row that is not one": chamber(self.now, [7])}
        for what, rows in bad.items():
            with self.subTest(what):
                code, line, got = self.fetch(self.release(rows))
                self.assertEqual((code, got), (1, good))
                self.assertRegex(line, rf"^senators: FAILED: .*has 60 for session {self.now}$")
        for what, releases in (("no release", []), ("not a list of releases", [None])):
            with self.subTest(what):
                code, line, got = self.fetch(*releases)
                self.assertEqual((code, got), (1, good))

    def test_a_damaged_list_in_place_is_replaced(self):
        self.put("work/senators.json", "[{")
        self.assertEqual(self.fetch(self.release(chamber(self.now)))[0], 0)

    def test_a_failed_download_says_why(self):
        p = subprocess.run([sys.executable, "-B", os.path.join(HERE, "senators.py")], capture_output=True, text=True, timeout=60,
                           env=self.env(SENATORS_RELEASES="http://127.0.0.1:1/releases"))
        self.assertEqual(p.returncode, 1)
        self.assertRegex(p.stdout, r"^senators: FAILED: download failed: curl: \(7\)")

    def test_a_list_from_before_this_session_says_so(self):
        code, line, got = self.fetch(self.release(chamber(self.now - 2)))
        self.assertEqual((code, len(got)), (1, 60))
        self.assertIn(f"has 0 for session {self.now}", line)


@unittest.skipUnless(importlib.util.find_spec("numpy") and importlib.util.find_spec("scipy"), "needs numpy and scipy (the pipeline's own venv)")
class Names(Home):
    def setUp(self):
        super().setUp()
        self.put("work/senators.json", json.dumps(ALL))

    def name(self, turns, session=2027, lib=None, lib_session=None):
        """turns: (voice, text); a voice is its own direction in space. Returns voice -> name, and the result.
        Whatever the case, a last name two senators have is never written as a name."""
        import numpy as np
        eye = np.eye(8, dtype=np.float32)
        words, wins, V, t = [], [], [], 0.0
        for voice, text in turns:
            a = t
            for w in text.split():
                words.append({"s": round(t, 2), "e": round(t + 0.9, 2), "w": w, "p": 0.9})
                t += 1
            wins.append([a, t - 0.1, 0]); V.append(eye[voice])
        self.put("out/v.asr.json", json.dumps({"asr_seconds": 1, "words": words}))
        self.put("out/v.titanetsent.seg.json", json.dumps({"audio_min": 1, "total_seconds": 1, "sherpa_speakers": None, "windows": wins}))
        np.save(os.path.join(self.dd, "out", "v.titanetsent.emb.npy"), np.stack(V))
        args = []
        if lib:
            np.savez(os.path.join(self.dd, "out", "lib.npz"), **{k: np.array([eye[v], 9], dtype=object) for k, v in lib.items()},
                     **({"_session": np.array(lib_session)} if lib_session else {}))
            args = ["--use-lib", "out/lib.npz"]
        p = subprocess.run([sys.executable, "-B", os.path.join(HERE, "name.py"), *(["--session", str(session)] if session else []), "--emb", "titanetsent", "--quiet", *args, "--", "v"],
                           cwd=self.dd, capture_output=True, text=True, env=dict(self.env(), ABSORB="0"), timeout=120)
        self.assertEqual(p.returncode, 0, p.stderr)
        d = json.loads(Path(self.dd, "out", "v.named.thr0.6.json").read_text())
        self.assertNotIn('"?', json.dumps(d["turns"]))
        by = {}
        for turn in d["turns"]:
            voice = int(np.argmax(V[next(i for i, w in enumerate(wins) if w[0] <= turn["s"] <= w[1])]))
            by[voice] = turn["name"]
        return by, d["result"]

    def called(self, words, session=2027):
        """Who the next voice is, after the chair says this."""
        return self.name([(0, f"The chair now recognizes {words}"), (1, "I rise today to speak on this bill at some length please")], session)[0][1]

    def test_called_on_by_name(self):
        for words, session, who in (
                ("Senator Kaul.", 2027, "KAUL"), ("Senator Kaul.", 2025, None),                     # not a senator yet
                ("Senator Palumbo.", 2025, "PALUMBO"), ("Senator Palumbo.", 2027, None),            # not any more
                ("Senator Murray.", 2025, "MURRAY"), ("Senator Murray.", 2027, None),               # which one?
                ("Senator Dean Murray.", 2027, "MURRAY D"), ("Senator Christopher Murray.", 2027, "MURRAY C"), ("Senator Chris Murray.", 2027, "MURRAY C"),
                ("Senator Ryan.", 2025, None), ("Senator Sean Ryan.", 2025, "RYAN S"), ("Senator Chris Ryan.", 2025, "RYAN C"), ("Senator Ryan.", 2027, "RYAN"),
                ("Senator Gonzalez.", 2027, "GONZALEZ"), ("Senator Kristen Gonzalez.", 2027, "GONZALEZ"),
                ("Senator Gonzalez-Rojas.", 2027, "GONZALEZ-ROJAS"), ("Senator Gonzalez Rojas.", 2027, "GONZALEZ-ROJAS"),
                ("Senator Jessica Gonzalez Rojas.", 2027, "GONZALEZ-ROJAS"), ("Senator Jessica Gonzalez-Rojas.", 2027, "GONZALEZ-ROJAS"),
                ("Senator Zellnor Myrie.", 2025, "MYRIE"), ("Senator Zellner.", 2025, "ZELLNER"), ("Senator Jessica Gonzalez.", 2027, None),
                ("Senator Lee.", 2027, "LEE"), ("Senator He.", 2027, "HE"), ("Senator Larry He.", 2027, "HE"),
                ("Senator Rand.", 2027, "RAND"), ("Senator Lander.", 2027, "LANDER"), ("Senator May.", 2027, "MAY"), ("Sen. May.", 2027, "MAY"),
                ("Senator Sepúlveda.", 2027, "SEPULVEDA"), ("Senator Luis Sepulveda.", 2027, "SEPULVEDA"), ("Senator Borello.", 2027, "BORRELLO"),
                ("the Senator. And", 2027, None), ("the senator and", 2027, None), ("the senators and", 2027, None), ("the Senator, and", 2027, None),
                ("the Senator. Leader", 2027, None), ("the Senator, may", 2027, None), ("the senator may", 2027, None), ("the Senator. May", 2027, None),
                ("the senator, many", 2027, None), ("the Senator many", 2027, None),
                ("the Senator. He knows.", 2027, None), ("the Senator, he knows.", 2027, None)):
            with self.subTest(words, session=session):
                self.assertEqual(self.called(words, session), who)

    def test_a_last_name_two_have(self):
        say, it = "I rise today to speak on this bill at some length please", "The chair recognizes Senator"
        for what, turns, who in (
                ("the first name said once is enough", [(0, f"{it} Murray."), (1, say), (0, f"{it} Dean Murray."), (1, say), (0, f"{it} Murray."), (1, say)], "MURRAY D"),
                ("both first names: nobody", [(0, f"{it} Murray."), (1, say), (0, f"{it} Dean Murray."), (1, say), (0, f"{it} Chris Murray."), (1, say)], None),
                ("one slip does not win over them", [(0, f"{it} Murray."), (1, say), (0, f"{it} Murray."), (1, say), (0, f"{it} Kaul."), (1, say)], None)):
            with self.subTest(what):
                self.assertEqual(self.name(turns)[0][1], who)
        self.assertEqual(self.name([(0, f"{it} Murray."), (1, say)], lib={"MURRAY": 1})[0][1], "MURRAY D")     # by voice
        self.assertEqual(self.name([(0, f"{it} Murray."), (1, say)], lib={"GONZALEZ": 1})[0][1], None)          # a voice like someone else's
        two = [(0, f"{it} Murray."), (1, say), (0, f"{it} Rivera."), (1, say)]
        self.assertEqual(self.name(two, lib={"GONZALEZ": 1})[0][1], None)
        self.assertEqual(self.name(two, lib={"MURRAY": 1})[0][1], "MURRAY D")

    def test_says_who_they_are(self):
        for words, who in (("My name is Christopher Murray and I rise today.", "MURRAY C"), ("My name is Murray and I rise today.", None),
                           ("My name is Jessica Gonzalez Rojas and I rise.", "GONZALEZ-ROJAS"), ("My name is Kaul and I rise today.", "KAUL"), ("My name is Kristi Gonzalez and I rise.", "GONZALEZ"), ("My name is Josie Rand and I rise.", "GUEST Josie Rand"),
                           ("I'm Randy and I rise today.", "GUEST Randy"), ("My name is Deandre Murray and I rise today.", "GUEST Deandre Murray"),
                           ("My name is Deanna Murray and I rise today.", "GUEST Deanna Murray"), ("My name is Deana Murray and I rise today.", "GUEST Deana Murray"),
                           ("My name is Gabriel Murray and I rise today.", "GUEST Gabriel Murray")):
            with self.subTest(words):
                self.assertEqual(self.name([(0, words)])[0][0], who)

    def test_a_voice_is_named_as_this_session_names_them(self):
        lib = {"MURRAY": 1, "RYAN": 2, "PALUMBO": 3, "PASTOR DARDEN": 4, "SECRETARY": 5}
        say = [(v, f"plain words from voice number {v} here") for v in range(1, 7)]
        self.assertEqual(self.name(say, 2027, lib)[0], {1: "MURRAY D", 2: None, 3: None, 4: None, 5: "SECRETARY", 6: None})
        self.assertEqual(self.name(say, 2025, lib)[0], {1: "MURRAY", 2: None, 3: "PALUMBO", 4: None, 5: "SECRETARY", 6: None})
        self.assertEqual(self.name(say, 2027, {"RYAN": 2, "MURRAY C": 1}, 2027)[0][2], "RYAN")       # a library made from 2027
        self.assertEqual(self.name(say, 2027, {"RYAN": 2, "MURRAY C": 1}, 2027)[0][1], "MURRAY C")

    def test_no_list_for_the_session_names_no_senator_and_says_so(self):
        by, res = self.name([(0, "The chair now recognizes Senator Kaul."), (1, "I rise today to speak on this bill")], 2029)
        self.assertEqual((by[1], res["senators"]), (None, 0))

    def test_no_date_or_no_usable_list_still_finishes(self):
        say = [(0, "The chair now recognizes Senator Kaul."), (1, "I rise today to speak on this bill")]
        self.assertEqual(self.name(say, None)[1]["senators"], 0)
        for what in ("[{", "{}", "[7]", '[{"session": 2027}]', json.dumps(IS), json.dumps(ALL + ALL[-1:]), None):
            with self.subTest(what):
                f = Path(self.dd, "work", "senators.json")
                f.write_text(what) if what else f.unlink()
                by, res = self.name(say)
                self.assertEqual((by[1], res["senators"]), (None, 0))

    def test_a_library_is_of_one_session(self):
        self.name([(0, "plain words from this voice here")])
        p = subprocess.run([sys.executable, "-B", os.path.join(HERE, "name.py"), "--emb", "titanetsent", "--save-lib", "out/new.npz", "--", "v"],
                           cwd=self.dd, capture_output=True, text=True, env=self.env(), timeout=120)
        self.assertIn("--save-lib needs --session", p.stderr)
        self.assertFalse(Path(self.dd, "out", "new.npz").exists())


if __name__ == "__main__":
    unittest.main()
