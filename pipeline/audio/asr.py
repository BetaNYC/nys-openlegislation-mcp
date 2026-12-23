"""Step 1: local transcript with word timestamps (mlx-whisper, Apple Silicon GPU).
Usage: asr.py <video_id> [year]   -> out/<id>.asr.json
"""
import json, os, subprocess, sys, time
import mlx_whisper

vid = sys.argv[1]; year = sys.argv[2] if len(sys.argv) > 2 else "2026"
home = os.path.expanduser("~")
src = f"{home}/senate-audio/{year}/{vid}.m4a"
wav = f"{home}/senate-diarize/work/{vid}.wav"
out = f"{home}/senate-diarize/out/{vid}.asr.json"
if not os.path.exists(wav):
    subprocess.run(["ffmpeg", "-nostdin", "-loglevel", "error", "-i", src, "-ac", "1", "-ar", "16000", wav], check=True)
t0 = time.time()
r = mlx_whisper.transcribe(
    wav,
    path_or_hf_repo="mlx-community/whisper-large-v3-turbo",
    word_timestamps=True,
    condition_on_previous_text=False,   # avoids long repetition loops in 3-9 h files
    language="en",
    initial_prompt="New York State Senate. Senator Gianaris, Senator Krueger, Senator Stewart-Cousins, Senator Ortt, Senator Hoylman-Sigal, Senator Skoufis, Senator Martins. Acting President. The Secretary will read.",
)
words = [{"s": w["start"], "e": w["end"], "w": w["word"].strip(), "p": round(w.get("probability", 0), 3)}
         for seg in r["segments"] for w in seg.get("words", [])]
json.dump({"id": vid, "asr_seconds": round(time.time() - t0, 1), "model": "whisper-large-v3-turbo (mlx)",
           "words": words}, open(out, "w"))
print(vid, "words", len(words), "asr_s", round(time.time() - t0, 1))
