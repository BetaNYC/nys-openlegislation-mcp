"""Step 1: local transcript with word timestamps (mlx-whisper, Apple Silicon GPU).
Usage: asr.py <video_id> [calendar year] [--src PATH] [--chamber senate|assembly] [--convert-only]   -> out/<id>.asr.json

calendar year  the folder under SENATE_AUDIO_ROOT holding <id>.m4a. Without it, asr.py looks in
           every year folder and stops with an error if the video is in none or in more than one.
--src      audio file to read (default: <SENATE_AUDIO_ROOT>/<year>/<id>.m4a, a Senate YouTube download)
--convert-only  only make work/<id>.wav again, for a later step; no words
--chamber  picks Whisper's prompt: the words it should expect (default: senate)
Folders: SENATE_AUDIO_ROOT and SENATE_DIARIZE_HOME (folders.py); work/ and out/ are under
SENATE_DIARIZE_HOME.

LONG_AUDIO=pieces: audio longer than one piece (PIECE_MINUTES, default 30) is cut into pieces with
some overlap (OVERLAP_SECONDS, default 30) and transcribed piece by piece, so memory stays the same
for a 10-hour hearing as for a 30-minute one. Times stay absolute. A failed run resumes at the first
unfinished piece. The output then has a `pieces` field. See pieces.py.

The converted sound (work/<id>.wav) is used again only for the very file it was made from:
work/<id>.wav.json records that file's content hash. Another file under the same id is converted and
transcribed anew, and so is a WAV with no record. No sound file, or one that changes while it is
converted (still being copied): stop, and nothing is kept from it. Only a run by hand without --src may use
a WAV whose sound file is gone; its output then names none. The output names its
source file the same way (source_sha256, source_bytes, source_mtime_ns), and its length (source_seconds).

MLX_CACHE_GB: cap on MLX's cache of freed GPU buffers (default 0, no cache). It is emptied after
every Whisper pass, so GPU memory stays near the model plus one piece (#222).
"""
import glob
import json
import os
import subprocess
import sys
import time

SENATE_PROMPT = ("New York State Senate. Senator Gianaris, Senator Krueger, Senator Stewart-Cousins, "
                 "Senator Ortt, Senator Hoylman-Sigal, Senator Skoufis, Senator Martins. Acting President. "
                 "The Secretary will read.")


def audio_path(vid, year, root):
    """Where a Senate video's audio is. No year: find it; never assume one."""
    if year:
        return os.path.join(root, str(year), f"{vid}.m4a")
    found = sorted(glob.glob(os.path.join(glob.escape(root), "[12][0-9][0-9][0-9]", glob.escape(vid) + ".m4a")))
    if len(found) != 1:
        raise SystemExit(f"asr.py: {vid}.m4a is in {len(found) or 'no'} year folders under {root}; give the year")
    return found[0]


def source_record(src):
    """Which sound file this is: its content decides; size and time only save reading it again."""
    import pieces
    st = os.stat(src)
    return {"source_sha256": pieces.file_sha256(src), "source_bytes": st.st_size, "source_mtime_ns": st.st_mtime_ns}


def wav_made_from(wav, source):
    """True if this WAV is the one its record speaks of, made from this source."""
    try:
        with open(wav + ".json") as f:
            rec = json.load(f)
        st = os.stat(wav)
        return rec["source_sha256"] == source["source_sha256"] and rec["wav"] == [st.st_size, st.st_mtime_ns]
    except (OSError, ValueError, TypeError, KeyError):
        return False


def convert(src, wav, source):
    # written under a temp name: a half-written WAV left by a crash would look finished next time
    subprocess.run(["ffmpeg", "-nostdin", "-y", "-loglevel", "error", "-i", src, "-ac", "1", "-ar", "16000",
                    "-f", "wav", wav + ".part"], check=True)
    now = os.stat(src)
    if (now.st_size, now.st_mtime_ns) != (source["source_bytes"], source["source_mtime_ns"]):
        raise SystemExit(f"asr.py: {src} changed while it was converted (still being copied?); try again later")
    os.replace(wav + ".part", wav)
    st = os.stat(wav)
    with open(wav + ".json.part", "w") as f:
        json.dump({**source, "wav": [st.st_size, st.st_mtime_ns]}, f)
    os.replace(wav + ".json.part", wav + ".json")


def limit_gpu_cache(env=None):
    """#222: MLX keeps freed GPU (Metal) buffers in a cache that grows to many GB and that RSS does not
    show: an 8.4-hour hearing in pieces peaked at 12.4 GB. Cap the cache at MLX_CACHE_GB (default 0:
    no cache; measured on one 30-minute piece, 8.6 GB -> 2.8 GB for about 8% more time, same words).
    Returns the function that empties the cache, called after every Whisper pass. Older MLX versions
    keep both under mx.metal."""
    import mlx.core as mx
    env = os.environ if env is None else env
    gb = float(env.get("MLX_CACHE_GB") or 0)
    (getattr(mx, "set_cache_limit", None) or mx.metal.set_cache_limit)(int(gb * (1 << 30)))
    return getattr(mx, "clear_cache", None) or mx.metal.clear_cache


def main(argv):
    args, opts = [], {}
    it = iter(argv)
    for a in it:
        if a in ("--src", "--chamber"):
            opts[a[2:]] = next(it)
        elif a == "--convert-only":                 # make work/<id>.wav again for a later step, no words
            opts[a[2:]] = True
        else:
            args.append(a)
    if not args:
        raise SystemExit(__doc__)
    vid = args[0]
    year = args[1] if len(args) > 1 else None
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import folders
    folders.require()
    import pieces
    audio_root = folders.audio_root()
    diar = folders.diarize_home()
    src = opts.get("src") or audio_path(vid, year, audio_root)
    chamber = opts.get("chamber", "senate")
    if chamber == "assembly":
        from assembly import PROMPT
    else:
        PROMPT = SENATE_PROMPT
    wav = f"{diar}/work/{vid}.wav"
    out = f"{diar}/out/{vid}.asr.json"
    source = {}
    if "src" in opts or os.path.exists(src) or not os.path.exists(wav):
        if not (os.path.isfile(src) and os.path.getsize(src)):
            raise SystemExit(f"asr.py: no sound in {src} (missing or empty; is its disk there?)")
        source = source_record(src)
        if not wav_made_from(wav, source):
            convert(src, wav, source)
        source["source_seconds"] = round(pieces.wav_seconds(wav), 1)
    if "convert-only" in opts:
        return
    import mlx_whisper
    clear_gpu_cache = limit_gpu_cache()

    def whisper_words(path):
        try:
            r = mlx_whisper.transcribe(
                path,
                path_or_hf_repo="mlx-community/whisper-large-v3-turbo",
                word_timestamps=True,
                condition_on_previous_text=False,   # avoids long repetition loops in 3-9 h files
                language="en",
                initial_prompt=PROMPT,
            )
        finally:
            clear_gpu_cache()                   # hand freed GPU buffers back before the next piece
        return [{"s": w["start"], "e": w["end"], "w": w["word"].strip(), "p": round(w.get("probability", 0), 3)}
                for seg in r["segments"] for w in seg.get("words", [])]

    t0 = time.time()
    extra = {}
    if pieces.enabled() and pieces.need_pieces(pieces.wav_seconds(wav)):
        words, extra["pieces"] = pieces.transcribe_in_pieces(wav, f"{diar}/work/{vid}.pieces", whisper_words,
                                                              log=lambda m: print(vid, m, flush=True))
    else:
        words = whisper_words(wav)
    # written to a temporary name first: a step killed mid-write must not leave half a file
    row = {"id": vid, "chamber": chamber, "source": os.path.basename(src), **source, "asr_seconds": round(time.time() - t0, 1),
           "model": "whisper-large-v3-turbo (mlx)"} | extra | {"words": words}
    with open(out + ".tmp", "w") as f:
        json.dump(row, f)
    os.replace(out + ".tmp", out)
    print(vid, "words", len(words), "asr_s", round(time.time() - t0, 1))


if __name__ == "__main__":
    main(sys.argv[1:])
