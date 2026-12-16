# Embedding regression test

This folder holds the test that picked the search model for semantic search (#129): 29
questions about Senate transcripts, each with its right passages labeled by hand, scored
against keyword search (BM25) and six embedding setups. The method and the full results are
in [`docs/model-evaluation-2026-12.md`](../../docs/model-evaluation-2026-12.md), Part 1.

None of this ships in the npm package. The root `package.json` `files` list leaves `eval/`
out, and the model library is a dependency of this folder only.

## Files

| File | What it is |
|---|---|
| `questions.json` | The 29 questions and their labeled passages (`<doc>#<n>` at the 480 cap) |
| `transcripts.json` | The 18 Senate transcripts the passages come from |
| `results-2026-12-13.txt` | The 2026-12-13 results table, the source of the doc's table |
| `fetch.mjs` | Pulls the transcripts from the Open Legislation API |
| `chunk.mjs` | Splits them at speaker turns and packs passages to a token cap |
| `embed.mjs` | Embeds passages and questions with one setup |
| `eval.mjs` | Scores every setup found, plus BM25, int8 vectors and BM25 + embedding (RRF) |
| `render.mjs` | Writes the doc's results table from a results file; `--check` fails on drift |
| `lib.mjs` | Paths, the setup list, and the scoring, with no dependency outside Node |

## When to rerun

Rerun the whole chain when any of these change: the embedding model, the ONNX file or its
dtype (fp32, q8), the transformers.js version, the chunker, or the questions. Commit the new
results as `results-YYYY-MM-DD.txt`, point `render.mjs` at it (`DEFAULTS.results`), run
`node eval/embeddings/render.mjs`, and update the doc's prose to match.

`npm test` at the repo root runs `render.mjs --check` and the scoring tests. It needs none of
the data below.

## How to rerun

Everything the run makes (raw transcripts, about 22 MB of passages, vectors, model files)
goes to `~/.cache/nys-embed-eval/`, never into the repo. Change that with `--dir` or
`NYS_EMBED_EVAL_DIR`; `--data`, `--vectors`, `--models` and `--questions` (or the matching
`NYS_EMBED_EVAL_*` variables) move one part.

```sh
cd eval/embeddings
npm ci                                  # transformers.js 3.8.x and onnxruntime, about 380 MB
NYS_LEGISLATION_API_KEY=… node fetch.mjs get   # the 18 transcripts, 1.2 s apart; skips ones it has
node chunk.mjs --cap 480                # -> data/passages-480.jsonl (3,785 passages)
node chunk.mjs --cap 1950               # optional, the longer-passage comparison
node embed.mjs --config gsr2-q8 --cap 480     # one per setup; see CONFIGS in lib.mjs
node eval.mjs --out results-$(date +%F).txt --pair gsr2-q8:gsr2-fp32
```

`embed.mjs --limit 5` embeds five passages for a quick check without a full run. On
office-mac (Apple M4) a full 480 run takes about 4 minutes for small R2 at int8 and about
22 minutes for R2 149M at fp32. The two caps and six setups together took about two hours.

### Checking a port or an upgrade against 2026-12-13

`eval.mjs` reads vectors, so it can rescore an old run without embedding anything. Pointed at
the 2026-12-13 passages and vectors, it prints a table byte for byte equal to
`results-2026-12-13.txt`:

```sh
node eval.mjs --data <old>/data --vectors <old>/out --json ~/.cache/nys-embed-eval/r.json | diff - results-2026-12-13.txt
```

## Things to know

**The chunker's cap counts speech only.** `chunk.mjs --cap 480` packs 480 tokens of speech,
then adds the label line ("Senate floor session, 2023-03-01"), so about 10% of passages (390
of 3,785) pass the model's 512-token limit and are cut. It stays that way here so the
2026-12-13 numbers reproduce. The MCP's own chunker should cap at about **490 tokens
including the label**, so nothing is cut.

**transformers.js drops the closing `[SEP]` token when it truncates.** IBM's Python tokenizer
ends a truncated passage with `[SEP]`; transformers.js 3.8.1 ends it with a word. Another
reason not to truncate at all.

**The shipped pairing is int8 questions, fp32 passages.** BetaNYC embeds passages once with
the fp32 file (`onnx/model.onnx`); each server downloads only the 55 MB int8 file
(`onnx/model_quantized.onnx`) to embed questions. `--pair gsr2-q8:gsr2-fp32` scores that
pairing: recall@10 0.568, MRR@10 0.807, level with fp32 on both sides. Same model, same ONNX
revision; only the dtype differs, on purpose.

**int8 passage vectors depend on the batch.** The q8 ONNX file quantizes activations per
batch, so the same passage embedded in a different batch gives a slightly different vector
(cosine about 0.992 between a batch of 5 and the original batches of 16). fp32 vectors and
single-question vectors match exactly. One more reason to embed passages at fp32.

**sentence-transformers loads Granite R2 at bfloat16 on CPU by default.** For a Python
parity check, force float32.
