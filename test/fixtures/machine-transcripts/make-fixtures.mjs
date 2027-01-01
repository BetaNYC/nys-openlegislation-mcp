// Makes the machine-transcript fixtures (#199): node test/fixtures/machine-transcripts/make-fixtures.mjs
// Every video id, clip id, speaker and word here is made up for tests and the rehearsal. The data
// key comes from the shared session clock; the checks and the manifest from the importer's library.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { dataKey } from "../../../scripts/lib/session-clock.js";
import { contentSha256, exportFileName, writeGenerationManifest } from "../../../scripts/lib/machine-transcripts.js";

const DIR = import.meta.dirname;
const ASR = { engine: "whisper-large-v3-turbo (mlx)", engine_version: null, pipeline_commit: "0123456789abcdef0123456789abcdef01234567", made_at: "2027-01-07T02:15:00-05:00", language: "en", chunked: false };
const sp = (label, name_guess = null, name_source = null, confidence = null) => ({ label, name_guess, name_source, confidence });

function make({ source_id, sitting, chamber, kind, event_date, url, duration_s, title, published_at, segs }) {
  const segments = segs.map(([start_s, end_s, text, speaker], i) => ({ i, start_s, end_s, text, speaker }));
  const rec = {
    format: 1, kind_of_text: "machine transcript", label: "machine", source_id,
    sitting_id: sitting,
    data_key: dataKey({ event_date, chamber, kind, session_type: "regular", source_id, title }),
    media: { url, duration_s, title, published_at, sha256_audio: null },
    asr: ASR,
    segments,
    checks: { segments: segments.length, chars: segments.reduce((n, s) => n + [...s.text].length, 0), content_sha256: contentSha256(segments) },
  };
  writeFileSync(join(DIR, exportFileName(source_id)), `${JSON.stringify(rec, null, 1)}\n`);
}

make({
  source_id: "yt:fixtureSen1", sitting: "senate:2027-01-06:floor:regular:1", chamber: "senate", kind: "floor", event_date: "2027-01-06",
  url: "https://www.youtube.com/watch?v=fixtureSen1", duration_s: 600, title: "Senate Session - January 6, 2027 (rehearsal fixture)", published_at: "2027-01-06T18:30:00-05:00",
  segs: [
    [0, 6.5, "Good morning. The Senate will come to order.", sp("SPEAKER_00")],
    [6.5, 14.25, "The Secretary will read.", sp("SPEAKER_00")],
    [14.25, 30, "Calendar Number 5, Senate Bill 11, an act to amend the public health law, referred to the Committee on Health.", sp("SPEAKER_01")],
    [30, 48.75, "Thank you, Madam President. Senate Bill 11 makes a synthetic change for this rehearsal.", sp("SPEAKER_02", "Sen. Example", "cue", 0.82)],
    [48.75, 60, "The bill is laid aside.", sp("SPEAKER_00")],
    [60, 75.5, "The Senate stands adjourned.", sp("SPEAKER_00")],
  ],
});
make({
  source_id: "granicus:970001", sitting: "assembly:2027-01-06:floor:regular:1", chamber: "assembly", kind: "floor", event_date: "2027-01-06",
  url: "https://nystateassembly.granicus.com/MediaPlayer.php?view_id=7&clip_id=970001", duration_s: 900, title: "Assembly Session 01/06/2027 (rehearsal fixture)", published_at: null,
  segs: [
    [2, 9.5, "The House will come to order.", sp("SPEAKER_00")],
    [9.5, 25.25, "Assembly Bill 22, an act in relation to synthetic records.", sp("SPEAKER_01")],
    [25.25, 40, "The Clerk will record the vote.", sp("SPEAKER_00")],
  ],
});
const JOINT = "Joint Legislative Public Hearing on 2027-2028 Executive Budget Proposal: Transportation (rehearsal fixture)";
make({
  source_id: "yt:fixtureJnt1", sitting: "joint:2027-01-27:hearing:regular:1", chamber: "joint", kind: "hearing", event_date: "2027-01-27",
  url: "https://www.youtube.com/watch?v=fixtureJnt1", duration_s: 7200, title: JOINT, published_at: "2027-01-27T16:00:00-05:00",
  segs: [
    [5, 20, "Good morning. This is the joint legislative hearing on the 2027-28 executive budget for transportation.", sp("SPEAKER_00", "Sen. Example", "voiceprint", 0.71)],
    [20, 45.5, "Our first witness is the commissioner of a synthetic agency.", sp("SPEAKER_00", "Sen. Example", "voiceprint", 0.71)],
    [3661, 3690, "Thank you. That concludes the morning panel.", sp("SPEAKER_01")],
  ],
});
make({
  source_id: "granicus:970002", sitting: "joint:2027-01-27:hearing:regular:1", chamber: "joint", kind: "hearing", event_date: "2027-01-27",
  url: "https://nystateassembly.granicus.com/MediaPlayer.php?view_id=8&clip_id=970002", duration_s: 7300, title: JOINT, published_at: null,
  segs: [
    [65, 80, "Good morning. This is the joint legislative hearing on the 2027-28 executive budget for transportation.", sp("SPEAKER_00")],
    [3721, 3750, "Thank you. That concludes the morning panel.", sp("SPEAKER_01")],
  ],
});
writeGenerationManifest(DIR, { generation: "mt-2027-01-07-fixture", now: new Date("2027-01-07T07:30:00Z"), overwrite: true });
