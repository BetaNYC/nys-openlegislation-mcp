"""Variant of step 2: one voiceprint per spoken sentence (from the ASR words) instead of
per pyannote turn. Sentences rarely cross speakers, so fewer mixed windows.
Usage: embed_sentences.py <id> [emb]  -> out/<id>.<emb>sent.seg.json / .emb.npy

Memory: reads only each sentence's slice of the WAV, never the whole file, so a 10-hour hearing
needs no more than a short one (the whole file as float32 would be 2.3 GB). The working folder is
SENATE_DIARIZE_HOME (folders.py).

An "[unclear]" marker (a word with "gap") is not speech: it gets no voiceprint.
The .seg.json says what the two files belong to: npy_sha256 (the voiceprint file written with it),
asr_sha256 (the words file they were made from) and model_sha256 (the voice model). run_all.py uses them
again only while the first two still fit; name.py compares voiceprints only with others of the same model."""
import hashlib, io, json, os, sys, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import folders
folders.require(["SENATE_DIARIZE_HOME"])
import numpy as np, soundfile as sf, sherpa_onnx
import pieces
vid = sys.argv[1]; emb = sys.argv[2] if len(sys.argv) > 2 else "titanet"
H = folders.diarize_home()
EMB = {"titanet": "nemo_en_titanet_large.onnx", "wespeaker": "wespeaker_en_voxceleb_resnet34_LM.onnx",
       "eres2net": "3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx"}[emb]
audio = sf.SoundFile(f"{H}/work/{vid}.wav")
sr, n_frames = audio.samplerate, audio.frames


def piece(a, b):
    """Samples a..b seconds, the same as reading the whole file and taking x[int(a*sr):int(b*sr)]."""
    i, j = min(int(a * sr), n_frames), min(int(b * sr), n_frames)
    audio.seek(i)
    x = audio.read(j - i, dtype="float32", always_2d=False)
    return x if x.ndim == 1 else x.mean(axis=1)


asr = open(f"{H}/out/{vid}.asr.json", "rb").read()
W = json.loads(asr)["words"]
if not W:
    sys.exit(f"{vid}: no words, so no voices")
t0 = time.time()
# sentences: break at end punctuation, at pauses > 0.7 s, or at 12 s
sents, cur = [], []
for w in W:
    if w.get("gap"): continue
    if cur and (w["s"] - cur[-1]["e"] > 0.7 or w["e"] - cur[0]["s"] > 12): sents.append(cur); cur = []
    cur.append(w)
    if w["w"][-1:] in ".?!": sents.append(cur); cur = []
if cur: sents.append(cur)
ex = sherpa_onnx.SpeakerEmbeddingExtractor(sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=f"{H}/models/{EMB}", num_threads=4))
wins, vecs = [], []
for s in sents:
    a, b = s[0]["s"], s[-1]["e"]
    if b - a < 1.0:   # pad very short sentences to 1 s
        m = (a + b) / 2; a, b = max(0, m - 0.5), m + 0.5
    # one word can be longer than a sentence: never read more than 12 s of sound for one voiceprint (#246)
    st = ex.create_stream(); st.accept_waveform(sr, piece(a, min(b, a + 12))); st.input_finished()
    vecs.append(np.array(ex.compute(st), dtype=np.float32)); wins.append([round(a, 2), round(b, 2), 0])
V = np.stack(vecs) if vecs else np.zeros((0, ex.dim), dtype=np.float32)      # nothing but markers: no voices
V /= np.linalg.norm(V, axis=1, keepdims=True)
buf = io.BytesIO(); np.save(buf, V)
seg = {"id": vid, "emb": emb + "sent", "audio_min": round(n_frames/sr/60, 1), "seg_seconds": 0,
       "total_seconds": round(time.time()-t0, 1), "sherpa_speakers": None,
       "npy_sha256": hashlib.sha256(buf.getvalue()).hexdigest(), "asr_sha256": hashlib.sha256(asr).hexdigest(),
       "model_sha256": pieces.file_sha256(f"{H}/models/{EMB}"), "windows": wins}
# each under a temp name. Stopped between the two, the .seg.json names a voiceprint file that is not there yet,
# so the old one is never taken for its pair.
for name, data in ((f"{H}/out/{vid}.{emb}sent.seg.json", json.dumps(seg).encode()),
                   (f"{H}/out/{vid}.{emb}sent.emb.npy", buf.getvalue())):
    with open(name + ".part", "wb") as f:
        f.write(data)
    os.replace(name + ".part", name)
print(vid, emb, "sentences", len(wins), "sec", round(time.time()-t0, 1))
