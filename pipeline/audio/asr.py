"""Step 1: local transcript with word timestamps (mlx-whisper, Apple Silicon GPU).
Usage: asr.py <video_id> [calendar year] [--src PATH] [--chamber senate|assembly]   -> out/<id>.asr.json

calendar year  the folder under SENATE_AUDIO_ROOT holding <id>.m4a. Without it, asr.py looks in
           every year folder and stops with an error if the video is in none or in more than one.
--src      audio file to read (default: <SENATE_AUDIO_ROOT>/<year>/<id>.m4a, a Senate YouTube download)
--chamber  picks Whisper's prompt: the words it should expect (default: senate)
Folders: SENATE_AUDIO_ROOT (default ~/senate-audio), SENATE_DIARIZE_HOME (default ~/senate-diarize).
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


def main(argv):
    args, opts = [], {}
    it = iter(argv)
    for a in it:
        if a in ("--src", "--chamber"):
            opts[a[2:]] = next(it)
        else:
            args.append(a)
    if not args:
        raise SystemExit(__doc__)
    vid = args[0]
    year = args[1] if len(args) > 1 else None
    home = os.path.expanduser("~")
    audio_root = os.environ.get("SENATE_AUDIO_ROOT") or f"{home}/senate-audio"
    diar = os.environ.get("SENATE_DIARIZE_HOME") or f"{home}/senate-diarize"
    src = opts.get("src") or audio_path(vid, year, audio_root)
    chamber = opts.get("chamber", "senate")
    if chamber == "assembly":
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        from assembly import PROMPT
    else:
        PROMPT = SENATE_PROMPT
    import mlx_whisper
    wav = f"{diar}/work/{vid}.wav"
    out = f"{diar}/out/{vid}.asr.json"
    if not os.path.exists(wav):
        subprocess.run(["ffmpeg", "-nostdin", "-loglevel", "error", "-i", src, "-ac", "1", "-ar", "16000", wav], check=True)
    t0 = time.time()
    r = mlx_whisper.transcribe(
        wav,
        path_or_hf_repo="mlx-community/whisper-large-v3-turbo",
        word_timestamps=True,
        condition_on_previous_text=False,   # avoids long repetition loops in 3-9 h files
        language="en",
        initial_prompt=PROMPT,
    )
    words = [{"s": w["start"], "e": w["end"], "w": w["word"].strip(), "p": round(w.get("probability", 0), 3)}
             for seg in r["segments"] for w in seg.get("words", [])]
    # written to a temporary name first: a step killed mid-write must not leave half a file
    with open(out + ".tmp", "w") as f:
        json.dump({"id": vid, "chamber": chamber, "source": os.path.basename(src),
                   "asr_seconds": round(time.time() - t0, 1), "model": "whisper-large-v3-turbo (mlx)",
                   "words": words}, f)
    os.replace(out + ".tmp", out)
    print(vid, "words", len(words), "asr_s", round(time.time() - t0, 1))


if __name__ == "__main__":
    main(sys.argv[1:])
