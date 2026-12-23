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
    return w["p"] >= LOW_P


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
    words nearby, and a confident word fills a gap where the other piece heard nothing it was sure of."""
    last = len(pieces_plan) - 1
    words, keep = [], []
    for p, ws in zip(pieces_plan, piece_words):
        xs = sorted((dict(w, s=round(w["s"] + p["start"], 3), e=round(w["e"] + p["start"], 3)) for w in ws),
                    key=lambda w: w["s"])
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
    out = [x for xs, ks in zip(words, keep) for x, k in zip(xs, ks) if k]
    return sorted(out, key=lambda w: w["s"])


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
        store.save(p["i"], {"piece": p, "words": words})
        log(f"piece {p['i'] + 1}/{len(pp)} done ({p['start']:.0f}-{p['end']:.0f} s, {len(words)} words)")
    words = merge(pp, [store.load(p["i"])["words"] for p in pp])
    return words, {"count": len(pp), "piece_seconds": piece, "overlap_seconds": overlap,
                   "reused": reused, "folder": os.path.relpath(store.dir, os.path.dirname(workdir))}
