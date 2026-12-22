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
