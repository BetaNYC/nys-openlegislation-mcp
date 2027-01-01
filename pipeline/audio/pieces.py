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
import array
import difflib
import glob
import hashlib
import json
import math
import os
import re
import sys
import wave


def mode():
    return (os.environ.get("LONG_AUDIO") or "off").strip().lower()


def enabled():
    return mode() == "pieces"


def _number(name, default, times=1, env=None):
    """A setting as a finite number. "nan" and "inf" parse as floats, and nan makes every comparison
    false, which sent ten hours through one pass (#246): stop instead."""
    raw = (os.environ if env is None else env).get(name) or default
    try:
        v = float(raw) * times
    except ValueError:
        v = math.nan
    if not math.isfinite(v):
        raise ValueError(f"{name} must be a plain number, not {raw!r}")
    return v


def piece_seconds(env=None):
    return _number("PIECE_MINUTES", 30, 60, env)


def overlap_seconds(env=None):
    return _number("OVERLAP_SECONDS", 30, 1, env)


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


AUDIO_EXTS = ("m4a", "webm", "opus", "mp3", "ogg", "aac", "mka")     # what yt-dlp's bestaudio can save


def sound_file(year_dir, vid):
    """A Senate video's sound file in this year folder: the first kind that is not empty (a zero-byte file is a
    failed download)."""
    for e in AUDIO_EXTS:
        p = os.path.join(year_dir, f"{vid}.{e}")
        try:
            if os.path.getsize(p) > 0:
                return p
        except OSError:
            pass
    return None


def source_dir(audio, vid):
    """The one year folder that speaks for a Senate video, or None. The batch, a redo, the metadata and the export
    all ask here, so they never look at two different sound files. The newest folder with its info.json; when more
    than one has it, first a folder the batch can work from (on done.txt, sound, a readable info.json)."""
    dirs = [d for d in sorted(glob.glob(os.path.join(glob.escape(audio), "[12][0-9][0-9][0-9]")), reverse=True)
            if os.path.exists(os.path.join(d, f"{vid}.info.json"))]
    if len(dirs) < 2:
        return dirs[0] if dirs else None

    def rank(d):
        try:
            with open(os.path.join(d, f"{vid}.info.json")) as f:
                info = json.load(f)
        except (OSError, ValueError):
            info = None
        try:
            with open(os.path.join(d, "done.txt")) as f:
                listed = any(line.split()[-1:] == [vid] for line in f)
        except OSError:
            listed = False
        good = isinstance(info, dict) and bool(info)
        sound = good and bool(sound_file(d, vid))
        return sound and listed, sound, good
    return max(dirs, key=rank)          # the first, so the newest, of equals


def source_sound(audio, vid):
    """The sound file that speaks for a Senate video, or None: source_dir's, else the newest anywhere (its info.json
    may be gone, or in another year folder: the sound must still be looked at)."""
    dirs = [source_dir(audio, vid)] + sorted(glob.glob(os.path.join(glob.escape(audio), "[12][0-9][0-9][0-9]")), reverse=True)
    return next((p for d in dirs if d and (p := sound_file(d, vid))), None)


def wav_made_from(wav, source):
    """True if this WAV is the one its record speaks of, made from this source."""
    try:
        with open(wav + ".json") as f:
            rec = json.load(f)
        st = os.stat(wav)
        return rec["source_sha256"] == source["source_sha256"] and rec["wav"] == [st.st_size, st.st_mtime_ns]
    except (OSError, ValueError, TypeError, KeyError):
        return False


def can_be_made_again(wav, src):
    """True if src is there and is the sound file this WAV was made from, so the WAV may go. What cannot be undone
    is decided on the content, read now, not on size and time."""
    try:
        with open(wav + ".json") as f:
            rec = json.load(f)
        return wav_made_from(wav, rec) and file_sha256(src) == rec["source_sha256"]
    except (OSError, ValueError, TypeError, KeyError):
        return False


SAME_SOUND = {}     # (path, size, time, expected hash) -> whether that file has it: each is read once a run


def is_that_sound(src, was):
    """Whether src is the sound file this record speaks of (source_sha256, source_bytes, source_mtime_ns, as
    asr.py writes them). Same size and time: yes. Else its content decides."""
    st = os.stat(src)
    if st.st_size != was["source_bytes"] or st.st_mtime_ns == was["source_mtime_ns"]:
        return st.st_size == was["source_bytes"]
    key = src, st.st_size, st.st_mtime_ns, was["source_sha256"]
    if key not in SAME_SOUND:
        SAME_SOUND[key] = file_sha256(src) == was["source_sha256"]
    return SAME_SOUND[key]


def cut(src, start, end, dst, block_seconds=10, pad=0.0):
    """Copy src[start:end] (seconds) to dst, a block at a time, so memory stays small whatever the
    length of src. pad: seconds of silence written first. Writes dst under a temp name first."""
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
            w.writeframes(bytes(int(pad * sr) * r.getsampwidth() * r.getnchannels()))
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
    """1.0 for the same word, 0.9 for near-equal spellings of one ("Stewart" / "Stuart"), else 0. A word
    that is the start or end of the other is not a spelling of it: "would" / "wouldn't" and "every" /
    "everyone" stand against two words in the other reading, and pairing them would drop the "not"."""
    if x.get("_junk") or y.get("_junk"):
        return 0.0                                  # a loop or a marker is not a copy of anything
    a, b = _norm(x["w"]), _norm(y["w"])
    if a == b:
        return 1.0
    if a.startswith(b) or b.startswith(a) or a.endswith(b) or b.endswith(a):
        return 0.0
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
LOOP_PHRASE = 8       # "The Clerk will record the vote." 22 times in 14 s is six words (measured)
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
    keys = [_norm(w["w"]) or w["w"].strip() for w in ws]      # "." 200 times over is a loop too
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


RUN_GAP = 1.0         # words of one piece this close together are one run of speech
SAME_TEXT_SECONDS = 5.0    # two pieces' runs with the very same words are one run up to this far apart
TOUCH = 0.08          # two words may overlap this much and still follow each other
HOLE_EDGE = 0.4       # a word this close to a marked hole, heard by the other piece only, belongs to it
SAY_AGAIN = 3         # a repeat at the edge of a piece needs this many different words
CLEAR_WORD = 0.5      # a word only one piece heard is kept between matched words from this probability
CLEAR_ENOUGH = 0.3    # a run whose words average less than this is garbled, not speech
CLEARER = 0.15        # one piece's mean probability must lead by this much to beat the side of the cut


def _groups(X, Y, xs, ys):
    """Split the words between two matched anchors into groups: words of the two pieces within
    MATCH_SECONDS of each other are two readings of the same sound and go in one group (so "cannot" and
    "can not" do), and words of one piece alone stay with their own neighbors (RUN_GAP)."""
    items = sorted([(X[k]["s"], X[k]["e"], 0, k) for k in xs] + [(Y[k]["s"], Y[k]["e"], 1, k) for k in ys])
    parent = list(range(len(items)))

    def root(i):
        while parent[i] != i:
            i = parent[i]
        return i
    for i, (s, e, side, _) in enumerate(items):
        for j in range(i + 1, len(items)):
            s2, e2, side2, _ = items[j]
            if s2 - e > max(RUN_GAP, MATCH_SECONDS):
                break
            near = RUN_GAP if side == side2 else MATCH_SECONDS
            if s2 - e <= near:
                a, b = root(i), root(j)
                parent[max(a, b)] = min(a, b)
    out = {}
    for i, (_, _, side, k) in enumerate(items):
        out.setdefault(root(i), ([], []))[side].append(k)
    groups = [(sorted(a), sorted(b)) for _, (a, b) in sorted(out.items())]
    # the same words timed far apart by the two pieces ("And I" before and after a pause): one run
    if len(groups) == 2:
        (a1, b1), (a2, b2) = groups
        a, b = a1 + a2, b1 + b2
        if (not a1 or not b1) and (not a2 or not b2) and a and b \
                and [_norm(X[k]["w"]) for k in a] == [_norm(Y[k]["w"]) for k in b] \
                and abs(_mid(X[a[0]]) - _mid(Y[b[0]])) <= SAME_TEXT_SECONDS:
            return [(a, b)]
    return groups


def _clarity(ws):
    """Mean probability of the words; looped junk counts as nothing."""
    return sum(0.0 if w.get("_junk") else w.get("p", 1.0) for w in ws) / len(ws)


def _said_in(run, words):
    """True if the run (SAY_AGAIN words or more) is in words, word for word."""
    a, b = [_norm(w["w"]) for w in run], [_norm(w["w"]) for w in words]
    return len(set(a)) >= SAY_AGAIN and any(b[k:k + len(a)] == a for k in range(len(b) - len(a) + 1))


def _add_up(wa, wb):
    """True if two pieces' words are parts of one phrase, not two readings of the same sound: no word of
    one overlaps a word of the other in time, and the texts are not alike. "will" from one piece and "not"
    from the other are "will not"; "cannot" and "can not" are alike, so they compete."""
    if any(min(x["e"], y["e"]) - max(x["s"], y["s"]) > TOUCH for x in wa for y in wb):
        return False
    a, b = ("".join(_norm(w["w"]) for w in ws) for ws in (wa, wb))
    return difflib.SequenceMatcher(None, a, b).ratio() < 0.5


def _one_reading(A, B, ka, kb, pairs, cut, lo, hi):
    """Between two matched anchors, keep one piece's reading of each group, whole (#246): words of two
    readings are never mixed, so "cannot" against "can not" cannot come out as "can" or as nothing.
    The clearly more confident reading wins; else the piece whose side of the cut the group is on. What the
    other piece heard clear of the winner's words (more than MATCH_SECONDS away, or outside the shared
    audio, where the winner could not hear) is no second reading: the earlier rules decide it. A run
    only one piece heard is never cut in two: if the midpoint rule splits it, all of it is kept."""
    ends = [(-1, -1)] + pairs + [(len(A), len(B))]
    has_p = _has_p(A, B)
    real = {0: A, 1: B}
    if pairs:
        # the two clocks differ a little: judge on one clock, moved by the middle difference of the pairs
        off = sorted(_mid(B[b]) - _mid(A[a]) for a, b in pairs)[len(pairs) // 2]
        A = [dict(w, s=w["s"] + off / 2, e=w["e"] + off / 2) for w in A]
        B = [dict(w, s=w["s"] - off / 2, e=w["e"] - off / 2) for w in B]
    pa, pb = {a for a, _ in pairs}, {b for _, b in pairs}
    # a sure word where the other piece marked a hole fills that hole, however short
    for n, X, kx, px, Y in ((0, A, ka, pa, B), (1, B, kb, pb, A)):
        holes = [(y["s"] - HOLE_EDGE, y["e"] + HOLE_EDGE) for y in Y if y.get("gap")]
        for k, w in enumerate(X):
            if holes and k not in px and _sure(w) and lo <= _mid(w) < hi and _inside(_mid(w), holes):
                kx[k] = real[n][k]["_fills"] = True
    for (a0, b0), (a1, b1) in zip(ends, ends[1:]):
        # a marker is not a reading: it never competes with words (what they cover is taken off it later)
        for xs, ys in _groups(A, B, [k for k in range(a0 + 1, a1) if not A[k].get("gap")],
                              [k for k in range(b0 + 1, b1) if not B[k].get("gap")]):
            if xs and ys:
                wa, wb = [A[k] for k in xs], [B[k] for k in ys]
                loop_a, loop_b = any(w.get("_junk") for w in wa), any(w.get("_junk") for w in wb)
                if loop_a != loop_b:
                    lead = 1.0 if loop_b else -1.0      # text right around a loop is not trusted either
                elif _add_up(wa, wb):
                    continue                            # each piece missed the other's words: earlier rules
                elif ((_mid(wa[0]) < lo) != (_mid(wb[-1]) >= hi)
                      and _clarity(wa if _mid(wa[0]) < lo else wb) >= CLEAR_ENOUGH):
                    # the run goes on past the shared audio in one piece only: that piece heard all of it, the
                    # other only from its own edge. Taking the other's part would say those words twice.
                    lead = 1.0 if _mid(wa[0]) < lo else -1.0
                else:
                    lead = _clarity(wa) - _clarity(wb) if has_p else 0.0
                mid = (min(wa[0]["s"], wb[0]["s"]) + max(wa[-1]["e"], wb[-1]["e"])) / 2
                first = lead > 0 if abs(lead) >= CLEARER else mid < cut
                won = wa if first else wb
                w0, w1 = min(w["s"] for w in won), max(w["e"] for w in won)
                for X, kx, ks, wins in ((A, ka, xs, first), (B, kb, ys, not first)):
                    for k in ks:
                        m = _mid(X[k])
                        if wins:
                            kx[k] = True
                        elif lo <= m < hi and w0 - MATCH_SECONDS <= m <= w1 + MATCH_SECONDS:
                            kx[k] = False
            else:
                X, kx, run = (A, ka, xs) if xs else (B, kb, ys)
                flags = [kx[k] for k in run]
                # between two matched words both pieces agree on where they are: clear words that only one of
                # them heard there were said ("not" must not hang on which side of the cut it falls)
                agreed = has_p and a0 >= 0 and a1 < len(A) and all(X[k]["p"] >= CLEAR_WORD for k in run) \
                    and len({_norm(X[k]["w"]) for k in run}) > 0.6 * len(run)       # not "the speed of the speed of"
                if agreed or any(flags) and not all(flags) and all(_sure(X[k]) for k in run):
                    for k in run:
                        kx[k] = True


def _in_order(A, B, pairs):
    """The words of both pieces at a cut, in spoken order: the matched anchors fix the order, and
    between two anchors the readings go by time. Each piece's own order always holds."""
    out = []
    ends = [(-1, -1)] + pairs + [(len(A), len(B))]
    for (a0, b0), (a1, b1) in zip(ends, ends[1:]):
        x, y = [A[k] for k in range(a0 + 1, a1)], [B[k] for k in range(b0 + 1, b1)]
        while x and y:
            out.append((x if x[0]["s"] <= y[0]["s"] else y).pop(0))
        out += x + y
        if a1 < len(A):
            out += [A[a1], B[b1]]
    return out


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

    Looped junk (find_loops) counts as doubtful whatever its probability. Where one piece looped, the other
    piece's reading wins the words run together with the loop, up to the nearest matched words; speech
    both pieces agree on beside it is joined as usual. A loop no piece replaces (past the shared
    audio, mid-piece, or in both pieces) becomes one GAP_WORD marker over its time: never kept as text,
    never dropped silently."""
    last = len(pieces_plan) - 1
    words, keep, joins = [], [], []
    for p, ws in zip(pieces_plan, piece_words):
        xs = sorted((dict(w, s=round(w["s"] + p["start"], 3), e=round(w["e"] + p["start"], 3)) for w in ws),
                    key=lambda w: w["s"])
        for a, b in find_loops(xs):
            # a loop's ragged ends: words run together with it that are only more of its own words
            own = {_norm(x["w"]) for x in xs[a:b]}
            while a and _norm(xs[a - 1]["w"]) in own and xs[a]["s"] - xs[a - 1]["e"] <= RUN_GAP:
                a -= 1
            while b < len(xs) and _norm(xs[b]["w"]) in own and xs[b]["s"] - xs[b - 1]["e"] <= RUN_GAP:
                b += 1
            for x in xs[a:b]:
                x["_junk"] = True
        for x in xs:
            if x.get("gap"):                        # a hole the piece already knows about: not speech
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
        ai = list(range(ai[0], len(words[i]))) if ai else []
        bi = [k for k, x in enumerate(words[i + 1]) if x["s"] < hi + MATCH_SECONDS]
        A, B = [words[i][k] for k in ai], [words[i + 1][k] for k in bi]
        pairs = _align(A, B)
        joins.append((i, ai, bi, pairs))
        ka, kb = [keep[i][k] for k in ai], [keep[i + 1][k] for k in bi]
        gaps = _trust(A, B, ka, kb, lo, hi, {a for a, _ in pairs}, {b for _, b in pairs})
        ka0, kb0 = list(ka), list(kb)
        _one_reading(A, B, ka, kb, pairs, cut, lo, hi)
        # a piece can open by saying again, seconds late, what was said just before its audio starts (or close
        # with what comes after it): the same words in the same order, so the times cannot show it
        a0, b0 = pairs[0] if pairs else (len(A), len(B))
        before = [x for k, x in enumerate(words[i]) if x["s"] >= lo - SAME_TEXT_SECONDS
                  and k < ai[0] + a0] if ai else []
        if _said_in(B[:b0], before):
            kb[:b0], ka[:a0] = [False] * b0, ka0[:a0]
        a1, b1 = pairs[-1] if pairs else (-1, -1)
        after = [x for k, x in enumerate(words[i + 1]) if x["e"] <= hi + SAME_TEXT_SECONDS
                 and k > b1] if bi else []
        if _said_in(A[a1 + 1:], after) and not _said_in(B[:b0], before):
            ka[a1 + 1:], kb[b1 + 1:] = [False] * (len(A) - a1 - 1), kb0[b1 + 1:]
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
            wa["_alt"], wb["_alt"] = (wb["s"], wb["e"]), (wa["s"], wa["e"])
    for xs, ks in zip(words, keep):
        for x, k in zip(xs, ks):
            x["_keep"] = k and not x.get("_junk")
    # spoken order: each piece's own, joined at every cut by the matched words. Times never decide the
    # order (each piece's clock is a little off); a word timed before the one it follows is moved up to it.
    done, out = [0] * len(words), []
    for i, ai, bi, pairs in joins:
        for k in range(i):
            out += words[k][done[k]:]
            done[k] = len(words[k])
        a0 = max(done[i], ai[0] if ai else len(words[i]))
        out += words[i][done[i]:a0]
        if ai and a0 > ai[0]:                       # two cuts closer than a piece's words: time order
            pairs, first = [], a0 - ai[0]
        else:
            first = 0
        out += _in_order([words[i][k] for k in ai[first:]], [words[i + 1][k] for k in bi], pairs)
        done[i], done[i + 1] = len(words[i]), len(bi)
    for k in range(len(words)):
        out += words[k][done[k]:]
    out = [x for x in out if x["_keep"]]
    for x, y in zip(out, out[1:]):
        if y["s"] >= x["s"] and y["e"] >= x["e"]:
            continue
        # the two clocks cross here: take the other piece's time for the word if that fits, else put it just after
        s, e = y.get("_alt", (-1, -1))
        if s >= x["s"] and e >= x["e"]:
            y["s"], y["e"] = s, e
        else:
            y["s"] = max(y["s"], min(x["e"], round(x["s"] + MIN_WORD, 3)))
            y["e"] = max(y["e"], round(y["s"] + MIN_WORD, 3))
    for x, y in zip(reversed(out[:-1]), reversed(out)):
        if x["e"] > y["e"]:                         # an end past the next word's end: stop where that starts
            x["e"] = max(x["s"], y["s"])
    kept = [(w["s"], w["e"]) for w in out]
    junk = [(x["s"], x["e"]) for xs in words for x in xs if x.get("_junk") and not x.get("gap")]
    known = [(x["s"], x["e"]) for xs in words for x in xs if x.get("gap")]       # holes a piece marked itself
    fills = [_mid(w) for w in out if w.get("_fills")]                           # what the other piece heard there
    out += [_gap_word(a, b) for a, b in _union(_uncovered(junk, kept) + _left_of_holes(known, kept, fills), 0)]
    for x in out:
        x.pop("_junk", None)
        x.pop("_keep", None)
        x.pop("_alt", None)
        x.pop("_fills", None)
    return sorted(out, key=lambda w: w["s"])


MIN_WORD = 0.05    # a word moved past the one before it keeps at least this many seconds
HOLE_PAUSE = 1.0   # inside a known loop, a longer pause than this between replacement words is a hole
GAP_MIN = 0.5   # a stretch of loop no kept word covers, shorter than this, is not worth a marker


def _union(spans, join):
    out = []
    for a, b in sorted(spans):
        if out and a - out[-1][1] <= join:
            out[-1] = (out[-1][0], max(out[-1][1], b))
        else:
            out.append((a, b))
    return out


def _uncovered(junk, speech, pause=GAP_SECONDS):
    """The time of the loops (any piece) that no kept word covers: loop spans joined across LOOP_GAP,
    minus kept speech joined across pauses of up to `pause` seconds. Stretches under GAP_MIN are left."""
    cover = _union(speech, pause)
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


SILENT_RMS = 3.0      # 16-bit samples, about -80 dBFS: an empty track. A soft voice (tested at 31) and a
                      # quiet room are louder; those with no words get a marker, never "silent"


def quiet(path, block_seconds=1.0):
    """True if no second of a 16-bit WAV is louder than SILENT_RMS: nothing in it can be speech."""
    with wave.open(path, "rb") as w:
        n = max(1, int(block_seconds * w.getframerate()))
        while True:
            data = w.readframes(n)
            if not data:
                return True
            x = array.array("h", data[:len(data) // 2 * 2])
            if sys.byteorder == "big":
                x.byteswap()
            if x and math.sqrt(sum(v * v for v in x) / len(x)) > SILENT_RMS:
                return False


def _left_of_holes(holes, kept, fills=()):
    """What is left of the holes a piece marked itself. No kept word inside: the whole hole, however short,
    even when the words around it are close; a short one is filled by a word of the other piece timed at its
    edge (fills). Words inside: the parts of it over HOLE_PAUSE without any."""
    out = []
    for a, b in _union(holes, 0):
        inside = [(s, e) for s, e in kept if s < b and e > a]
        if b - a <= HOLE_PAUSE and any(a - HOLE_EDGE <= t <= b + HOLE_EDGE for t in fills):
            continue
        if not inside:
            out.append((a, b))
        else:
            out += [(x, y) for x, y in _uncovered([(a, b)], inside, HOLE_PAUSE) if y - x > HOLE_PAUSE]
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
        and written over (atomically). Nothing is deleted. A piece measured as silent (quiet()) is done:
        it has no words to hear."""
        data = self.load(i)
        return bool(data.get("words")) or data.get("silent") is True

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
        data = {"piece": p, "words": words, "loops": []}
        if not words and quiet(current):
            data["silent"] = True
        elif not words:
            # sound but no words (#246): never merged as if nobody spoke. Try again from other starts; if
            # still nothing, the whole piece is one marker (it may be music or a room before the meeting).
            data["words"] = _retry_empty(wav, total, p, transcribe, os.path.join(store.dir, "retry.wav"), log)
            data["empty"] = all(w.get("gap") for w in data["words"])
        else:
            data["words"], data["loops"] = _retry_loops(wav, total, p, words, transcribe,
                                                        os.path.join(store.dir, "retry.wav"), log)
        words, loops = data["words"], data["loops"]
        store.save(p["i"], data)
        log(f"piece {p['i'] + 1}/{len(pp)} done ({p['start']:.0f}-{p['end']:.0f} s, {len(words)} words"
            + (f", {len(loops)} loop(s), {sum(1 for x in loops if x['fixed'])} fixed" if loops else "") + ")")
    saved = [store.load(p["i"]) for p in pp]
    words = merge(pp, [d["words"] for d in saved])
    fixed = sum(1 for d in saved for x in d.get("loops", []) if x["fixed"])
    left = sum(len(find_loops(sorted(d["words"], key=lambda w: w["s"]))) for d in saved)
    return words, {"count": len(pp), "silent": sum(1 for d in saved if d.get("silent")),
                   "empty": sum(1 for d in saved if d.get("empty")), "piece_seconds": piece, "overlap_seconds": overlap,
                   "reused": reused, "folder": os.path.relpath(store.dir, os.path.dirname(workdir)),
                   "loops": {"found": fixed + left, "fixed": fixed,
                             "gaps": sum(1 for w in words if w.get("gap"))}}


def _retry_empty(wav, total, p, transcribe, scratch, log):
    """Words for a piece with sound that came out with none: heard again from RETRY_SHIFTS seconds
    earlier (at the start of the audio, after that much added silence, so nothing is skipped). Nothing from any try: one GAP_WORD over the piece."""
    for shift in RETRY_SHIFTS:
        a = p["start"] - shift
        cut(wav, max(0.0, a), p["end"], scratch, pad=max(0.0, -a))
        got = [dict(w, s=round(w["s"] + a - p["start"], 3), e=round(w["e"] + a - p["start"], 3))
               for w in transcribe(scratch)]
        end = round(p["end"] - p["start"], 3)
        got = [dict(w, s=max(0.0, w["s"]), e=min(end, w["e"])) for w in got if 0 <= _mid(w) <= end]
        if got:
            log(f"piece {p['i'] + 1}: no words at first, {len(got)} on a retry")
            return got
    log(f"piece {p['i'] + 1}: sound but no words after retries; marked {GAP_WORD}")
    return [_gap_word(0.0, round(p["end"] - p["start"], 3))]


def _echo(w, kept):
    """True if a retry's word is another form of a kept word next to it ("programs" / "program")."""
    a, b = sorted((_norm(w["w"]), _norm(kept["w"])), key=len)
    return len(a) >= 4 and b.startswith(a) and len(b) - len(a) <= 2 and abs(_mid(w) - _mid(kept)) <= MATCH_SECONDS


def _retry_loops(wav, total, p, words, transcribe, scratch, log):
    """Transcribe every loop in a fresh piece again from RETRY_SHIFTS seconds earlier (Whisper's first
    window then starts elsewhere). A retry is used only when it hears words in the loop's time and has
    no loop touching it (checked on the whole retry, not just that stretch), and brings at least one word
    that is not a copy of a word around the loop; time in the loop it leaves empty gets a GAP_WORD. Only
    the loop's own words are replaced; retry words that pair with the words kept around it are left out, so nothing comes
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
            end = round(p["end"] - p["start"], 3)
            new = [dict(w, s=max(0.0, w["s"]), e=min(end, w["e"])) for w in got if ls <= _mid(w) <= le]
            if not new or any(x < le + LOOP_GAP and y > ls - LOOP_GAP for x, y in bad):
                continue
            kept = [w for k, w in enumerate(words) if k not in junk]
            near = [w for w in kept if ls - MATCH_SECONDS <= _mid(w) <= le + MATCH_SECONDS]
            paired = {j for _, j in _align(near, new)}
            fresh = [w for j, w in enumerate(new) if j not in paired and not any(_echo(w, k) for k in near)]
            if all(any(_norm(w["w"]) == _norm(k["w"]) for k in near) for w in fresh):
                continue                            # only copies of the words around the loop: no replacement
            old = [(words[k]["s"], words[k]["e"]) for k in junk]
            words = kept + fresh
            holes = _uncovered(old, [(w["s"], w["e"]) for w in words], HOLE_PAUSE)
            words = sorted(words + [_gap_word(x, y) for x, y in holes], key=lambda w: w["s"])
            fixed = shift
            break
        record.append({"s": round(p["start"] + ls, 3), "e": round(p["start"] + le, 3), "fixed": fixed})
        log(f"loop at {p['start'] + ls:.0f}-{p['start'] + le:.0f} s: "
            + (f"fixed by a retry {fixed:g} s earlier" if fixed else "still a loop after retries"))
    return words, record
