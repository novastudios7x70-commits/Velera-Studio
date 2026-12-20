// Focused tests for noSnapAblation.mts. Two load-bearing claims this file
// proves empirically, not just by inspection:
//
//   1. Replaying a captured raw response through replayNewPipeline() with
//      snapping ENABLED reproduces exactly what real, unmodified
//      production selectSegments() returned for identical inputs — this
//      is what makes the whole runner/sharedPipeline.mts reconstruction
//      trustworthy as a stand-in for production's private pipeline.
//   2. Disabling snapping changes ONLY the snap step's effect (segment
//      start/end times), never segment count, hook_type, caption, or
//      confidence — and that difference is real, not a no-op, for a
//      deliberately engineered near-boundary case.
//
// Run directly:
//   node --import tsx --test worker/scripts/eval/runner/noSnapAblation.test.mts

import { test } from "node:test";
import assert from "node:assert/strict";
import { selectSegments } from "../../../src/pipeline/selectSegments.js";
import { RecordingFakeClient, runNewApproach, toAttemptCaptures, buildRawRunCapture } from "./newApproach.mjs";
import { replayNewPipeline, deriveNoSnapResult } from "./noSnapAblation.mjs";
import { extractAndValidate, groupIntoSentences } from "./sharedPipeline.mjs";
import type { Transcript, TranscriptWord } from "../../../src/lib/database.types.js";

function makeWord(text: string, startMs: number, endMs: number): TranscriptWord {
  return { text, start: startMs, end: endMs };
}

function makeTranscript(words: TranscriptWord[]): Transcript {
  return { full_text: words.map((w) => w.text).join(" "), words };
}

// Two clearly punctuated sentences, so groupIntoSentences() produces two
// predictable Sentence boundaries: [0, 10] and [10.3, 30.3].
function nearBoundaryTranscript(): Transcript {
  return makeTranscript([
    makeWord("This", 0, 1000),
    makeWord("is", 1000, 2000),
    makeWord("sentence", 2000, 3000),
    makeWord("number", 3000, 4000),
    makeWord("one.", 9000, 10000),
    makeWord("This", 10300, 11300),
    makeWord("is", 11300, 12300),
    makeWord("sentence", 12300, 13300),
    makeWord("number", 13300, 14300),
    makeWord("two.", 29300, 30300),
  ]);
}

// A segment whose raw (pre-snap) boundaries sit just inside snap tolerance
// of the two sentence boundaries above (10.0s and 30.3s): start 9.5s is
// 0.5s from 10.0s, end 29.8s is 0.5s from 30.3s — both within the 1.5s
// absolute tolerance, so production's snap step must move both endpoints.
const NEAR_BOUNDARY_RESPONSE = JSON.stringify({
  segments: [{ start_time: 9.5, end_time: 29.8, hook_type: "emotional", suggested_caption: "near boundary", confidence: 80 }],
});

test("replaying a captured raw response with snapping enabled reproduces production selectSegments() exactly", async () => {
  const transcript = nearBoundaryTranscript();
  const maxEndSeconds = 31;

  // Real production call, once, to get the authoritative result.
  const productionClient = new RecordingFakeClient([NEAR_BOUNDARY_RESPONSE]);
  const productionResult = await selectSegments("spoken", transcript, null, maxEndSeconds, productionClient);

  // Independent replay of the SAME captured raw response, through our
  // local reconstruction, with snapping enabled.
  const rawResponseText = productionClient.calls[0]!.rawResponseText!;
  const sentences = groupIntoSentences(transcript);
  const replayed = replayNewPipeline(rawResponseText, sentences, maxEndSeconds, { snappingEnabled: true });

  assert.deepEqual(replayed, productionResult, "replaying with snapping enabled must byte-for-byte reproduce production's actual output");
});

test("disabling snapping changes only the snap step's effect, nothing else", async () => {
  const transcript = nearBoundaryTranscript();
  const maxEndSeconds = 31;
  const sentences = groupIntoSentences(transcript);

  const snapped = replayNewPipeline(NEAR_BOUNDARY_RESPONSE, sentences, maxEndSeconds, { snappingEnabled: true })!;
  const unsnapped = replayNewPipeline(NEAR_BOUNDARY_RESPONSE, sentences, maxEndSeconds, { snappingEnabled: false })!;

  assert.equal(snapped.length, 1);
  assert.equal(unsnapped.length, 1);

  // The engineered scenario must actually exercise snapping — otherwise
  // this test would pass trivially even if snapping were silently broken.
  assert.notEqual(snapped[0]!.start_time, unsnapped[0]!.start_time, "snapping must have moved start_time in this engineered near-boundary case");
  assert.notEqual(snapped[0]!.end_time, unsnapped[0]!.end_time, "snapping must have moved end_time in this engineered near-boundary case");
  // snapToNearestSentenceBoundary() snaps a segment's start_time against
  // every sentence's own START (here: 0 and 10.3 — sentence 2's start,
  // not sentence 1's end), and end_time against every sentence's own END
  // (here: 10.0 and 30.3) — so 9.5 is nearest to 10.3, not 10.0.
  assert.equal(snapped[0]!.start_time, 10.3);
  assert.equal(snapped[0]!.end_time, 30.3);
  assert.equal(unsnapped[0]!.start_time, 9.5);
  assert.equal(unsnapped[0]!.end_time, 29.8);

  // Everything else must be identical between the two replays.
  assert.equal(snapped[0]!.hook_type, unsnapped[0]!.hook_type);
  assert.equal(snapped[0]!.suggested_caption, unsnapped[0]!.suggested_caption);
  assert.equal(snapped[0]!.confidence, unsnapped[0]!.confidence);
});

test("replayNewPipeline applies the duration-bounds filter identically regardless of snappingEnabled", () => {
  // A sub-MIN_CLIP_SECONDS (12s) clip: must be filtered out by
  // extractAndValidate()'s duration check before snapping is ever
  // considered, the same for both snappingEnabled values.
  const shortClipResponse = JSON.stringify({
    segments: [{ start_time: 0, end_time: 5, hook_type: "emotional", suggested_caption: "short", confidence: 80 }],
  });
  const sentences = groupIntoSentences(nearBoundaryTranscript());

  assert.equal(replayNewPipeline(shortClipResponse, sentences, 31, { snappingEnabled: true }), null);
  assert.equal(replayNewPipeline(shortClipResponse, sentences, 31, { snappingEnabled: false }), null);
});

test("deriveNoSnapResult produces an unsnapped capture from a non-fallback \"new\" capture", async () => {
  const transcript = nearBoundaryTranscript();
  const maxEndSeconds = 31;

  const client = new RecordingFakeClient([NEAR_BOUNDARY_RESPONSE]);
  const { finalSegments } = await runNewApproach("spoken", transcript, null, maxEndSeconds, client);
  const sentences = groupIntoSentences(transcript);
  const attempts = toAttemptCaptures(client.calls).map((a) => ({
    ...a,
    parseSucceeded: extractAndValidate(a.rawResponseText ?? "", maxEndSeconds, { enforceDurationBounds: true }) !== null,
  }));
  const capture = buildRawRunCapture("fixture-boundary", "v1", 1, "claude-fake-model", maxEndSeconds, attempts, false, finalSegments, "2026-12-05T00:00:00.000Z");

  const derived = deriveNoSnapResult(capture, transcript);

  assert.equal(derived.promptVariant, "new-prompt-no-snap");
  assert.equal(derived.selectionConfig.snappingEnabled, false);
  // The capture's own finalSegments (production's real, snapped output)
  // must differ from the derived no-snap result for this engineered
  // near-boundary case — otherwise this test would not actually be
  // exercising the ablation.
  assert.notDeepEqual(derived.finalSegments, capture.finalSegments);
  assert.equal(derived.finalSegments[0]!.start_time, 9.5);
  assert.equal(derived.finalSegments[0]!.end_time, 29.8);
  // Everything that isn't the ablation's own concern must be preserved.
  assert.equal(derived.transcriptId, capture.transcriptId);
  assert.equal(derived.attempts, capture.attempts);
  assert.equal(derived.usedFallback, false);
});

test("deriveNoSnapResult leaves a fallback capture's segments unchanged (fallback output was never snapped)", () => {
  const fallbackCapture = {
    transcriptId: "fixture-fallback",
    fixtureVersion: "v1",
    promptVariant: "new" as const,
    runNumber: 1,
    modelIdentifier: "claude-fake-model",
    selectionConfig: { contentType: "spoken" as const, maxEndSeconds: 30, snappingEnabled: true },
    attempts: [
      { attemptNumber: 1 as const, promptText: "p", promptHash: "h", model: "claude-fake-model", maxTokens: 1500, rawResponseText: "not json", threwError: false, parseSucceeded: false },
      { attemptNumber: 2 as const, promptText: "p", promptHash: "h", model: "claude-fake-model", maxTokens: 1500, rawResponseText: "__THROW__", threwError: true, errorMessage: "simulated", parseSucceeded: false },
    ],
    attemptsUsed: 2 as const,
    usedFallback: true,
    finalSegments: [{ start_time: 0, end_time: 25, hook_type: "result_number" as const, suggested_caption: "worth the watch", confidence: 55 }],
    capturedAt: "2026-12-05T00:00:00.000Z",
  };

  const derived = deriveNoSnapResult(fallbackCapture, makeTranscript([makeWord("x", 0, 400)]));

  assert.equal(derived.promptVariant, "new-prompt-no-snap");
  assert.equal(derived.selectionConfig.snappingEnabled, false);
  assert.deepEqual(derived.finalSegments, fallbackCapture.finalSegments, "fallback output must be identical, not re-derived");
});

// A segment whose raw boundaries sit FAR outside snap tolerance of either
// sentence boundary in nearBoundaryTranscript() ([0,10] and [10.3,30.3]):
// start 15s is 4.7s from the nearest start-candidate (10.3s), end 28s is
// 2.3s from the nearest end-candidate (30.3s) — both well past the 1.5s
// absolute tolerance, so snapping must be a genuine no-op here.
const FAR_FROM_BOUNDARY_RESPONSE = JSON.stringify({
  segments: [{ start_time: 15, end_time: 28, hook_type: "emotional", suggested_caption: "far from any boundary", confidence: 65 }],
});

test("when snapping would not change any boundaries, the no-snap derivation is identical to the normal snapped capture", async () => {
  const transcript = nearBoundaryTranscript();
  const maxEndSeconds = 31;

  const client = new RecordingFakeClient([FAR_FROM_BOUNDARY_RESPONSE]);
  const { finalSegments } = await runNewApproach("spoken", transcript, null, maxEndSeconds, client);
  const sentences = groupIntoSentences(transcript);
  const attempts = toAttemptCaptures(client.calls).map((a) => ({
    ...a,
    parseSucceeded: extractAndValidate(a.rawResponseText ?? "", maxEndSeconds, { enforceDurationBounds: true }) !== null,
  }));
  const capture = buildRawRunCapture("fixture-far", "v1", 1, "claude-fake-model", maxEndSeconds, attempts, false, finalSegments, "2026-12-07T00:00:00.000Z");

  // Sanity check: production's own snap step really did leave this
  // segment untouched — otherwise this test wouldn't actually be
  // exercising the no-op case it claims to.
  assert.equal(finalSegments[0]!.start_time, 15);
  assert.equal(finalSegments[0]!.end_time, 28);

  const derived = deriveNoSnapResult(capture, transcript);

  assert.deepEqual(derived.finalSegments, capture.finalSegments, "snapping was a no-op here, so the no-snap derivation must be byte-for-byte identical to the normal snapped capture, not merely 'close'");
});

test("deriveNoSnapResult rejects a capture that isn't promptVariant \"new\"", () => {
  const oldCapture = {
    transcriptId: "fixture-x",
    fixtureVersion: "v1",
    promptVariant: "old" as const,
    runNumber: 1,
    modelIdentifier: "claude-fake-model",
    selectionConfig: { contentType: "spoken" as const, maxEndSeconds: 30, snappingEnabled: false },
    attempts: [{ attemptNumber: 1 as const, promptText: "p", promptHash: "h", model: "claude-fake-model", maxTokens: 1500, rawResponseText: "x", threwError: false, parseSucceeded: true }],
    attemptsUsed: 1 as const,
    usedFallback: false,
    finalSegments: [{ start_time: 0, end_time: 20, hook_type: "emotional" as const, suggested_caption: "x", confidence: 80 }],
    capturedAt: "2026-12-05T00:00:00.000Z",
  };

  assert.throws(() => deriveNoSnapResult(oldCapture, makeTranscript([makeWord("x", 0, 400)])), /requires a "new" capture/);
});
