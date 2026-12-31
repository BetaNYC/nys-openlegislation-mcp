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
    # #166: the pairs of the first Deepgram run, and Whisper's "10 000 185"
    for heard, record in [("one ninety four d", "194d"), ("thirty fifty one b", "3051b"), ("06 03", "june 3"),
                          ("10 000 185", "10185"), ("10 000 32 a", "Number 10032A"), ("10 167", "Print 10167"),
                          ("vi", "6"), ("80s", "eighties"), ("26", "2026"), ("six and a half", "6 5"), ("two of", "2")]:
        assert d.classify(T(heard), T(record)) is None, (heard, record)
    # another number, or another print letter, is a mishearing
    for heard, record in [("8636b", "8633b"), ("7594c", "7494c"), ("3051a", "3051b"), ("3051 a", "3051b"), ("1007a", "10007a"),
                          ("80806", "8803")]:
        assert d.classify(T(heard), T(record)) == "bill-number", (heard, record)


def test_grammar_and_cut_off_pairs_are_dropped():
    # #167, #250: rows a person dropped by hand on 2026-12-29
    for heard, record in [("directed to", "directing"), ("policies", "policy"), ("voter", "voting"), ("said", "say"),
                          ("record", "be recorded"), ("thatll", "that will"), ("when", "what"), ("through", "to"),
                          ("action", "act shall take"), ("many", "amend the"), ("number", "no"), ("7239", "7156")]:
        assert d.classify(T(heard), T(record)) is None, (heard, record)
    # rows the same person kept: the clerk's phrases, and names that look like small words
    for heard, record in [("bills pass", "the bill is passed"), ("announced", "announce the"), ("report to", "reports of"),
                          ("action is effective", "act shall take effect"), ("eyes", "ayes"), ("is substituted", "and substitute it"),
                          ("mae", "may"), ("count", "county"), ("police", "policies")]:
        assert d.classify(T(heard), T(record)) == "word", (heard, record)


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
                                         ("policies", "policy", "word", 9)])]      # an older version's noise
    new, skipped = x.plan(x.aggregate(files), existing=x.existing_keys(dd), exported=set(),
                          legislators=x.legislator_tokens(dd), min_count=3)
    assert new == [], new
    assert skipped["already listed or exported"] == 2 and skipped["number format, grammar or bad line-up"] == 1, skipped


def test_a_lost_ledger_is_noticed():
    dd = _dict_dir()
    assert not x.ledger_lost(dd, set())                  # a person's rows only: a first run
    with open(os.path.join(dd, "misheard-unchecked.csv"), "a", newline="") as f:
        csv.writer(f).writerow(["count of", "calendar", "n", x.ADDED_BY, "2026-12-19"])
    assert x.ledger_lost(dd, set())
    assert not x.ledger_lost(dd, {"count of\tcalendar"})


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
