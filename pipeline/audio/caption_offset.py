"""How far an Assembly clip's Granicus captions sit from its audio, and whether the gap drifts.

Granicus captions look like live captions: upper case, typed during the session, a few seconds
behind the speaker, and sometimes with a cue that ends before it starts. Before captions can be
compared with our transcripts (to grade Whisper, or to find dictionary candidates), we need the
offset: caption time minus the time the words were spoken.

Usage:
  caption_offset.py [--minutes 4] <clip_dir> [<clip_dir> ...]   -> out/offsets/<clip>.json + a line each

How it works:
  1. Two windows of audio (default 4 minutes each), at 15% and 85% of the clip, are transcribed
     with Whisper (word times).
  2. The captions' words get times too: each cue's words are spread evenly across the cue.
  3. The two word lists are lined up (difflib). Only runs of at least 3 matching words count, so
     stray matches of small words never pair unrelated places.
  4. For each matched word: caption time minus audio time. The window's offset is the median; the
     spread is the median distance from it.
  5. Drift is the late window's offset minus the early one's. Little drift means one number fixes
     the whole clip; a large drift means the clip needs offsets piece by piece, or is skipped.
"""
from __future__ import annotations

import difflib
import json
import os
import re
import statistics
import subprocess
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import folders
H = folders.diarize_home()
CUE = re.compile(r"(\d+):(\d\d):(\d\d)\.(\d+)\s*-->\s*(\d+):(\d\d):(\d\d)\.(\d+)")


def norm(w: str) -> str:
    return re.sub(r"[^a-z0-9']", "", w.lower()).strip("'")


def secs(h, m, s, ms) -> float:
    return int(h) * 3600 + int(m) * 60 + int(s) + int(ms) / 10 ** len(ms)


def caption_words(vtt_text: str):
    """[(time, word)] from WebVTT text, each cue's words spread evenly across the cue."""
    out, cue, lines = [], None, []

    def flush():
        if cue is None:
            return
        words = [n for n in (norm(w) for w in " ".join(lines).split()) if n]
        a, b = cue
        b = max(b, a + 0.3 * max(1, len(words)))   # some cues end before they start
        for i, w in enumerate(words):
            out.append((a + (b - a) * i / max(1, len(words)), w))

    for line in vtt_text.splitlines():
        m = CUE.search(line)
        if m:
            flush()
            g = m.groups()
            cue, lines = (secs(*g[:4]), secs(*g[4:])), []
        elif cue is not None and line.strip() and not line.strip().isdigit():
            lines.append(line)
    flush()
    return out


def matched_deltas(caps, heard, min_run=3):
    """caption time minus audio time for words in matching runs of at least min_run words.
    caps and heard: [(time, word)] lists."""
    a, b = [w for _, w in caps], [w for _, w in heard]
    sm = difflib.SequenceMatcher(None, a, b, autojunk=False)
    deltas = []
    for blk in sm.get_matching_blocks():
        if blk.size >= min_run:
            for k in range(blk.size):
                deltas.append(caps[blk.a + k][0] - heard[blk.b + k][0])
    return deltas


def summarize(deltas):
    if not deltas:
        return {"matched": 0}
    med = statistics.median(deltas)
    return {"matched": len(deltas), "offset_s": round(med, 2),
            "spread_s": round(statistics.median(abs(d - med) for d in deltas), 2)}


def duration(path: str) -> float:
    r = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path],
                       capture_output=True, text=True, check=True)
    return float(r.stdout.strip())


def heard_words(audio: str, start: float, length: float):
    """[(time in the clip, word)] for one window, transcribed by Whisper."""
    import mlx_whisper
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from assembly import PROMPT
    with tempfile.TemporaryDirectory() as td:
        wav = os.path.join(td, "w.wav")
        subprocess.run(["ffmpeg", "-nostdin", "-loglevel", "error", "-ss", str(start), "-t", str(length),
                        "-i", audio, "-ac", "1", "-ar", "16000", wav], check=True)
        r = mlx_whisper.transcribe(wav, path_or_hf_repo="mlx-community/whisper-large-v3-turbo",
                                   word_timestamps=True, condition_on_previous_text=False,
                                   language="en", initial_prompt=PROMPT)
    return [(start + w["start"], n) for seg in r["segments"] for w in seg.get("words", [])
            if (n := norm(w["word"]))]


def check(clip_dir: str, minutes: float = 4):
    media = json.load(open(os.path.join(clip_dir, "media.json")))
    audio = os.path.join(clip_dir, "audio.mp3")
    caps = caption_words(open(os.path.join(clip_dir, "captions.vtt"), errors="replace").read())
    total, length = duration(audio), minutes * 60
    res = {"clip_id": media.get("clip_id"), "kind": media.get("kind"), "date": media.get("date"),
           "audio_s": round(total, 1), "caption_words": len(caps), "windows": {}}
    for name, frac in (("early", 0.15), ("late", 0.85)):
        start = max(0.0, min(total * frac, total - length))
        lo, hi = start - 120, start + length + 120   # captions may lag or lead by up to 2 minutes
        win_caps = [(t, w) for t, w in caps if lo <= t <= hi]
        res["windows"][name] = {"start_s": round(start, 1)} | summarize(
            matched_deltas(win_caps, heard_words(audio, start, length)))
    e, l = res["windows"]["early"], res["windows"]["late"]
    if e.get("matched") and l.get("matched"):
        res["drift_s"] = round(l["offset_s"] - e["offset_s"], 2)
    return res


if __name__ == "__main__":
    folders.require(["SENATE_DIARIZE_HOME"])
    argv, minutes = sys.argv[1:], 4.0
    if argv[:1] == ["--minutes"]:
        minutes, argv = float(argv[1]), argv[2:]
    os.makedirs(f"{H}/out/offsets", exist_ok=True)
    for d in argv:
        try:
            r = check(d, minutes)
        except Exception as ex:   # one bad clip must not stop the sample
            print(json.dumps({"dir": d, "error": str(ex)[:300]}), flush=True)
            continue
        json.dump(r, open(f"{H}/out/offsets/c{r['clip_id']}.json", "w"), indent=1)
        print(json.dumps(r), flush=True)
