# Senate video audio: download, transcribe, name the speakers

Report generated 2026-12-18. Last revised 2026-12-18.

A batch job that runs **outside** the MCP server. It downloads NY State Senate YouTube
audio, writes a local transcript with word times, groups the voices, and puts names on
them. The MCP server will only read its output (a later PR). Part of #153; this is the
groundwork for #155 step 2 (video times for each floor-transcript moment).

These are the working scripts as they ran on 2026-12-18, saved here so nothing is lost.
They still use fixed home-folder paths (`~/senate-audio`, `~/senate-diarize`) and are not
packaged or tested in CI yet. Nothing here is in the npm package.

## Why

BetaNYC is a nonprofit, and this is educational, non-commercial use of the Senate's public
proceedings. The official floor transcript has names but no video times. Committee
meetings have no transcript at all. Local transcription gives both.

## The steps

| Step | Script | What it does |
|---|---|---|
| 1. Download | `get_2025.sh`, `download_retry_v2.sh` | yt-dlp, audio only (`m4a`), one video at a time, random 5-10 min gap, stop at the first "confirm you're not a bot" and back off |
| 2. Words | `asr.py` | mlx-whisper `whisper-large-v3-turbo` on the Apple GPU, word timestamps |
| 3. Voiceprints | `embed_sentences.py` | one TitaNet voiceprint per spoken sentence (sherpa-onnx) |
| 4. Names | `name.py` | groups voices, then names them from (a) cues like "Thank you, Senator X", (b) the official floor transcript, aligned word by word, (c) a voiceprint library |
| Batch | `run_all.py` | runs 2-4 on every downloaded video: floor sessions first, newest first; uses the floor transcript when one exists for that date |
| Optional | `transcribe.sh` | sends audio to Deepgram Nova-3 (paid). Kept for rush jobs only; reads the key from a mode-600 header file, never the command line |
| Kept for comparison | `diarize.py` | pyannote-segmentation variant; not used |

No Hugging Face token is needed. pyannote's models are gated; this stack avoids them.
Licenses: mlx-whisper (MIT), sherpa-onnx (Apache-2.0), TitaNet (CC-BY-4.0, credit NVIDIA).

## Results on three test videos (2026-12-18)

| Test | Local | Deepgram |
|---|---|---|
| Floor session 05/28, 4.4 h, not tuned on: speech with a name | 83% | no names |
| Same: named speech that was right (vs. official transcript) | 96% | - |
| Same: voice groups that are one real person | 97% | 93.5% |
| Judiciary committee 06/03: main voices named | 25 of 40 | - |

- Our words line up with the stenographer's text at about 98%, so every page:line of a
  floor transcript gets a video time with no captions and no YouTube key.
- Speed on an Apple M4 (24 GB): about 6 minutes per hour of audio.
- Guest names (nominees, witnesses) come from Whisper's spelling. Check them against the
  committee agenda before showing them anywhere.

## Output

Per video: `out/<id>.asr.json` (words), `out/<id>.titanetsent.*` (voiceprints),
`out/<id>.named.thr0.6.json` (named speaker turns). Planned table for the MCP:
`video_turns(video_id, start_s, end_s, name, name_source, confidence, text)`.

## Open decisions

- May guest names appear in MCP results, or only senators?
- Paths, packaging and tests before this becomes a scheduled job.
