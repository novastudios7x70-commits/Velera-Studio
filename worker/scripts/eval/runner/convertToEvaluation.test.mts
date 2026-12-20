// Focused tests for convertToEvaluation.mts — the only sanctioned path
// from an unscored RawRunCapture to a scored ../results/types.mts record.
// Proves real scores are required (never fabricated) and that a missing
// segment is rejected rather than silently producing a malformed record.
// Run directly:
//
//   node --import tsx --test worker/scripts/eval/runner/convertToEvaluation.test.mts

import { test } from "node:test";
import assert from "node:assert/strict";
import { toSegmentEvaluation, toRunEvaluation } from "./convertToEvaluation.mjs";
import { validateSegmentEvaluation, validateRunEvaluation } from "../results/validate.mjs";
import type { RawRunCapture } from "./types.mjs";

function makeCapture(overrides: Partial<RawRunCapture> = {}): RawRunCapture {
  return {
    transcriptId: "interview-clean",
    fixtureVersion: "v1",
    promptVariant: "new",
    runNumber: 1,
    modelIdentifier: "claude-fake-model",
    selectionConfig: { contentType: "spoken", maxEndSeconds: 30, snappingEnabled: true },
    attempts: [{ attemptNumber: 1, promptText: "p", promptHash: "h", model: "claude-fake-model", maxTokens: 1500, rawResponseText: "r", threwError: false, parseSucceeded: true }],
    attemptsUsed: 1,
    usedFallback: false,
    finalSegments: [{ start_time: 0, end_time: 20, hook_type: "emotional", suggested_caption: "wow", confidence: 80 }],
    capturedAt: "2026-12-05T00:00:00.000Z",
    ...overrides,
  };
}

const REAL_SCORES = { hook: 4, selfContainedness: 3, payoff: 4, naturalEnding: 3, textBoundaryAccuracy: 5, creatorUsefulness: 4 } as const;

test("toSegmentEvaluation requires a real scores object and produces a validator-passing record", () => {
  const evaluation = toSegmentEvaluation({
    capture: makeCapture(),
    segmentIndex: 0,
    selectedText: "this is the transcript text the human read for this segment",
    scores: REAL_SCORES,
    notes: "good hook",
    evaluatedAt: "2026-12-05T00:00:00.000Z",
  });

  assert.deepEqual(evaluation.scores, REAL_SCORES);
  assert.equal(evaluation.transcriptId, "interview-clean");
  assert.equal(evaluation.promptVariant, "new");
  assert.equal(evaluation.startTime, 0);
  assert.equal(evaluation.endTime, 20);
  assert.deepEqual(validateSegmentEvaluation(evaluation), []);
});

test("toSegmentEvaluation throws rather than fabricating a record when the segment index doesn't exist", () => {
  assert.throws(
    () =>
      toSegmentEvaluation({
        capture: makeCapture(),
        segmentIndex: 5,
        selectedText: "x",
        scores: REAL_SCORES,
        notes: "",
        evaluatedAt: "2026-12-05T00:00:00.000Z",
      }),
    /no segment at index 5/,
  );
});

test("toRunEvaluation carries reproducibility metadata through unchanged and produces a validator-passing record", () => {
  const capture = makeCapture();
  const evaluation = toRunEvaluation({
    capture,
    varietyScore: 4,
    varietyNotes: "good variety across the 3 clips",
    promptHash: capture.attempts[0]!.promptHash,
    evaluatedAt: "2026-12-05T00:00:00.000Z",
  });

  assert.equal(evaluation.modelIdentifier, "claude-fake-model");
  assert.equal(evaluation.promptHash, "h");
  assert.equal(evaluation.fixtureVersion, "v1");
  assert.equal(evaluation.attemptsUsed, 1);
  assert.equal(evaluation.usedFallback, false);
  assert.equal(evaluation.segmentCount, 1);
  assert.deepEqual(validateRunEvaluation(evaluation), []);
});

test("toRunEvaluation allows varietyScore null only to mirror a fallback capture (validator enforces the pairing)", () => {
  const fallbackCapture = makeCapture({ usedFallback: true });
  const evaluation = toRunEvaluation({
    capture: fallbackCapture,
    varietyScore: null,
    varietyNotes: "fallback output — not a model judgment call to score",
    promptHash: fallbackCapture.attempts[0]!.promptHash,
    evaluatedAt: "2026-12-05T00:00:00.000Z",
  });

  assert.deepEqual(validateRunEvaluation(evaluation), []);
});

test("toRunEvaluation uses the AUTHORITATIVE per-attempt model, not a deliberately wrong top-level capture.modelIdentifier", () => {
  // capture.modelIdentifier CLAIMS one model; the actual recorded
  // attempt used a different one — exactly the divergence
  // validateModelConsistency() (validateRaw.mts) is designed to catch at
  // the raw-results level. This proves the SCORED conversion path is
  // equally unwilling to trust the claimed value over the authoritative
  // recorded one.
  const capture = makeCapture({
    modelIdentifier: "deliberately-wrong-claimed-model",
    attempts: [{ attemptNumber: 1, promptText: "p", promptHash: "h", model: "the-real-recorded-model", maxTokens: 1500, rawResponseText: "r", threwError: false, parseSucceeded: true }],
  });

  const evaluation = toRunEvaluation({
    capture,
    varietyScore: 4,
    varietyNotes: "",
    promptHash: capture.attempts[0]!.promptHash,
    evaluatedAt: "2026-12-05T00:00:00.000Z",
  });

  assert.equal(evaluation.modelIdentifier, "the-real-recorded-model");
  assert.notEqual(evaluation.modelIdentifier, "deliberately-wrong-claimed-model");
  assert.deepEqual(validateRunEvaluation(evaluation), []);
});

test("toRunEvaluation throws rather than inventing a model identifier when the capture has no attempts", () => {
  const captureWithNoAttempts = makeCapture({ attempts: [] });

  assert.throws(
    () =>
      toRunEvaluation({
        capture: captureWithNoAttempts,
        varietyScore: 4,
        varietyNotes: "",
        promptHash: "h",
        evaluatedAt: "2026-12-05T00:00:00.000Z",
      }),
    /has no attempts — cannot determine the actual model used/,
  );
});
