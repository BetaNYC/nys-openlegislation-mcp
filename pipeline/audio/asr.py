"""Step 1: local transcript with word timestamps (mlx-whisper, Apple Silicon GPU).
Usage: asr.py <video_id> [year] [--src PATH] [--chamber senate|assembly]   -> out/<id>.asr.json

--src      audio file to read (default: <SENATE_AUDIO_ROOT>/<year>/<id>.m4a, a Senate YouTube download)
Folders: SENATE_AUDIO_ROOT and SENATE_DIARIZE_HOME (folders.py).
--chamber  picks Whisper's prompt: the words it should expect (default: senate)
"""
import json, os, subprocess, sys, time

args, opts = [], {}
it = iter(sys.argv[1:])
for a in it:
    if a in ("--src", "--chamber"):
        opts[a[2:]] = next(it)
    else:
        args.append(a)
vid = args[0]; year = args[1] if len(args) > 1 else "2026"
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import folders
folders.require()
src = opts.get("src") or os.path.join(folders.audio_root(), year, f"{vid}.m4a")
diar = folders.diarize_home()
chamber = opts.get("chamber", "senate")
SENATE_PROMPT = ("New York State Senate. Senator Gianaris, Senator Krueger, Senator Stewart-Cousins, "
                 "Senator Ortt, Senator Hoylman-Sigal, Senator Skoufis, Senator Martins. Acting President. "
                 "The Secretary will read.")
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
json.dump({"id": vid, "chamber": chamber, "source": os.path.basename(src), "asr_seconds": round(time.time() - t0, 1), "model": "whisper-large-v3-turbo (mlx)",
           "words": words}, open(out, "w"))
print(vid, "words", len(words), "asr_s", round(time.time() - t0, 1))
