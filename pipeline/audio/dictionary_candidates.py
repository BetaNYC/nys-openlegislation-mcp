"""Step 6: civic dictionary candidates. Where Whisper's words differ from the Senate's official
transcript (the stenographic record), list "heard X, record says Y" pairs a person can check.

Floor sessions only (they have an official transcript). Usage:
  dictionary_candidates.py --steno work/steno/steno_2026-04-21.txt -- <video_id>
    -> out/<id>.dict.json

How it works:
  1. Whisper's words (out/<id>.asr.json, with times) and the transcript's words (with page and
     line) become two lists of lowercase tokens. Fillers ("uh", "um"), speaker labels
     ("SENATOR KRUEGER:"), page and line numbers and stage notes ("(Applause.)") are left out.
  2. The two lists are lined up (difflib). A difference counts only when at least two matching
     words stand on both sides of it, so badly lined-up stretches never pair unrelated words.
  3. Noise is dropped: spacing ("health care" / "healthcare"), number formatting ("two" / "2"),
     plurals, verb endings ("moved" / "moves"), contractions ("it's" / "it is") and swaps of
     small words ("the" / "a"). The first dictionary-feed test (nys-openlegislation-mcp#161)
     found these were noise. So are "bill's" / "bill is", "ny" / "new york", ordinals ("1st" /
     "first"), votes and titles ("the sponsor" / "the senator"), and pairs that do not sound
     alike ("thank" / "through"): those are the transcript's formal wording, not a mishearing.
     export_dictionary.py leaves out more (not_for_a_person): it knows the legislators' names.
  4. What is left is grouped by pair and counted. Each pair keeps its times (for listening) and
     the transcript's page and line of its first example.

The transcript decides spelling. YouTube captions are not used: the #161 test found they are
often the ones that are wrong.

Nothing here writes to the civic dictionary. export_dictionary.py adds new, repeated pairs to
hearings-transcripts' lexicon/civic-dictionary/misheard-unchecked.csv, and only a person moves
a row into misheard.csv, after listening to the recording.
"""
from __future__ import annotations

import argparse
import collections
import dataclasses
import difflib
import functools
import json
import os
import re
import unicodedata

import sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import folders
H = folders.diarize_home()

# --------------------------------------------------------------------------- tokens
FILLERS = frozenset({"uh", "um", "umm", "uhm", "er", "erm", "ah", "eh", "hmm", "mm",
                     "mhm", "mmhmm", "uhhuh", "huh"})
_TOKEN = re.compile(r"[a-z0-9]+")


def raw_tokens(text: str) -> list[str]:
    """The same tokens as tokens(), but with the transcript's capitals kept ("Gianaris")."""
    text = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode()
    return [t for t in re.findall(r"[A-Za-z0-9]+", re.sub(r"['’]", "", text))
            if t.lower() not in FILLERS]


def tokens(text: str) -> list[str]:
    """Lowercase word tokens; apostrophes join ("senator's" -> "senators"); accents fold
    ("Sepúlveda" -> "sepulveda")."""
    text = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode()
    return [t for t in _TOKEN.findall(re.sub(r"['’]", "", text.lower())) if t not in FILLERS]


# --------------------------------------------------------------------------- the official transcript
_PAGE = re.compile(r"^\s{20,}(\d{1,5})\s*$")                  # a page number, alone and far right
_LINE = re.compile(r"^\s*(\d{1,2})\s{2,}(.*)$")               # " 7    text"
_SPEAKER = re.compile(r"^\s*((?:[A-ZÀ-Þ][A-ZÀ-Þ.'\-]+ )*[A-ZÀ-Þ][A-ZÀ-Þ.'\-]+):\s+")  # "SENATOR SEPÚLVEDA:"
_STAGE = re.compile(r"\([^)]*\)?")                            # "(Applause.)", "(Pause.)"


@dataclasses.dataclass
class Steno:
    toks: list[str]                 # tokens, in order
    raw: list[str]                  # the same tokens as written (capitals kept)
    where: list[tuple[int, int]]    # (page, line) of each token
    speakers: list[str | None]      # speaker label in force at each token
    prose: str                      # the spoken words as written (case kept), for name hints


def parse_steno(text: str) -> Steno:
    toks, raw, where, speakers, prose = [], [], [], [], []
    page, cur = 0, None
    for src in text.splitlines():
        m = _PAGE.match(src)
        if m:
            page = int(m.group(1))
            continue
        m = _LINE.match(src)
        if not m:
            continue
        line, body = int(m.group(1)), m.group(2)
        s = _SPEAKER.match(body)
        if s:
            cur = s.group(1)
            body = body[s.end():]
        body = _STAGE.sub(" ", body)
        prose.append(body)
        for t in raw_tokens(body):
            raw.append(t)
            toks.append(t.lower())
            where.append((page, line))
            speakers.append(cur)
    return Steno(toks, raw, where, speakers, " ".join(prose))


# --------------------------------------------------------------------------- alignment
@dataclasses.dataclass
class Sub:
    heard: tuple[str, ...]
    record: tuple[str, ...]
    written: str                     # the record's words as the transcript writes them
    t: float                         # seconds into the video
    where: tuple[int, int]           # (page, line) in the transcript
    heard_context: str
    record_context: str


def align(heard: list[tuple[float, str]], steno: Steno, *, max_len: int = 4,
          anchor: int = 2) -> list[Sub]:
    """Replacements of 1..max_len words on each side with `anchor` equal words before and after."""
    a = [w for _, w in heard]
    b = steno.toks
    ops = difflib.SequenceMatcher(None, a, b, autojunk=False).get_opcodes()
    subs = []
    for k in range(1, len(ops) - 1):
        tag, i1, i2, j1, j2 = ops[k]
        if tag != "replace" or not (1 <= i2 - i1 <= max_len and 1 <= j2 - j1 <= max_len):
            continue
        p, n = ops[k - 1], ops[k + 1]
        if p[0] != "equal" or n[0] != "equal" or p[2] - p[1] < anchor or n[2] - n[1] < anchor:
            continue
        subs.append(Sub(tuple(a[i1:i2]), tuple(b[j1:j2]), " ".join(steno.raw[j1:j2]),
                        heard[i1][0], steno.where[j1],
                        " ".join(a[max(i1 - 4, 0):i2 + 4]), " ".join(b[max(j1 - 4, 0):j2 + 4])))
    return subs


# --------------------------------------------------------------------------- noise
_UNITS = {"zero": 0, "oh": 0, "one": 1, "two": 2, "three": 3, "four": 4, "five": 5,
          "six": 6, "seven": 7, "eight": 8, "nine": 9, "ten": 10, "eleven": 11,
          "twelve": 12, "thirteen": 13, "fourteen": 14, "fifteen": 15, "sixteen": 16,
          "seventeen": 17, "eighteen": 18, "nineteen": 19}
_TENS = {"twenty": 20, "thirty": 30, "forty": 40, "fifty": 50, "sixty": 60,
         "seventy": 70, "eighty": 80, "ninety": 90}
_SCALES = {"hundred": 100, "thousand": 1000, "million": 1_000_000}
_ORDINAL = re.compile(r"^(\d+)(st|nd|rd|th)$")
_PRINT = re.compile(r"^[a-z]?\d{1,5}[a-z]?$")
_NUMBER_JOINERS = {"and", "a", "point", "percent", "dollars", "dollar", "number", "no"}
# Words that may stand beside a number on one side only: "Print 10167" / "10 167", "two of" / "2".
_NUMBER_NOUNS = {"print", "bill", "calendar", "room"}
_NUMBER_LABELS = _NUMBER_NOUNS | {"number", "the", "of", "is", "this", "by", "in"}
_ROMAN = {"ii": "2", "iii": "3", "iv": "4", "v": "5", "vi": "6", "vii": "7", "viii": "8", "ix": "9"}
_MONTHS = {m: i for i, m in enumerate("january february march april may june july august september "
                                           "october november december".split(), 1)}
_DECADES = {"twenties": "20", "thirties": "30", "forties": "40", "fifties": "50", "sixties": "60",
            "seventies": "70", "eighties": "80", "nineties": "90"}
_ORDINAL_WORDS = {"first": "1", "second": "2", "third": "3", "fourth": "4", "fifth": "5",
                  "sixth": "6", "seventh": "7", "eighth": "8", "ninth": "9", "tenth": "10"}

# Contractions as the tokenizer writes them (apostrophe dropped).
CONTRACTIONS = {
    "its": "it is", "thats": "that is", "theres": "there is", "heres": "here is",
    "whats": "what is", "lets": "let us", "im": "i am", "youre": "you are", "were": "we are",
    "theyre": "they are", "ive": "i have", "weve": "we have", "youve": "you have",
    "theyve": "they have", "ill": "i will", "well": "we will", "youll": "you will",
    "theyll": "they will", "itll": "it will", "id": "i would", "wed": "we would",
    "dont": "do not", "doesnt": "does not", "didnt": "did not", "isnt": "is not",
    "arent": "are not", "wasnt": "was not", "werent": "were not", "cant": "can not",
    "cannot": "can not", "wont": "will not", "wouldnt": "would not", "shouldnt": "should not",
    "couldnt": "could not", "hasnt": "has not", "havent": "have not", "hes": "he is",
    "shes": "she is", "gonna": "going to", "wanna": "want to",
}
# Small words whose swaps are style, not mishearing.
SMALL = frozenset({
    "a", "an", "the", "and", "or", "but", "of", "to", "in", "on", "at", "for", "by", "with",
    "from", "as", "that", "this", "these", "those", "which", "who", "is", "are", "was", "were",
    "be", "been", "am", "it", "we", "i", "you", "he", "she", "they", "so", "if", "do", "does",
    "did", "has", "have", "had", "will", "would", "shall", "should", "can", "could", "may",
    "might", "must", "not", "all", "also", "just", "very", "now", "then", "there", "here",
    "what", "our", "my", "your", "their", "its", "his", "her", "us", "them", "me", "oh", "okay",
    "yes", "yeah", "no", "mr", "madam", "s",
    # votes and titles: how the record writes them is style ("the sponsor" / "the senator")
    "aye", "ayes", "nay", "nays", "senator", "senate", "sponsor", "president", "chair",
}) | frozenset(CONTRACTIONS)
_SUFFIXES = ("ing", "ed", "es", "s", "d")


def _is_numberish(tok: str) -> bool:
    return (tok.isdigit() or bool(_ORDINAL.match(tok)) or tok in _UNITS or tok in _TENS
            or tok in _SCALES)


def numeric_side(toks: tuple[str, ...]) -> bool:
    core = [t for t in toks if t not in _NUMBER_JOINERS]
    return bool(core) and all(_is_numberish(t) or _PRINT.match(t) for t in core)


def _under_100(words: tuple[str, ...]) -> int | None:
    """"seven", "nineteen", "forty", "forty six"."""
    if len(words) == 1 and words[0] != "oh":
        return _TENS.get(words[0], _UNITS.get(words[0]))
    if len(words) == 2 and words[0] in _TENS and 0 < _UNITS.get(words[1], 0) < 10 and words[1] != "oh":
        return _TENS[words[0]] + _UNITS[words[1]]
    return None


def _spoken(words: tuple[str, ...]) -> int | None:
    """A whole number said in full ("one hundred and twenty", "two thousand twenty six"), or as a bill
    number is read, in two parts ("one ninety four", "eighty six forty six")."""
    total, rest = 0, words
    if "thousand" in rest:
        k = rest.index("thousand")
        head = _under_100(rest[:k])
        if not head:
            return None
        total, rest = head * 1000, rest[k + 1:]
    if len(rest) > 1 and rest[1] == "hundred" or rest[:1] == ("hundred",) and not total:
        head = 1 if rest[0] in ("a", "hundred") else _UNITS.get(rest[0], 0)
        if not 0 < head < 10:
            return None
        total, rest = total + head * 100, rest[1 if rest[0] == "hundred" else 2:]
        rest = rest[1:] if len(rest) > 1 and rest[0] == "and" else rest
    if total:
        tail = _under_100(rest) if rest else 0
        return None if tail is None or (rest and not tail) else total + tail
    if (whole := _under_100(rest)) is not None:
        return whole
    for k in (1, 2):
        a, b = _under_100(rest[:k]), _under_100(rest[k:])
        if a and b and b >= 10:
            return a * 100 + b
    return None


def _day(month: int, words: tuple[str, ...]) -> set[tuple]:
    day = int(m[1]) if len(words) == 1 and (m := re.fullmatch(r"(\d{1,2})(?:st|nd|rd|th)?", words[0])) else _under_100(words)
    return {("date", month, day)} if day and 1 <= month <= 12 and day <= (29 if month == 2 else 30 if month in (4, 6, 9, 11) else 31) else set()


@functools.lru_cache(maxsize=4096)
def _readings(toks: tuple[str, ...]) -> set[tuple]:
    """What one side can stand for, in the few forms the real sessions hold; empty for anything else.
    Kinds that cannot be mixed up (a date, a decade, an ordinal, a count) carry their own mark."""
    while toks and toks[0] in _NUMBER_LABELS:
        toks = toks[1:]
    while toks and toks[-1] in _NUMBER_LABELS:
        toks = toks[:-1]
    text = " ".join(toks)
    if text == "and a half":
        return {("cut-off half",)}                         # "five | and a half": 5.5, cut by the line-up
    if text.endswith(" and a half"):
        n = _readings(toks[:-3])
        return {("half", x[1]) for x in n if x[0] == "number" and not x[2] and len(x[1]) < 3}
    if toks and toks[0] in _MONTHS:
        return _day(_MONTHS[toks[0]], toks[1:])
    if text in _ROMAN:
        return {("number", _ROMAN[text], "")}
    if text in _DECADES or re.fullmatch(r"[2-9]0s", text):
        return {("decade", _DECADES.get(text) or text[:2])}
    if text in _ORDINAL_WORDS or _ORDINAL.match(text):
        return {("ordinal", _ORDINAL_WORDS.get(text) or _ORDINAL.sub(r"\1", text))}
    letter = ""
    if len(toks) > 1 and re.fullmatch(r"[a-z]", toks[-1]):
        toks, letter = toks[:-1], toks[-1]                 # "7158 a", "one ninety four d"
    elif toks and (m := re.fullmatch(r"(\d+)([a-z])", toks[-1])):
        toks, letter = toks[:-1] + (m[1],), m[2]
    text = " ".join(toks)
    if re.fullmatch(r"\d+", text):
        out = {("number", text, letter)}
        if re.fullmatch(r"[1-9]\d{3,4}", text):
            out.add(("bill read in parts", text, letter))
        return out | ({("cut-off half",)} if text == "5" and not letter else set())
    if m := re.fullmatch(r"(9|10) 000 ([1-9]\d{0,2})", text):
        return {("bill read in parts", str(int(m[1]) * 1000 + int(m[2])), letter)}      # Whisper's "10 000 185"
    if re.fullmatch(r"[1-9]\d{0,2}(?: \d{3})+", text):
        return {("number", text.replace(" ", ""), letter)}                             # "10,167"
    if not letter and (m := re.fullmatch(r"(\d\d) (\d\d)", text)):
        return _day(int(m[1]), (m[2],))                    # "06 03"
    if not letter and (m := re.fullmatch(r"(\d{1,2}) 5", text)):
        return {("half", m[1])}                            # 6.5
    n = _spoken(toks)
    return {("number", str(n), letter)} if n is not None and (not letter or n >= 100) else set()


def same_number(heard: tuple[str, ...], record: tuple[str, ...]) -> bool:
    """One number written two ways: "one ninety four d" / "194d", "10 000 185" / "10185", "06 03" /
    "June 3". It only saves a person some reading, and a wrong yes loses a real correction: a form not
    listed in _readings() is not the same."""
    h, r = ({t for t in side if t in _NUMBER_NOUNS} for side in (heard, record))
    return not (h and r and h != r) and bool(_readings(heard) & _readings(record))


def _same_word(h: str, r: str) -> bool:
    """True when two tokens differ only by an ending: "moved" / "moves", "vaccine" / "vaccines"."""
    if h == r:
        return True
    if any(c.isdigit() for c in h + r):
        return False                                       # "3051" / "3051d" is another print, not an ending
    for x, y in ((h, r), (r, h)):
        if any(x + s == y for s in _SUFFIXES):
            return True
    stems = lambda t: ({t[: -len(s)] for s in _SUFFIXES if t.endswith(s) and len(t) - len(s) >= 3}
                       | {t, t[:-1] if t.endswith("e") else t})
    return bool(stems(h) & stems(r))


def _expand(toks: tuple[str, ...]) -> str:
    """Contractions spelled out; "bills" may be "bill's" = "bill is" or "bill has"."""
    return " ".join(CONTRACTIONS.get(t, t) for t in toks)


def _sound_key(text: str) -> str:
    """A rough sound spelling: c/k/q -> k, ph -> f, z -> s; vowels, h, w and y after the first
    letter dropped; doubled letters once. "counter" -> "kntr", "calendar" -> "klndr"."""
    t = re.sub(r"[^a-z]", "", text)
    for a, b in (("ph", "f"), ("ck", "k"), ("c", "k"), ("q", "k"), ("z", "s"), ("x", "ks")):
        t = t.replace(a, b)
    if not t:
        return t
    return re.sub(r"(.)\1+", r"\1", t[0] + re.sub(r"[aeiouhwy]", "", t[1:]))


def sounds_alike(heard: tuple[str, ...], record: tuple[str, ...]) -> bool:
    """A mishearing sounds like the right words. Pairs that do not ("thank" / "through",
    "win" / "amend") are usually the transcript writing formal wording the speaker did not say."""
    h, r = "".join(heard), "".join(record)
    return (difflib.SequenceMatcher(None, _sound_key(h), _sound_key(r)).ratio() >= 0.4
            or difflib.SequenceMatcher(None, h, r).ratio() >= 0.5)


def _abbreviation(a: tuple[str, ...], b: tuple[str, ...]) -> bool:
    """"ny" / "new york", "etc" / "et cetera": one side is the other's initials or short form."""
    if len(a) == 1 and len(b) > 1 and a[0].isalpha() and not _is_numberish(a[0]):
        return a[0] == "".join(t[0] for t in b) or "".join(b).startswith(a[0])
    return False


def _possessive(heard: tuple[str, ...], record: tuple[str, ...]) -> bool:
    """"bills" / "bill is": the tokenizer joined "bill's"."""
    core = [t for t in record if t not in ("the", "a")]
    return (len(heard) == 1 and len(core) == 2 and core[1] in ("is", "has")
            and heard[0] == core[0] + "s")


def classify(heard: tuple[str, ...], record: tuple[str, ...],
             names: frozenset[str] = frozenset()) -> str | None:
    """'bill-number', 'number', 'name' or 'word'; None means noise."""
    if not heard or not record:
        return None                                        # punctuation only
    numbers = [any(any(c.isdigit() for c in t) or _is_numberish(t) for t in side) for side in (heard, record)]
    split = any(numbers) and len(heard) > 1 and len(record) > 1      # "1 15" / "11 5" are other numbers
    if not split and "".join(heard) == "".join(record):
        return None                                        # spacing
    if not split and _expand(heard).replace(" ", "") == _expand(record).replace(" ", ""):
        return None                                        # contraction
    if _possessive(heard, record) or _possessive(record, heard):
        return None                                        # "bill's" / "bill is"
    if _abbreviation(heard, record) or _abbreviation(record, heard):
        return None                                        # "ny" / "new york"
    if all(t in SMALL for t in heard):
        return None                                        # small words heard: "the" / "a", "to" / "through"
    if len(heard) == len(record) and all(_same_word(h, r) for h, r in zip(heard, record)):
        return None                                        # plural or verb ending
    hn = numeric_side(heard) or numeric_side(tuple(_ORDINAL_WORDS.get(t, t) for t in heard))
    rn = numeric_side(record) or numeric_side(tuple(_ORDINAL_WORDS.get(t, t) for t in record))
    if hn or rn:
        if same_number(heard, record):
            return None                                    # number formatting
        if any(_PRINT.match(t) and len(re.sub(r"\D", "", t)) >= 3 for t in record):
            return "bill-number"
        if rn:
            return "number"
    if any(t in names for t in record):
        return "name"
    if all(numbers):
        return "number"                                    # two numbers need not sound alike to differ
    if not sounds_alike(heard, record):
        return None                                        # not a mishearing: the record's wording
    return "word"


# Words that carry the grammar only: a pair that differs in these, or in an ending, is style.
LIGHT = frozenset({"a", "an", "the", "of", "to", "in", "on", "be", "been", "is", "are", "was", "were", "has", "have",
                   "had", "will", "would", "shall"})
VOTES = frozenset({"aye", "ayes", "nay", "nays", "no", "yes", "vote", "votes"})
# A right side made of these alone ("when" / "what") says nothing a dictionary can hold.
FUNCTION_WORDS = (SMALL - VOTES - {"senator", "senate", "sponsor", "president", "chair", "may"}) | {
    "into", "over", "through", "until", "till", "without", "when", "where", "never", "ever", "other", "than"}
# "This act shall take | effect", "to amend the | tax law": a formula cut in the middle by the line-up.
CUT_OFF = frozenset({"a", "an", "the", "and", "shall", "take"})
FORMULA = (SMALL - VOTES) | {"act", "amend", "read", "section", "last", "take"}
# The clerk's fixed phrases: "bills pass" for "the bill is passed" is misheard, not another tense.
FLOOR_PHRASE = re.compile(r"\b(?:bill is passed|announce the|reports of|laws of|discharge from|was read and)\b")
# Two spellings of one word.
STYLE = {"itd": "it would", "thatll": "that will", "therell": "there will", "whove": "who have", "gotta": "got to",
         "versus": "v", "miss": "ms", "until": "till", "etc": "et cetera", "yep": "yup", "geez": "jeez"}
_IRREGULAR = {w: g.split()[0] for g in (
    "say said", "send sent", "spend spent", "show showed shown", "give gave given giving", "get got gotten getting",
    "take took taken taking", "go went gone", "bring brought", "buy bought", "woman women", "man men", "make made making",
    "know knew known", "see saw seen", "write wrote written writing", "speak spoke spoken", "come came coming",
    "think thought", "tell told", "find found", "leave left", "hear heard", "hold held", "lose lost", "meet met", "pay paid",
    "run ran", "sit sat", "stand stood", "begin began begun", "do did done", "child children") for w in g.split()}


def _one_word(h: str, r: str) -> bool:
    """_same_word(), "policies" / "policy" and "said" / "say"."""
    return (_same_word(h, r) or (h in _IRREGULAR and _IRREGULAR[h] == _IRREGULAR.get(r))
            or any(x.endswith("ies") and y == x[:-3] + "y" for x, y in ((h, r), (r, h))))


def not_for_a_person(heard: tuple[str, ...], record: tuple[str, ...], names: frozenset[str] | set[str]) -> bool:
    """Whether a pair that classify() kept is still no use to a person: grammar, a small word, or a
    formula cut in half (#167, #250). `names`: every name to protect. Never true for a name, a vote
    word, or two different numbers; when unsure, the row stays."""
    if not heard or not record:
        return True
    if any(t in names for t in record):
        return False
    if same_number(heard, record):
        return True
    citation = re.fullmatch(r"501c\d{1,2}(s?)", " ".join(heard))
    if citation and [t for t in record if t != "the"] == ["501", *citation[1]]:
        return True                                        # "501(c)(3)s" / "501 s": the stage-note rule cut "(c)(3)"
    if (heard, record) == (("number",), ("no",)):
        return True                                        # "Number" / "No."
    if VOTES & set(record) or any(any(c.isdigit() for c in t) or _is_numberish(t) for t in heard + record):
        return False
    if all(t in FUNCTION_WORDS for t in record):
        return True
    if FLOOR_PHRASE.search(" ".join(record)):
        return False
    if record[-1] in CUT_OFF and all(t in FORMULA for t in record):
        return True
    h, r = ([w for t in side for w in STYLE.get(t, CONTRACTIONS.get(t, t)).split() if w not in LIGHT] for side in (heard, record))
    return bool(h) and bool(r) and ("".join(h) == "".join(r) or (len(h) == len(r) and all(map(_one_word, h, r))))


# --------------------------------------------------------------------------- names
_CAP = re.compile(r"[A-Z][a-z][A-Za-z'’\-]*")
NOT_NAMES = frozenset({
    "senate", "senator", "senators", "president", "assembly", "state", "york", "new", "city",
    "bill", "act", "calendar", "reading", "chapter", "law", "laws", "resolution", "committee",
    "chair", "leader", "majority", "minority", "secretary", "acting", "madam", "mister",
    "god", "you", "the", "and", "your", "our", "thank", "january", "february", "march",
    "april", "may", "june", "july", "august", "september", "october", "november", "december",
    "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
})


def name_tokens(steno: Steno) -> frozenset[str]:
    """Tokens that are probably names: speaker labels ("SENATOR KRUEGER") and words the
    transcript capitalizes mid-sentence, minus common civic words."""
    out: set[str] = set()
    for lab in set(filter(None, steno.speakers)):
        out.update(tokens(lab))
    prev = "."
    for w in steno.prose.split():
        bare = w.strip("\"(),;")
        if _CAP.fullmatch(bare.rstrip(".?!:")) and not prev.endswith((".", "?", "!", ":")):
            out.update(tokens(bare))
        prev = w
    return frozenset(t for t in out if len(t) > 2 and t not in NOT_NAMES)


# --------------------------------------------------------------------------- rows
KIND_ORDER = {"name": 0, "bill-number": 1, "number": 2, "word": 3}


def _written(items: list[Sub]) -> str:
    """The record's spelling as the transcript most often writes it mid-sentence: "Gianaris",
    "calendar" (a capital that only starts a sentence loses out to the lowercase form)."""
    forms = collections.Counter(i.written for i in items)
    lower = [f for f in forms if f == f.lower()]
    return max(lower, key=forms.get) if lower and forms[max(lower, key=forms.get)] * 3 >= max(forms.values()) else forms.most_common(1)[0][0]


def candidate_rows(subs: list[Sub], names: frozenset[str]) -> list[dict]:
    groups: dict[tuple, list[Sub]] = collections.defaultdict(list)
    kinds: dict[tuple, str] = {}
    for s in subs:
        kind = classify(s.heard, s.record, names)
        if kind is None:
            continue
        groups[(s.heard, s.record)].append(s)
        kinds[(s.heard, s.record)] = kind
    rows = []
    for (heard, record), items in groups.items():
        first = items[0]
        rows.append({
            "heard": " ".join(heard), "correct": _written(items), "kind": kinds[(heard, record)],
            "count": len(items), "times": [round(i.t, 1) for i in items[:10]],
            "page": first.where[0], "line": first.where[1],
            "heard_context": first.heard_context, "record_context": first.record_context,
        })
    rows.sort(key=lambda r: (-r["count"], KIND_ORDER[r["kind"]], r["times"][0]))
    return rows


def main() -> None:
    folders.require(["SENATE_DIARIZE_HOME"])
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("video_id")
    ap.add_argument("--steno", required=True, help="official transcript, relative to SENATE_DIARIZE_HOME")
    ap.add_argument("--date", default="", help="session date, for the output")
    A = ap.parse_args()
    asr = json.load(open(f"{H}/out/{A.video_id}.asr.json"))
    heard = [(float(w["s"]), t) for w in asr["words"] for t in tokens(w["w"])]
    steno = parse_steno(open(os.path.join(H, A.steno), encoding="utf-8", errors="replace").read())
    subs = align(heard, steno)
    rows = candidate_rows(subs, name_tokens(steno))
    out = {"video_id": A.video_id, "date": A.date, "steno": os.path.basename(A.steno),
           "model": asr.get("model", ""), "heard_words": len(heard), "record_words": len(steno.toks),
           "differences": len(subs), "candidates": len(rows), "rows": rows}
    path = f"{H}/out/{A.video_id}.dict.json"
    tmp = path + ".tmp"
    json.dump(out, open(tmp, "w"), indent=1)
    os.replace(tmp, path)
    print(A.video_id, "differences", len(subs), "candidates", len(rows))


if __name__ == "__main__":
    main()
