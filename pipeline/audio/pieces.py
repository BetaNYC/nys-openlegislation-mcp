"""Long videos in pieces: cut the audio, transcribe each piece, join the words with absolute times.

A 10-hour hearing does not fit a 16 GB machine in one go: Whisper loads the whole file, then builds a
spectrogram of all of it. Cut into pieces, its memory depends on the piece length, not the video's.

Settings (environment):
  LONG_AUDIO        "pieces": cut long audio into pieces, and stop MAX_HOURS from skipping long videos
                    (run_all.py). Unset or "off" (default): the old path, one pass, and MAX_HOURS still
                    skips. Stays off by default until a real long video has passed end to end.
  PIECE_MINUTES     length of a piece (default 30).
  OVERLAP_SECONDS   audio shared by two neighboring pieces (default 30). Each piece keeps the words
                    whose middle falls in its own stretch; the cut sits in the middle of the overlap,
                    so every kept word had at least half the overlap of context on each side.

How pieces join:
  - Times: each piece's word times are shifted by the piece's start, so every time is from the start
    of the video.
  - Overlap: a word belongs to the piece whose own stretch holds its midpoint. The words both pieces
    heard in their shared audio are paired one to one as a sequence (word order first, then text and
    time within MATCH_SECONDS), and each pair is kept once; real repeats pair with their own copies,
    so none is lost, and near-equal spellings in one slot ("Stewart" / "Stuart") count as one word.
  - Speakers: pieces never assign speakers. Voiceprints are made per sentence from the whole file
    (embed_sentences.py), and name.py clusters all of them together, so one person keeps one voice
    number across every cut. Each sentence is counted once.
  - Resume: each finished piece is saved (work/<id>.pieces/<settings>-<audio hash>/NNN.json, written
    to a temp name and renamed). A run that stops or fails picks up at the first unsaved piece.
    Changed settings (exact, not rounded) or other audio (by content hash, not length) give a new
    folder, so pieces cut another way are never mixed in.
  - Disk: the current piece is written to one reused file (current.wav), never one file per piece.

Only the Python standard library here, so the tests run with plain python3."""
import difflib
import hashlib
import json
import math
import os
import re
import wave

def mode():
    return (os.environ.get("LONG_AUDIO") or "off").strip().lower()


def enabled():
    return mode() == "pieces"


def piece_seconds():
    return float(os.environ.get("PIECE_MINUTES") or 30) * 60


def overlap_seconds():
    return float(os.environ.get("OVERLAP_SECONDS") or 30)


def over_cap(hours, max_hours):
    """True if run_all.py should leave this video out of the queue: MAX_HOURS is set, the video is
    longer, and long videos are not being cut into pieces."""
    return bool(max_hours) and hours > max_hours and not enabled()


def need_pieces(total_seconds, piece=None, overlap=None):
    piece = piece_seconds() if piece is None else piece
    overlap = overlap_seconds() if overlap is None else overlap
    return enabled() and total_seconds > piece + overlap


def plan(total_seconds, piece=None, overlap=None, min_tail=None):
    """Pieces for an audio of total_seconds. Each: i, start, end (the audio to read) and keep_from,
    keep_to (the piece's own stretch; words with a midpoint there are kept). A last stretch shorter
    than min_tail (default: the overlap, at least 60 s) joins the piece before it."""
    piece = piece_seconds() if piece is None else piece
    overlap = overlap_seconds() if overlap is None else overlap
    if piece <= 0 or overlap < 0 or overlap >= piece:
        raise ValueError(f"bad piece settings: piece {piece} s, overlap {overlap} s")
    min_tail = max(overlap, 60.0) if min_tail is None else min_tail
    n = max(1, math.ceil(total_seconds / piece))
    if n > 1 and total_seconds - (n - 1) * piece < min_tail:
        n -= 1
    half = overlap / 2
    out = []
    for i in range(n):
        keep_from = i * piece
        keep_to = total_seconds if i == n - 1 else (i + 1) * piece
        out.append({"i": i, "start": round(max(0.0, keep_from - half), 3),
                    "end": round(min(total_seconds, keep_to + half), 3),
                    "keep_from": round(keep_from, 3), "keep_to": round(keep_to, 3)})
    return out


def wav_seconds(path):
    with wave.open(path, "rb") as w:
        return w.getnframes() / w.getframerate()


def file_sha256(path, block=4 << 20):
    """The content hash of a file, read a block at a time (memory stays small)."""
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(block), b""):
            h.update(chunk)
    return h.hexdigest()


def cut(src, start, end, dst, block_seconds=10):
    """Copy src[start:end] (seconds) to dst, a block at a time, so memory stays small whatever the
    length of src. Writes dst under a temp name first."""
    tmp = dst + ".part"
    with wave.open(src, "rb") as r:
        sr = r.getframerate()
        a = min(int(start * sr), r.getnframes())
        b = min(int(end * sr), r.getnframes())
        r.setpos(a)
        with wave.open(tmp, "wb") as w:
            w.setnchannels(r.getnchannels())
            w.setsampwidth(r.getsampwidth())
            w.setframerate(sr)
            left, block = b - a, int(block_seconds * sr)
            while left > 0:
                data = r.readframes(min(block, left))
                if not data:
                    break
                w.writeframes(data)
                left -= len(data) // (r.getsampwidth() * r.getnchannels())
    os.replace(tmp, dst)


def _norm(w):
    return re.sub(r"[^a-z0-9]", "", w.lower())


MATCH_SECONDS = 1.0   # two pieces' copies of one word: midpoints at most this far apart (each piece's
                      # clock can be off by about 0.3 s, plus Whisper's own word-time jitter)


def _mid(w):
    return (w["s"] + w["e"]) / 2


def _same_word(x, y):
    """1.0 for the same word, 0.9 for near-equal spellings of one ("Stewart" / "Stuart"), else 0."""
    a, b = _norm(x["w"]), _norm(y["w"])
    if a == b:
        return 1.0
    if min(len(a), len(b)) >= 4 and difflib.SequenceMatcher(None, a, b).ratio() >= 0.75:
        return 0.9
    return 0.0


def _align(A, B, tol=MATCH_SECONDS):
    """Pair the words two pieces both heard in their shared audio, as a sequence alignment (a longest
    common subsequence): pairs keep both pieces' word order, each word pairs at most once, and a pair
    needs the same word (or a near-equal spelling) with midpoints within tol. Among alignments with the
    most pairs it prefers exact spellings, then the smallest time differences. Order, not the nearest
    time alone, decides which copy goes with which, so dense quick repeats ("Aye. Aye. Aye.") pair copy
    to copy even when each piece's clock is a little off. A word only one piece heard pairs with
    nothing. Both lists are in time order; the overlap holds a few dozen words, so O(len A * len B)."""
    n, m = len(A), len(B)
    score = [[0.0] * (m + 1) for _ in range(n + 1)]
    for i in range(n - 1, -1, -1):
        for j in range(m - 1, -1, -1):
            best = max(score[i + 1][j], score[i][j + 1])
            d = abs(_mid(A[i]) - _mid(B[j]))
            if d <= tol:
                same = _same_word(A[i], B[j])
                if same:
                    best = max(best, score[i + 1][j + 1] + same - 0.01 * d / tol)
            score[i][j] = best
    pairs, i, j = [], 0, 0
    while i < n and j < m:
        d = abs(_mid(A[i]) - _mid(B[j]))
        same = _same_word(A[i], B[j]) if d <= tol else 0.0
        if same and score[i][j] == score[i + 1][j + 1] + same - 0.01 * d / tol:
            pairs.append((i, j))
            i, j = i + 1, j + 1
        elif score[i][j] == score[i + 1][j]:
            i += 1
        else:
            j += 1
    return pairs


LOW_P = 0.05          # a word Whisper gave less than this probability is doubtful (#221: a garbled piece
                      # start came out at 0.000-0.002; real words, even hard names, rarely fall this low)
GAP_SECONDS = 2.0     # a stretch of shared audio this long with no confident word from one piece is a gap
COVER_SECONDS = 1.0   # a doubtful word loses if the other piece has a confident word this close


def _sure(w):
    return w.get("p", 1.0) >= LOW_P and not w.get("_junk")


# --- looped junk (#221, second kind) -----------------------------------------------------------------
# The rule: looped junk is one word or a phrase of up to LOOP_PHRASE words repeated back to back (each
# copy starting within LOOP_GAP s of the one before) at least LOOP_COPIES times at LOOP_RATE or more words
# a second, or one token that is not a number and has more than LONG_TOKEN letters and digits, or one
# letter LETTER_RUN or more times in a row. Whisper's probability does not count: its loops come out at
# p ~ 0.99. Measured: in 191 real transcripts, real back-to-back repeats reach 8 copies at most, and
# roll-call ayes come with names between them or at about one a second; the loops seen were 203 copies
# at 17.7 words a second and one 224-character "SIIII..." token.
LOOP_COPIES = 10
LOOP_RATE = 4.0
LOOP_GAP = 2.0
LOOP_PHRASE = 4
LONG_TOKEN = 30
LETTER_RUN = 8
GAP_WORD = "[unclear]"     # stands in for a loop no piece could replace: the time is kept, visibly
RETRY_SHIFTS = (7.0, 15.0) # a loop is transcribed again from this many seconds earlier, one try each


def _odd_token(w):
    """One absurd token: not a number or a web address, and a part (between hyphens or slashes) with
    more than LONG_TOKEN letters and digits, or one letter LETTER_RUN or more times in a row (any script)."""
    raw = w["w"].strip().lower()
    if not raw or re.search(r"https?://|www\.|\.(gov|com|org|net|edu|us|nyc)\b", raw):
        return False
    if re.search(r"([^\W\d_])\1{%d,}" % (LETTER_RUN - 1), raw):
        return True
    parts = [re.sub(r"[\W_]", "", x) for x in re.split(r"[-/]", raw)]
    return any(len(x) > LONG_TOKEN and not x.isdigit() for x in parts)


def find_loops(ws):
    """Index ranges [i, j) of looped junk in ws (time order), by the rule above. Ranges touch only when
    their words are within LOOP_GAP s of each other; then they join."""
    keys = [_norm(w["w"]) for w in ws]
    found, i, n = [], 0, len(ws)
    while i < n:
        if _odd_token(ws[i]):
            found.append((i, i + 1))
            i += 1
            continue
        best = 0
        for L in range(1, LOOP_PHRASE + 1):
            ph = keys[i:i + L]
            if len(ph) < L or not all(ph):
                break
            k = 1
            while (i + (k + 1) * L <= n and keys[i + k * L:i + (k + 1) * L] == ph
                   and ws[i + k * L]["s"] - ws[i + k * L - 1]["e"] <= LOOP_GAP):
                k += 1
            # the longest run of copies from i that is fast enough (a slow copy at its end does not
            # hide a fast loop before it)
            for c in range(k, LOOP_COPIES - 1, -1):
                if c * L >= LOOP_RATE * (ws[i + c * L - 1]["e"] - ws[i]["s"]):
                    best = max(best, c * L)
                    break
        if best:
            found.append((i, i + best))
            i += best
        else:
            i += 1
    out = []
    for a, b in found:
        if out and a <= out[-1][1] and ws[a]["s"] - max(w["e"] for w in ws[out[-1][0]:out[-1][1]]) <= LOOP_GAP:
            out[-1] = (out[-1][0], max(b, out[-1][1]))
        else:
            out.append((a, b))
    return out


def _gap_word(s, e):
    return {"s": s, "e": e, "w": GAP_WORD, "p": 0.0, "gap": True}


def _gaps(ws, lo, hi):
    """Stretches of [lo, hi] at least GAP_SECONDS long holding no confident word of ws (time order).
    Words past either edge only bound a stretch; no stretch reaches past lo or hi."""
    out, t = [], lo
    eps = 1e-6                                   # 126.04 - 124.04 is 1.99999... in floats
    for w in ws:
        if not _sure(w):
            continue
        start = min(w["s"], hi)
        if start - t >= GAP_SECONDS - eps:
            out.append((t, start))
        t = max(t, min(w["e"], hi))
        if w["s"] >= hi:
            break
    if hi - t >= GAP_SECONDS - eps:
        out.append((t, hi))
    return out


def _has_p(A, B):
    return all("p" in w for w in A + B)


def _inside(t, gaps):
    return any(a <= t <= b for a, b in gaps)


def _trust(A, B, ka, kb, lo, hi, paired_a, paired_b):
    """#221: in the shared audio [lo, hi], where one piece has a gap (no confident word for GAP_SECONDS
    or more: it missed or garbled that stretch) and the other heard it confidently, the confident words
    win that stretch. Only words one piece heard (unpaired) are reconsidered:
      1. a confident word the midpoint rule dropped is kept when it falls in a gap of the other piece;
      2. then a doubtful word (p < LOW_P) inside its own piece's gap is dropped, but only when a
         confident unpaired word of the other piece within COVER_SECONDS of it is kept: something must
         replace it. A doubtful word between confident ones is not in a gap and keeps the midpoint rule,
         so "I don't agree" never loses its "don't" without "do not" in its place.
    Returns both pieces' gaps (by id) for the pair rule in merge(), or None when the rule is off: only
    when every word here carries a probability ("p"); older saved pieces keep the midpoint rule."""
    if not _has_p(A, B):
        return None
    gaps = {id(A): _gaps(A, lo, hi), id(B): _gaps(B, lo, hi)}
    sides = ((A, B, ka, kb, paired_a, paired_b), (B, A, kb, ka, paired_b, paired_a))
    for X, Y, kx, ky, px, py in sides:
        for k, w in enumerate(X):
            if k not in px and lo <= _mid(w) <= hi and _sure(w) and not kx[k] and _inside(_mid(w), gaps[id(Y)]):
                kx[k] = True
    for X, Y, kx, ky, px, py in sides:
        for k, w in enumerate(X):
            if k in px or not lo <= _mid(w) <= hi or _sure(w) or not _inside(_mid(w), gaps[id(X)]):
                continue
            if any(ky[j] and j not in py and _sure(y) and y["s"] - COVER_SECONDS <= _mid(w) <= y["e"] + COVER_SECONDS
                   for j, y in enumerate(Y)):
                kx[k] = False
    return gaps


def merge(pieces_plan, piece_words):
    """Join the words of every piece. piece_words[i]: piece i's words, times from the piece's start.
    Returns one list, times from the start of the audio, each word once.

    A word belongs to the piece whose own stretch holds its midpoint. At each cut, the words both
    pieces heard in their shared audio are paired as a sequence alignment by text and time (_align:
    word order decides, with a time tolerance, so dense repeats and copies timed a little apart, or
    touching across the cut, still pair one to one; near-equal spellings in one slot are one word). A pair is kept once: the
    confident copy if the other is doubtful and inside its own piece's gap; else the copy its own piece
    kept by the midpoint rule; if both kept it, the earlier piece's; if neither
    (each timed it on the other side), the side of the cut its average midpoint falls. A word only
    one piece heard keeps the midpoint rule (heard past its own stretch by one piece only: left out),
    unless confidence decides it (_trust, #221): a doubtful word loses to the other piece's confident
    words nearby, and a confident word fills a gap where the other piece heard nothing it was sure of.

    Looped junk (find_loops) counts as doubtful whatever its probability. A loop in one piece's shared
    audio hands all of the shared audio to the other piece. A loop no piece replaces (past the shared
    audio, mid-piece, or in both pieces) becomes one GAP_WORD marker over its time: never kept as text,
    never dropped silently."""
    last = len(pieces_plan) - 1
    words, keep = [], []
    for p, ws in zip(pieces_plan, piece_words):
        xs = sorted((dict(w, s=round(w["s"] + p["start"], 3), e=round(w["e"] + p["start"], 3)) for w in ws),
                    key=lambda w: w["s"])
        for a, b in find_loops(xs):
            for x in xs[a:b]:
                x["_junk"] = True
        words.append(xs)
        keep.append([not ((_mid(x) < p["keep_from"] and p["i"] > 0) or (_mid(x) >= p["keep_to"] and p["i"] < last))
                     for x in xs])
    for i in range(last):
        cut, lo, hi = pieces_plan[i]["keep_to"], pieces_plan[i + 1]["start"], pieces_plan[i]["end"]
        if hi <= lo:
            continue                                # no shared audio (OVERLAP_SECONDS=0): midpoint rule
        # each piece's words in the shared audio, plus MATCH_SECONDS past its edges, so a copy timed just
        # outside it still pairs with the other piece's copy (and is never restored as a second one)
        ai = [k for k, x in enumerate(words[i]) if x["e"] > lo - MATCH_SECONDS]
        bi = [k for k, x in enumerate(words[i + 1]) if x["s"] < hi + MATCH_SECONDS]
        A, B = [words[i][k] for k in ai], [words[i + 1][k] for k in bi]
        pairs = _align(A, B)
        ka, kb = [keep[i][k] for k in ai], [keep[i + 1][k] for k in bi]
        loop_a = any(x.get("_junk") and lo <= _mid(x) <= hi for x in A)
        loop_b = any(x.get("_junk") and lo <= _mid(x) <= hi for x in B)
        if loop_a != loop_b:
            # a loop in one piece's shared audio: the other piece's words win the shared audio as far as
            # they reach, and its copy of every pair (Whisper's text around a loop is not trusted either).
            # The looping piece keeps what it heard past the winner's last word (or before its first).
            Y = B if loop_a else A
            ys = [y for y in Y if lo <= _mid(y) <= hi and not y.get("_junk")]
            span = (min(y["s"] for y in ys), max(y["e"] for y in ys)) if ys else None
            for X, kx, win in ((A, ka, loop_b), (B, kb, loop_a)):
                for k, x in enumerate(X):
                    if not lo <= _mid(x) <= hi:
                        continue
                    if win:
                        kx[k] = True
                    elif span and span[0] <= _mid(x) <= span[1]:
                        kx[k] = False
            for a, b in pairs:
                ka[a], kb[b] = loop_b, loop_a
            for k, v in zip(ai, ka):
                keep[i][k] = v
            for k, v in zip(bi, kb):
                keep[i + 1][k] = v
            continue
        gaps = _trust(A, B, ka, kb, lo, hi, {a for a, _ in pairs}, {b for _, b in pairs})
        for k, v in zip(ai, ka):
            keep[i][k] = v
        for k, v in zip(bi, kb):
            keep[i + 1][k] = v
        for a, b in pairs:
            wa, wb = A[a], B[b]
            a, b = ai[a], bi[b]
            if gaps and _sure(wa) != _sure(wb) and _inside(_mid(wb if _sure(wa) else wa),
                                                          gaps[id(B) if _sure(wa) else id(A)]):
                first = _sure(wa)                   # #221: a doubtful copy in its piece's gap loses
            elif keep[i][a] != keep[i + 1][b]:
                first = keep[i][a]                  # one piece kept it by its own stretch: that copy
            elif keep[i][a]:
                first = True                        # both kept it: the earlier piece's copy
            else:                                   # both dropped it: the side of its average midpoint
                first = (_mid(words[i][a]) + _mid(words[i + 1][b])) / 2 < cut
            keep[i][a], keep[i + 1][b] = first, not first
    out = sorted((x for xs, ks in zip(words, keep) for x, k in zip(xs, ks) if k and not x.get("_junk")),
                 key=lambda w: w["s"])
    junk = [(x["s"], x["e"]) for xs in words for x in xs if x.get("_junk")]
    out += [_gap_word(a, b) for a, b in _uncovered(junk, [(w["s"], w["e"]) for w in out])]
    for x in out:
        x.pop("_junk", None)
    return sorted(out, key=lambda w: w["s"])


GAP_MIN = 0.5   # a stretch of loop no kept word covers, shorter than this, is not worth a marker


def _union(spans, join):
    out = []
    for a, b in sorted(spans):
        if out and a - out[-1][1] <= join:
            out[-1] = (out[-1][0], max(out[-1][1], b))
        else:
            out.append((a, b))
    return out


def _uncovered(junk, speech):
    """The time of the loops (any piece) that no kept word covers: loop spans joined across LOOP_GAP,
    minus kept speech joined across pauses shorter than GAP_SECONDS. Stretches under GAP_MIN are left."""
    cover = _union(speech, GAP_SECONDS)
    out = []
    for a, b in _union(junk, LOOP_GAP):
        t = a
        for c, d in cover:
            if d <= t or c >= b:
                continue
            if c - t >= GAP_MIN:
                out.append((round(t, 3), round(c, 3)))
            t = max(t, d)
        if b - t >= GAP_MIN:
            out.append((round(t, 3), round(b, 3)))
    return out


class Store:
    """Finished pieces of one audio, saved so a stopped run can resume. The folder name holds the exact
    settings (never rounded: 100.9 is not 100) and a hash of the audio's content, so pieces cut
    another way, or cut from other audio of the same length, are never mixed in."""

    def __init__(self, root, pieces_plan, piece, overlap, total, audio_hash=""):
        self.dir = os.path.join(root, f"p{float(piece)!r}-o{float(overlap)!r}-{audio_hash[:20] or 'nohash'}")
        os.makedirs(self.dir, exist_ok=True)
        if not os.path.exists(os.path.join(self.dir, "plan.json")):
            self._write(os.path.join(self.dir, "plan.json"),
                        {"plan": pieces_plan, "total_seconds": total, "audio_sha256": audio_hash})

    def path(self, i):
        return os.path.join(self.dir, f"{i:03d}.json")

    def has(self, i):
        """A piece is done only when its saved file reads and holds words. An empty or broken file (a
        crash mid-write on an older version) or a zero-word one is not done: it is transcribed again
        and written over (atomically). Nothing is deleted."""
        return bool(self.load(i).get("words"))

    def load(self, i):
        try:
            with open(self.path(i)) as f:
                data = json.load(f)
        except (OSError, ValueError):
            return {}
        return data if isinstance(data, dict) else {}

    def save(self, i, data):
        self._write(self.path(i), data)

    @staticmethod
    def _write(path, data):
        tmp = path + ".part"
        with open(tmp, "w") as f:
            json.dump(data, f)
        os.replace(tmp, path)


def transcribe_in_pieces(wav, workdir, transcribe, log=print, piece=None, overlap=None):
    """Transcribe wav piece by piece. transcribe(path) -> words with times from the start of path.
    Saves each piece in workdir; on a rerun, saved pieces are not transcribed again.
    Returns (words, info)."""
    piece = piece_seconds() if piece is None else piece
    overlap = overlap_seconds() if overlap is None else overlap
    total = wav_seconds(wav)
    pp = plan(total, piece, overlap)
    store = Store(workdir, pp, piece, overlap, total, file_sha256(wav))
    current = os.path.join(store.dir, "current.wav")
    reused = 0
    for p in pp:
        if store.has(p["i"]):
            reused += 1
            continue
        cut(wav, p["start"], p["end"], current)
        words = transcribe(current)
        words, loops = _retry_loops(wav, total, p, words, transcribe, os.path.join(store.dir, "retry.wav"), log)
        store.save(p["i"], {"piece": p, "words": words, "loops": loops})
        log(f"piece {p['i'] + 1}/{len(pp)} done ({p['start']:.0f}-{p['end']:.0f} s, {len(words)} words"
            + (f", {len(loops)} loop(s), {sum(1 for x in loops if x['fixed'])} fixed" if loops else "") + ")")
    saved = [store.load(p["i"]) for p in pp]
    words = merge(pp, [d["words"] for d in saved])
    fixed = sum(1 for d in saved for x in d.get("loops", []) if x["fixed"])
    left = sum(len(find_loops(sorted(d["words"], key=lambda w: w["s"]))) for d in saved)
    return words, {"count": len(pp), "piece_seconds": piece, "overlap_seconds": overlap,
                   "reused": reused, "folder": os.path.relpath(store.dir, os.path.dirname(workdir)),
                   "loops": {"found": fixed + left, "fixed": fixed,
                             "gaps": sum(1 for w in words if w.get("gap"))}}


def _retry_loops(wav, total, p, words, transcribe, scratch, log):
    """Transcribe every loop in a fresh piece again from RETRY_SHIFTS seconds earlier (Whisper's first
    window then starts elsewhere). A retry is used only when it hears words in the loop's time and has
    no loop touching it (checked on the whole retry, not just that stretch). Only the loop's own words
    are replaced; retry words that pair with the words kept around it are left out, so nothing comes
    out twice. A loop no retry fixes is left for merge(), which keeps the other piece's words over it
    or marks a gap. Returns (words, [{s, e, fixed: the shift that worked or None}], times from the
    start of the audio)."""
    words = sorted(words, key=lambda w: w["s"])
    record = []
    for ls, le in [(words[a]["s"], max(w["e"] for w in words[a:b])) for a, b in find_loops(words)]:
        fixed = None
        idx = [k for k, w in enumerate(words) if w["s"] >= ls and w["e"] <= le]
        junk = {k for a, b in find_loops(words) for k in range(a, b) if a in idx or k in idx}
        for shift in RETRY_SHIFTS:
            a = max(0.0, p["start"] + ls - shift)
            b = min(total, p["start"] + le + 3.0)
            cut(wav, a, b, scratch)
            got = sorted((dict(w, s=round(w["s"] + a - p["start"], 3), e=round(w["e"] + a - p["start"], 3))
                          for w in transcribe(scratch)), key=lambda w: w["s"])
            bad = [(got[i]["s"], max(w["e"] for w in got[i:j])) for i, j in find_loops(got)]
            new = [w for w in got if ls <= _mid(w) <= le]
            if not new or any(x < le + LOOP_GAP and y > ls - LOOP_GAP for x, y in bad):
                continue
            kept = [w for k, w in enumerate(words) if k not in junk]
            near = [w for w in kept if ls - MATCH_SECONDS <= _mid(w) <= le + MATCH_SECONDS]
            paired = {j for _, j in _align(near, new)}
            words = sorted(kept + [w for j, w in enumerate(new) if j not in paired], key=lambda w: w["s"])
            fixed = shift
            break
        record.append({"s": round(p["start"] + ls, 3), "e": round(p["start"] + le, 3), "fixed": fixed})
        log(f"loop at {p['start'] + ls:.0f}-{p['start'] + le:.0f} s: "
            + (f"fixed by a retry {fixed:g} s earlier" if fixed else "still a loop after retries"))
    return words, record
