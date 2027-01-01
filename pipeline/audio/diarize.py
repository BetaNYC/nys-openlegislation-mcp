"""Step 2: local speaker segmentation + per-window speaker embeddings (sherpa-onnx).
Pyannote segmentation-3.0 (ONNX, MIT) finds speech turns; an embedding model makes a
voiceprint for each <=8 s window. Clustering is done later (name.py) so it can be tuned.
Usage: diarize.py <video_id> [emb=titanet|wespeaker|eres2net]
"""
import json, os, sys, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import folders
folders.require(["SENATE_DIARIZE_HOME"])
import numpy as np, soundfile as sf, sherpa_onnx
import pieces

vid = sys.argv[1]; emb = sys.argv[2] if len(sys.argv) > 2 else "titanet"
H = folders.diarize_home()
EMB = {"titanet": "nemo_en_titanet_large.onnx", "wespeaker": "wespeaker_en_voxceleb_resnet34_LM.onnx",
       "eres2net": "3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx"}[emb]
samples, sr = sf.read(f"{H}/work/{vid}.wav", dtype="float32"); assert sr == 16000
t0 = time.time()
cfg = sherpa_onnx.OfflineSpeakerDiarizationConfig(
    segmentation=sherpa_onnx.OfflineSpeakerSegmentationModelConfig(
        pyannote=sherpa_onnx.OfflineSpeakerSegmentationPyannoteModelConfig(
            model=f"{H}/models/sherpa-onnx-pyannote-segmentation-3-0/model.onnx"), num_threads=4),
    embedding=sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=f"{H}/models/{EMB}", num_threads=4),
    clustering=sherpa_onnx.FastClusteringConfig(num_clusters=-1, threshold=0.5),
    min_duration_on=0.3, min_duration_off=0.5)
assert cfg.validate()
sd = sherpa_onnx.OfflineSpeakerDiarization(cfg)
segs = sd.process(samples).sort_by_start_time()
t_seg = time.time() - t0
# windows: split each turn into <=8 s pieces, keep pieces >=1.0 s, embed each
ex = sherpa_onnx.SpeakerEmbeddingExtractor(sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=f"{H}/models/{EMB}", num_threads=4))
wins, vecs = [], []
for s in segs:
    a = s.start
    while a < s.end - 0.99:
        b = min(s.end, a + 8.0)
        if s.end - b < 1.0: b = s.end
        st = ex.create_stream(); st.accept_waveform(sr, samples[int(a*sr):int(b*sr)]); st.input_finished()
        vecs.append(np.array(ex.compute(st), dtype=np.float32)); wins.append([round(a, 2), round(b, 2), s.speaker])
        a = b
V = np.stack(vecs); V /= np.linalg.norm(V, axis=1, keepdims=True)
np.save(f"{H}/out/{vid}.{emb}.emb.npy", V)
json.dump({"id": vid, "emb": emb, "model_sha256": pieces.file_sha256(f"{H}/models/{EMB}"),
           "npy_sha256": pieces.file_sha256(f"{H}/out/{vid}.{emb}.emb.npy"), "audio_min": round(len(samples)/sr/60, 1), "seg_seconds": round(t_seg, 1),
           "total_seconds": round(time.time()-t0, 1),
           "sherpa_turns": [[round(s.start, 2), round(s.end, 2), s.speaker] for s in segs],
           "sherpa_speakers": len({s.speaker for s in segs}), "windows": wins},
          open(f"{H}/out/{vid}.{emb}.seg.json", "w"))
print(vid, emb, "turns", len(segs), "sherpa_speakers", len({s.speaker for s in segs}), "windows", len(wins), "sec", round(time.time()-t0, 1))
