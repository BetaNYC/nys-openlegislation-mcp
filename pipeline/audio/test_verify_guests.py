"""Tests for verify_guests.py. Run: python3 pipeline/audio/test_verify_guests.py
(plain asserts, no test framework needed; pytest also works)."""
import os, sys, tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import verify_guests as v  # noqa: E402

FLOOR = """
                                                               7503

13                 THE SECRETARY:   Senator Sepulveda,
14    from the Committee on Judiciary, reports the
15    following nominations.
16                 As Interim Justices of the
17    Supreme Court:
18                 Debra Givens, of Erie County;
19                 Joseph Risi, of Queens County;
25                 R. Nadine Fontaine, of

                                                               7504

 1    New York County;
19                 Sarika Kapoor, of Nassau County;
20                 Carmen Victoria St. George, of
21    Kings County; and
22                 Jordan Katz, of Suffolk County.
"""

HEARING = """
 1      SPEAKERS:                               PAGE  QUESTIONS
 2      PANEL A:                                  17      28
 3      Gabriel O'Malley
        Executive Deputy Superintendent
 4                     JOINT PUBLIC HEARING:

                                                             17
 1                 SENATOR MYRIE:  Good morning.
 2                 GABRIEL O'MALLEY:  Thank you, Chair.
 3                 DA ALVIN BRAGG:  Good morning.
 4                 OFF-CAMERA SPEAKER:  (Inaudible.)
 5                 DOL COMMISSIONER REARDON:  Thank you.
 6                 ASSSEMBLYMAN SLATER:  Thank you.
"""


def tmp(text):
    f = tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False)
    f.write(text); f.close()
    return f.name


def test_soundex():
    assert v.soundex("Recy") == v.soundex("Risi") == "R200"
    assert v.soundex("Kapoor") == "K160"


def test_misheard_names_match():
    assert v.score("Surika Kapoor", "Sarika Kapoor") > 0
    assert v.score("Joseph Recy", "Joseph Risi") > 0
    assert v.score("Nadine Fontaine", "R. Nadine Fontaine") > 0
    assert v.score("Daniel Convisser", "Daniel Conviser") > 0


def test_different_people_do_not_match():
    assert v.score("John Smith", "Sarika Kapoor") == 0
    assert v.score("Joseph Kapoor", "Sarika Kapoor") == 0     # same last name, other first name
    assert v.score("Jordan Katz", "Alona Katz") == 0


def test_nominees_from_floor_transcript():
    rows = v.nominees(tmp(FLOOR), "2026-06-04")
    names = [r["name"] for r in rows]
    assert names == ["Debra Givens", "Joseph Risi", "R. Nadine Fontaine", "Sarika Kapoor", "Carmen Victoria St. George", "Jordan Katz"], names
    kapoor = rows[3]
    assert (kapoor["page"], kapoor["line"]) == (7504, 19)
    assert "Interim Justices of the Supreme Court" in rows[0]["detail"]


def test_witnesses_from_hearing_transcript():
    rows = v.witnesses(tmp(HEARING), "2026-03-04")
    assert [r["name"] for r in rows] == ["Gabriel O'Malley", "Alvin Bragg", "Reardon"], rows
    assert (rows[0]["page"], rows[0]["line"]) == (17, 2)
    assert rows[2]["partial"] and not rows[0].get("partial")


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_"):
            fn(); print("ok", name)
