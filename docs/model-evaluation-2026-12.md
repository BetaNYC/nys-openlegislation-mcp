# Model evaluation, December 2026: search and speech models for legislative records

Report generated 2026-12-16. Data current as of 2026-12-13 (search test) and 2026-12-16
(known moments). Last revised 2026-12-16.

This document tests the models that sit **under** an answer: the model that finds the right
passage in a transcript, and the model that turns hearing audio into text. It is a companion
to Nathan Storey's
[Model evaluation, November 2026](https://github.com/npstorey/civic-ai-tools-website/blob/main/docs/model-evaluation-2026-11.md),
which tests the models that **write** the answer (Claude and three open-weight models) on
City open-data questions. His asks "which model should answer?"; this one asks "which model
should find the evidence, and how good is the evidence?" We borrow his method where we can
and say where we have not yet.

Issues: semantic search #129 (epic #147); the civic media epic #153 (speech-to-text #162, bake-off scripts #163).

## The short version

- **Search: IBM's `granite-embedding-small-english-r2` is good enough to ship.** On 29 real
  questions about Senate transcripts it scored level with a popular model trained on data we
  avoid (`BAAI/bge-small-en-v1.5`, trained on MS MARCO). The gap is inside the noise.
- **It runs on a laptop.** About 3 ms per question on CPU, a 55 MB download, no key.
- **Keyword search stays beside it.** Keyword search found something for 27 of 29 questions
  but put the right passage first less often (MRR 0.691 against 0.807).
- **Known moments: a first gold set of 7 bill moments** in Senate video (3 bills, committee
  and floor), each checked by a person. A tool that finds bill moments should find them.
- **Not yet done:** a second, blind labeler; a bigger question set with Assembly questions;
  and the speech-to-text comparison below. The Part 1 results table is now rendered from
  its results file, with a check.

## Part 1: finding the passage (embeddings)

### Why the training data matters

Nathan's evaluation reads each provider's terms, because a provider decides what happens to
a question. For an embedding model the matching question is what it was trained on. We used
two standards (from the 2026-12-13 scan of about 800 models, #129):

- **A, strict:** all training data public and openly licensed. **No small embedding model
  meets this today.**
- **B, practical:** data licensed for this use, a documented clearance process, and no
  MS MARCO or other non-commercial data. Granite small R2 meets B.

Stated caveats: IBM's R2 paper ([arXiv 2508.21085](https://arxiv.org/abs/2508.21085)) lists
BookCorpus in pretraining, collected without asking its authors, and some IBM-internal data
can't be checked. The ONNX build we run is community-made; we checked it against IBM's
weights (below). Public copy says "trained without non-commercial data, under IBM's
documented data-clearance process," never "ethically trained."

### What was run (2026-12-13)

- **Data:** 18 Senate transcripts from the Open Legislation API, 2023 to 2026: 12 floor
  sessions and 6 joint budget hearings. Split at each speaker turn and packed to about 480
  tokens: 3,785 passages.
- **Questions:** 29, of the kind a reporter or resident asks. 20 share no key term with the
  answer ("marijuana regulators" when the transcript says "Cannabis Control Board").
  [`eval/embeddings/questions.json`](../eval/embeddings/questions.json) holds them with their
  labeled passages.
- **Labels:** one labeler, two rounds: a keyword hunt, then a check of the top results of
  five systems for answers the first round missed.
- **Runtime:** transformers.js 3.8.1, CPU only, Apple M4 (office-mac).
- **Measures:** recall@10 (share of right passages in the top 10), MRR@10 (1 divided by the
  rank of the first right passage), and questions with any hit in the top 10.

### Results (passages of about 512 tokens)

From [`eval/embeddings/results-2026-12-13.txt`](../eval/embeddings/results-2026-12-13.txt),
rendered by `node eval/embeddings/render.mjs`; `--check` fails when this table and the file
differ. How to rerun the test: [`eval/embeddings/README.md`](../eval/embeddings/README.md).

<!-- table:embeddings-480 -->
| Setup | Recall@10 | MRR@10 | Questions with a hit | Index s per 1,000 passages | Question ms | Download |
|---|---|---|---|---|---|---|
| Keyword search (BM25) | 0.519 | 0.691 | 27 / 29 | n/a | n/a | none |
| Granite small R2, int8 | 0.533 | 0.807 | 26 / 29 | 57 | 2.9 | 55 MB |
| Granite small R2, fp32 | 0.567 | 0.816 | 28 / 29 | 109 | 5.8 | 197 MB |
| Granite 30M, fp32 | 0.542 | 0.779 | 28 / 29 | 41 | 2.3 | 123 MB |
| Granite R2 149M, int8 | 0.484 | 0.754 | 25 / 29 | 173 | 8.1 | 161 MB |
| Granite R2 149M, fp32 | 0.581 | 0.856 | 27 / 29 | 340 | 19.8 | 607 MB |
| Yardstick: BGE small v1.5 (MS MARCO), fp32 | 0.527 | 0.794 | 25 / 29 | 79 | 6.7 | 134 MB |
<!-- /table:embeddings-480 -->

Granite small R2 fp32 minus BGE: +0.040 recall (95% range −0.045 to +0.119), +0.022 MRR
(−0.069 to +0.126). Every range crosses zero. With 29 questions, a difference under about
0.08 can't be seen either way. Longer passages (about 2,000 tokens) ranked worse and cost
more; we stay at about 512.

**The community ONNX matches IBM's weights:** cosine 0.9989 or higher on 20 passages at full
precision; the int8 file averages 0.989.

### Plan that follows

Embed passages once with the fp32 file and ship int8 vectors; each server downloads only the
int8 file to embed questions. Full detail is on #129.

## Part 2: knowing the moment (gold set)

[`eval/moments/known-moments.json`](../eval/moments/known-moments.json) lists 7 moments where
a bill was read, debated or voted on in Senate video, each checked by a person on 2026-12-16:

- S8646A (Election Officer Protection Act): the Elections Committee, the floor "laid aside"
  reading, and the floor debate (pages 88 to 126, passed 40 to 19).
- S10642 (Responsible Data Center Development Act), debated as its same-as A11560: the
  "laid aside" reading and the floor debate (pages 7877 to 7977, passed 44 to 16).
- S6995 (Vote by Mail): two Elections Committee meetings.

It also lists two **known misses**: the Rules Committee calls bills by calendar number only,
so a bill number is never spoken there. A tool should say so, not guess.

This set is small on purpose. It grows each time a person checks a new moment.

## Part 3: turning audio into text (planned)

Committee videos have no captions. Floor videos do, and the Senate builds them from its
stenographer's record, which makes them an answer key: run a speech-to-text engine on the
same floor video and every difference is either the engine's mistake or a caption timing
quirk.

**Engines to compare:**

| Engine | Where it runs | Note |
|---|---|---|
| Whisper large-v3-turbo (MLX) | home-hearth (Apple M4, 24 GB) | in use for committee videos today |
| Deepgram Nova-3 | Deepgram's servers, sent from betanyc-hub | BetaNYC already uses it for Council hearings, with keyterm lists |
| Parakeet, through FluidAudio (the engine under FluidVoice) | an Apple-chip Mac | not yet tried for batch files |

**Measures:** word error rate against the Senate captions, error rate on proper names
(members, agencies, bill titles) and on bill numbers in particular, minutes of audio per
minute of work, and cost. A bill number heard wrong is a moment missed, so that rate matters
most here.

**What it feeds:** every repeated mistake ("heard X, the record says Y") becomes a candidate
row for the civic dictionary in
[BetaNYC/hearings-transcripts](https://github.com/BetaNYC/hearings-transcripts). A person
checks each one before it is added. First example: Whisper heard a senator's name as
"Sucins" in the 2026-01-12 Elections Committee.

## What we borrow from the November evaluation next

1. **A second, blind labeler**, with agreement reported per question (the November run used
   quadratic-weighted kappa). Our labels are one person's.
2. **Numbers rendered from files, with a check that fails on drift.** Done for the Part 1
   results table (`eval/embeddings/render.mjs --check`, run by `npm test`). The other figures
   in this document are still copied by hand.
3. **Results files committed with their hashes** and the scripts at a recorded commit. The
   test scripts are now in [`eval/embeddings/`](../eval/embeddings/) (#163); results files do
   not carry hashes yet.
4. **A bigger question set,** about 60, with Assembly questions, so smaller differences show.
5. **More machines:** Windows, Linux and x64 timing, plus memory and load time.

## Limits

- One labeler, 29 questions, Senate only, one machine.
- The known moments cover 3 bills in one session.
- Part 3 has not been run.
