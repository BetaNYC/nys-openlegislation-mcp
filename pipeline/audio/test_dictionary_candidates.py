"""Tests for dictionary_candidates.py and export_dictionary.py.
Run: python3 pipeline/audio/test_dictionary_candidates.py (plain asserts; pytest also works)."""
import csv, json, os, sys, tempfile, unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import dictionary_candidates as d  # noqa: E402
import export_dictionary as x  # noqa: E402

STENO = """
                                                               3342

20                 THE SECRETARY:   Senate Bill 7794,
21    third reading calendar 1001, Senator Kavanagh
22    moves to discharge, from the Committee on Rules.
23                 ACTING PRESIDENT PERSAUD:   It is
24    so ordered.  (Applause.)

                                                               3343

 1                 SENATOR SEPÚLVEDA:   Thank you,
 2    Madam President.
"""


def T(s):
    return tuple(d.tokens(s))


def test_noise_is_dropped():
    for heard, record in [("health care", "healthcare"),   # spacing
                          ("two", "2"), ("one hundred twenty", "120"),   # numbers
                          ("vaccine", "vaccines"), ("moved", "moves"),   # endings
                          ("it's", "it is"), ("don't", "do not"),        # contractions
                          ("the", "a"), ("this", "that"),                # small words
                          ("bills", "the bill is"), ("1st", "first"), ("100", "a hundred"),
                          ("new york", "ny"), ("etc", "et cetera"), ("vote", "voting"),
                          ("sponsor", "senator"), ("ayes", "nays"), ("we", "weve"),
                          ("thank", "through"), ("win", "amend"), ("to", "through")]:       # not sound-alike
        assert d.classify(T(heard), T(record)) is None, (heard, record)


def test_real_mishearings_are_kept():
    names = frozenset({"persaud", "kavanagh"})
    assert d.classify(T("count of"), T("calendar"), names) == "word"
    assert d.classify(T("prasad"), T("persaud"), names) == "name"
    assert d.classify(T("kavanaugh"), T("kavanagh"), names) == "name"
    assert d.classify(T("983"), T("9833"), names) == "bill-number"
    for heard, record in [("counter", "calendar"), ("center", "senate"), ("docs", "doccs"),
                          ("homeroom", "home rule"), ("numic", "numc")]:
        assert d.classify(T(heard), T(record), names) == "word", (heard, record)


def test_one_number_written_two_ways_is_dropped():
    # #166: the pairs of the first Deepgram run
    for heard, record in [("one ninety four d", "194d"), ("thirty fifty one b", "3051b"), ("06 03", "june 3"),
                          ("7158 a", "Print 7158A"),
                          ("vi", "6"), ("80s", "eighties"), ("six and a half", "6 5"), ("and a half", "5"), ("two of", "2"),
                          ("two thousand twenty six", "2026"), ("one hundred twenty", "120"), ("the 100", "a hundred")]:
        assert d.classify(T(heard), T(record)) is None, (heard, record)


def test_another_number_or_print_letter_always_stays():
    # any difference in digits or letter, a letter on one side only included (review round 1)
    for heard, record in [("8636b", "8633b"), ("7594c", "7494c"), ("3051a", "3051b"), ("3051 a", "3051b"), ("1007a", "10007a"),
                          ("80806", "8803"), ("7239", "7156"), ("8311", "Print 8311A"), ("5053", "Print Number 5053B"), ("8311", "8311A"), ("8311", "8311 a"),
                          ("3051", "3051D"),
                          ("10 000 32", "10032A"), ("bill 3051", "bill 3051B"), ("1951B", "2051B"), ("51", "2051"), ("26", "2026"),
                          ("10 07", "10 007"), ("fifteen twenty", "35"), ("100 million", "100"), ("65", "six and a half"), ("January 23", "December 3"), ("01 15", "November 5"),
                          ("63", "June 3"), ("520", "May 20"), ("January 11", "November 1"), ("1,000,200", "1,200"), ("5,000,500", "5,500"),
                          ("10 000 001", "10001"), ("one hundred two five", "107"), ("two thousand two six", "2008"), ("100 and 20", "10020"),
                          ("12 through 15", "1215"), ("bill 3051", "calendar 3051"), ("1st a", "1a"), ("first a", "1a")]:
        h, r = T(heard), T(record)
        assert d.classify(h, r), (heard, record)
        assert not d.not_for_a_person(h, r, frozenset()), (heard, record)


def test_no_two_different_numbers_or_dates_are_ever_the_same():
    """Every calendar date and a spread of numbers, each in every way it may be said or written."""
    import datetime
    units = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split()
    tens = "- - twenty thirty forty fifty sixty seventy eighty ninety".split()

    def said(n):
        if n < 100:
            return units[n] if n < 20 else (tens[n // 10] + (" " + units[n % 10] if n % 10 else ""))
        big, word = (1000, "thousand") if n >= 1000 else (100, "hundred")
        return f"{said(n // big)} {word}" + (f" {said(n % big)}" if n % big else "")

    forms = []                                             # (what it is, how it is written)
    for k in range(366):
        day = datetime.date(2028, 1, 1) + datetime.timedelta(k)
        what, month = ("date", day.month, day.day), day.strftime("%B")
        forms += [(what, f"{month} {day.day}"), (what, f"{month} {day.day}th"), (what, f"{month} {said(day.day)}"), (what, day.strftime("%m %d"))]
    values = [*range(0, 130), 200, 205, 250, 315, 520, 999, 1000, 1001, 1010, 1015, 1100, 1200, 1215, 1520, 1951, 2008, 2015, 2020, 2026, 2051,
              3051, 5005, 5500, 8311, 8646, 9001, 9008, 9080, 9800, 10001, 10007, 10020, 10032, 10185, 10320, 10999, 11001, 100000, 100020, 1000200, 5000500]
    for v in values:
        forms += [(v, str(v)), (v, f"{v:,}"), (v, f"Print {v}")]
        if v < 100000:
            forms.append((v, said(v)))
        if 100 <= v < 10000 and v % 100 >= 10:
            forms.append((v, f"{said(v // 100)} {said(v % 100)}"))
        if v >= 100:
            forms += [((v, c), f"{v}{c}") for c in "abd"] + [((v, "b"), f"{v:,} b")]
        if v < 100:
            forms += [((v, "half"), f"{said(v)} and a half"), ((v, "half"), f"{v} and a half"), (("ordinal", v), f"{v}th")]
    # "11 5" is left out: it is how the tokenizer writes 11.5
    forms += [(("odd", w), w) for w in (
        "half", "a half", "in half", "one hundred two five", "two thousand two six", "100 and 20", "12 through 15", "first a", "1st a", "501c",
        "10 000 001", "10 000 185", "1 000 0200", "1-101", "9-105", "1.125", "bill and a half", "eighties", "one two", "twenty hundred", "two hundred hundred", "1 15", "007", "5 million", "26 2026")]
    sides = [(what, T(w)) for what, w in forms]
    wrong, right = [], 0
    for i, (wa, a) in enumerate(sides):
        for wb, b in sides[i + 1:]:
            if d.same_number(a, b):
                right += wa == wb
                if wa != wb:
                    wrong.append((a, b))
    assert not wrong, (len(wrong), wrong[:10])
    assert right > 500, right                              # and it still finds the same ones


def test_digits_in_groups_go_to_a_person():
    # what stood between the groups is gone by now: a comma, a dash or a point
    for heard, record in [("1-101", "Print 1101"), ("9-105", "Print 9105"), ("1.125", "Print 1125"), ("10,167", "Print 10167"),
                          ("10 000 185", "10185"), ("9 000 8c", "9008C")]:
        assert d.classify(T(heard), T(record)) == "bill-number", (heard, record)
        assert not x.noise({"heard": heard, "correct": record, "kind": "bill-number"}, set()), (heard, record)


def test_the_cut_off_half_is_the_bare_words_only():
    assert d.same_number(T("and a half"), T("5"))
    for heard, record in [("and a half", "bill 5"), ("and a half", "room 5"), ("room 5", "and a half"), ("bill and a half", "5")]:
        assert d.classify(T(heard), T(record)), (heard, record)
        assert not x.noise({"heard": heard, "correct": record, "kind": "number"}, set()), (heard, record)


def test_a_pair_split_at_another_place_is_not_spacing():
    for heard, record in [("1 15", "11 5"), ("five", "five million"), ("one", "one hundred")]:
        assert d.classify(T(heard), T(record)), (heard, record)


def test_only_a_real_citation_is_a_501c():
    for heard, record, noise in [("501c3", "501", True), ("501c3s", "501 s", True), ("501c3s", "the 501 s", True), ("501c", "501", False),
                                 ("501c3", "501 a", False), ("501c3", "501 s", False), ("501c", "501c3", False)]:
        assert d.not_for_a_person(T(heard), T(record), frozenset()) is noise, (heard, record)


def test_grammar_and_cut_off_pairs_do_not_reach_a_person():
    # #167, #250: rows a person dropped by hand on 2026-12-29
    for heard, record in [("directed to", "directing"), ("policies", "policy"), ("said", "say"), ("record", "be recorded"),
                          ("thatll", "that will"), ("when", "what"), ("through", "to"), ("action", "act shall take"),
                          ("many", "amend the"), ("number", "no"), ("...", "calendar"), ("calendar", "...")]:
        assert d.not_for_a_person(T(heard), T(record), frozenset()), (heard, record)
    # rows the same person kept (the clerk's phrases), votes, and words that only look alike
    for heard, record in [("bills pass", "the bill is passed"), ("announced", "announce the"), ("report to", "reports of"),
                          ("action is effective", "act shall take effect"), ("eyes", "ayes"), ("is substituted", "and substitute it"),
                          ("know", "no"), ("knows", "no"), ("eyes", "aye"), ("count", "county"), ("police", "policies"), ("voter", "voting")]:
        assert not d.not_for_a_person(T(heard), T(record), frozenset()), (heard, record)


def test_a_legislators_name_always_reaches_a_person():
    dd = _dict_dir()
    with open(os.path.join(dd, "terms.csv"), "a", newline="") as f:
        f.write("Kevin S. Parker,state-senator,,nys\nJames Sanders Jr.,state-senator,,nys\nLatrice Walker,state-assembly-member,,nys\n"
                "Shelley Mayer,state-senator,,nys\nRachel May,state-senator,,nys\n")
    names = x.legislator_tokens(dd)
    pairs = [("parking", "Parker"), ("sanding", "Sanders"), ("walking", "Walker"), ("parked", "Parker"), ("maying", "Mayer"),
             ("five", "May"), ("5", "May"), ("fifth", "May"), ("mays", "May")]
    for heard, record in pairs[:-1]:
        assert d.classify(T(heard), T(record), frozenset(names)) == "name", (heard, record)
    # an old candidate file: whatever kind it gave the pair
    files = [_file("2026-04-21", "aaa", [(h, r, k, 3) for h, r in pairs for k in ("name", "word")])]
    new, skipped = x.plan(x.aggregate(files), existing=set(), exported=set(), legislators=names, min_count=3)
    assert len(new) == len(pairs), skipped


def test_steno_parse_keeps_page_line_and_drops_labels():
    st = d.parse_steno(STENO)
    assert "secretary" not in st.toks[:1] and st.toks[0] == "senate"
    assert "applause" not in st.toks
    assert st.where[st.toks.index("kavanagh")] == (3342, 21)
    assert st.raw[st.toks.index("kavanagh")] == "Kavanagh"
    assert "sepulveda" in d.name_tokens(st)          # accent folded, from the speaker label
    assert "persaud" in d.name_tokens(st)
    assert "senate" not in d.name_tokens(st)


def test_align_needs_anchors():
    st = d.parse_steno(STENO)
    words = "senate bill 7794 third reading count of 1001 senator cavanaugh moves to discharge from".split()
    heard = [(float(i), w) for i, w in enumerate(words)]
    subs = d.align(heard, st)
    pairs = {(" ".join(s.heard), " ".join(s.record)) for s in subs}
    assert ("count of", "calendar") in pairs
    assert ("cavanaugh", "kavanagh") in pairs
    assert next(s for s in subs if s.record == ("kavanagh",)).written == "Kavanagh"
    s = next(s for s in subs if s.record == ("calendar",))
    assert s.where == (3342, 21) and s.t == 5.0


def _dict_dir():
    tmp = tempfile.mkdtemp()
    with open(os.path.join(tmp, "terms.csv"), "w", newline="") as f:
        f.write("term,kind,expansion,sources\nBrian Kavanagh,state-senator,,nys\n"
                "Department of Health,agency,,x\n")
    with open(os.path.join(tmp, "misheard-unchecked.csv"), "w", newline="") as f:
        f.write("heard,correct,note,added_by,added\nDO IT,DoITT,n,a,2026-12-18\n")
    open(os.path.join(tmp, "misheard.csv"), "w").write("heard,correct,note,added_by,added\n")
    return tmp


def _file(date, vid, rows):
    return {"video_id": vid, "date": date, "rows": [
        {"heard": h, "correct": c, "kind": k, "count": n, "times": [100.0], "page": 1, "line": 2}
        for h, c, k, n in rows]}


def test_export_rules():
    dd = _dict_dir()
    files = [_file("2026-04-21", "aaa", [("count of", "calendar", "word", 1),
                                         ("cavanaugh", "kavanagh", "name", 3),
                                         ("smyth", "smith", "name", 4),          # not a legislator
                                         ("do it", "doitt", "word", 5),          # already listed
                                         ("once", "one time", "word", 1)]),      # heard only once
             _file("2026-04-22", "bbb", [("count of", "calendar", "word", 2)])]
    new, skipped = x.plan(x.aggregate(files), existing=x.existing_keys(dd), exported={"gone\tx"},
                          legislators=x.legislator_tokens(dd), min_count=2)
    got = {(p["heard"], p["correct"]): p for p in new}
    assert set(got) == {("count of", "calendar"), ("cavanaugh", "kavanagh")}
    assert got[("count of", "calendar")]["count"] == 3
    assert skipped["name not a State legislator"] == 1
    assert skipped["already listed or exported"] == 1
    assert skipped["heard fewer than 2 times"] == 1
    n = x.note(got[("count of", "calendar")])
    assert "2 sessions (2026-04-21 to 2026-04-22)" in n and "watch?v=aaa&t=97s" in n and "page 1, line 2" in n


def test_exported_pairs_never_return():
    dd = _dict_dir()
    files = [_file("2026-04-21", "aaa", [("count of", "calendar", "word", 5)])]
    new, _ = x.plan(x.aggregate(files), existing=x.existing_keys(dd), exported={"count of\tcalendar"},
                    legislators=set(), min_count=2)
    assert new == []


def _senators():
    dd = _dict_dir()
    with open(os.path.join(dd, "terms.csv"), "a", newline="") as f:
        f.write("Thomas F. O'Mara,state-senator,,nys\nBrad Hoylman-Sigal,state-senator,,nys\n"
                "Patricia Canzoneri-Fitzpatrick,state-senator,,nys\nWitness Smith-Jones,witness,,x\n")
    return dd


def test_names_keep_their_hyphens_and_apostrophes():
    s = x.legislator_spellings(_senators())
    for plain, right in [("OMara", "O'Mara"), ("Hoylman Sigal", "Hoylman-Sigal"), ("Senator OMara and", "Senator O'Mara and"),
                         ("Borrello Canzoneri Fitzpatrick", "Borrello Canzoneri-Fitzpatrick"), ("Kavanagh", "Kavanagh"),
                         ("Canzoneri", "Canzoneri"), ("Smith Jones", "Smith Jones")]:
        assert x.spelled(plain, s) == right, (plain, x.spelled(plain, s))


def test_a_respelled_row_is_the_same_row():
    # the outside comment on #250: with an empty ledger the corrected rows came back
    dd = _senators()
    with open(os.path.join(dd, "misheard-unchecked.csv"), "a", newline="") as f:
        f.write("holman segal,Hoylman-Sigal,n,a,2026-12-19\nomeara,O'Mara,n,a,2026-12-19\n")
    files = [_file("2026-04-21", "aaa", [("holman segal", "Hoylman Sigal", "name", 5), ("omeara", "OMara", "name", 5),
                                         ("policies", "policy", "word", 9)])]
    new, skipped = x.plan(x.aggregate(files), existing=x.existing_keys(dd), exported=set(),
                          legislators=x.legislator_tokens(dd), min_count=3)
    assert new == [], new
    assert skipped["already listed or exported"] == 2 and skipped["number format or grammar"] == 1, skipped


def test_a_lost_ledger_is_noticed():
    for moved_to in ("misheard-unchecked.csv", "misheard.csv"):      # a checked row is moved by hand
        for who in (x.ADDED_BY, "a person who checked it"):
            dd = _dict_dir()
            assert not x.ledger_lost(dd, set())                      # a person's own rows only: a first run
            with open(os.path.join(dd, moved_to), "a", newline="") as f:
                csv.writer(f).writerow(["count of", "calendar", x.NOTE_START + " (word): heard 3 times", who, "2026-12-19"])
            assert x.ledger_lost(dd, set()), (moved_to, who)
            assert not x.ledger_lost(dd, {"count of\tcalendar"})


def test_a_dry_run_says_the_ledger_is_lost_and_a_bad_ledger_stops():
    import contextlib, io
    dd, home = _dict_dir(), tempfile.mkdtemp()
    os.mkdir(os.path.join(home, "out"))
    open(os.path.join(home, ".pipeline-folder"), "w").write("pipeline\n")
    with open(os.path.join(dd, "misheard.csv"), "a", newline="") as f:
        csv.writer(f).writerow(["count of", "calendar", "n", x.ADDED_BY, "2026-12-19"])

    def run(*more):
        keep = (x.H, x.STATE, sys.argv, os.environ.get("SENATE_DIARIZE_HOME"))
        x.H, x.STATE = home, os.path.join(home, "out", "dictionary-exported.json")
        sys.argv, os.environ["SENATE_DIARIZE_HOME"] = ["export_dictionary.py", "--dict", dd, *more], home
        said = io.StringIO()
        try:
            with contextlib.redirect_stdout(said):
                x.main()
        except SystemExit as e:
            return "stopped", str(e)
        finally:
            x.H, x.STATE, sys.argv = keep[:3]
            os.environ.pop("SENATE_DIARIZE_HOME") if keep[3] is None else os.environ.update(SENATE_DIARIZE_HOME=keep[3])
        return "ran", said.getvalue()
    how, text = run("--dry-run")
    assert how == "ran" and "missing or empty" in text, text
    how, text = run()
    assert how == "stopped" and "missing or empty" in text, text
    for bad in ('["no tab here"]', '{broken', '[1]', '["\\t"]', '["!!!\\tcalendar"]', '["count of\\t..."]', '{"a\\tb": 1}', '["a\\tb\\tc"]', '"a\\tb"', 'null'):
        open(os.path.join(home, "out", "dictionary-exported.json"), "w").write(bad)
        how, text = run()
        assert how == "stopped" and "cannot be read" in text, (bad, text)


def test_line_ending_matches_file():
    tmp = tempfile.mkdtemp()
    crlf, lf = os.path.join(tmp, "a.csv"), os.path.join(tmp, "b.csv")
    open(crlf, "wb").write(b"heard,correct\r\nx,y\r\n")
    open(lf, "wb").write(b"heard,correct\nx,y\n")
    assert x.line_ending(crlf) == "\r\n" and x.line_ending(lf) == "\n"
    assert x.line_ending(os.path.join(tmp, "none.csv")) == "\r\n"


def test_export_leaves_out_sessions_whose_date_is_not_known():
    # review round 2: an old .dict.json made from a guessed date (upload day) is never exported
    out = tempfile.mkdtemp()

    def put(vid, dict_date, meta):
        json.dump(_file(dict_date, vid, [("count of", "calendar", "word", 5)]), open(os.path.join(out, f"{vid}.dict.json"), "w"))
        if meta is not None:
            json.dump(meta, open(os.path.join(out, f"{vid}.meta.json"), "w"))
    put("ok1", "2026-04-21", {"id": "ok1", "event_date": "2026-04-21", "date_source": "title"})
    put("up1", "2026-04-22", {"id": "up1", "event_date": "2026-04-22", "date_source": "upload"})
    put("ns1", "2026-04-23", {"id": "ns1", "event_date": "2026-04-23"})                  # no source
    put("ud1", "2026-04-24", {"id": "ud1", "event_date": None, "upload_date_guess": "2026-04-24"})
    put("nm1", "2026-04-25", None)                                                        # no metadata
    put("df1", "2026-04-26", {"id": "df1", "event_date": "2026-04-27", "date_source": "title"})
    files, left_out = x.load_sessions(out)
    assert [f["video_id"] for f in files] == ["ok1"], files
    assert left_out["date not known"] == 3 and left_out["no metadata"] == 1, left_out
    assert left_out["date differs from the metadata"] == 1, left_out
    assert "left out" in x.summary(files, [], {}, left_out)


class Plain(unittest.TestCase):
    """Runs the plain test functions above under `python3 -m unittest discover` too."""


def _wire(cls, names):
    for name, fn in names:
        if name.startswith("test_") and callable(fn) and not isinstance(fn, type):
            setattr(cls, name, (lambda f: lambda self: f())(fn))


_wire(Plain, list(globals().items()))


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_"):
            fn(); print("ok", name)
