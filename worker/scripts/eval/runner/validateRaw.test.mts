// Focused tests for validateRaw.mts — rejection of invalid or incomplete
// RawRunCapture/RunFailure/RawResultsFile data. Mirrors
// ../results/validate.test.mts's conventions for the scored layer. Run
// directly:
//
//   node --import tsx --test worker/scripts/eval/runner/validateRaw.test.mts

import { test } from "node:test";
import assert from "node:assert/strict";
import { validateRawRunCapture, validateRunFailure, validateRawResultsFile, validateModelConsistency } from "./validateRaw.mjs";
import type { RawRunCapture, RunFailure } from "./types.mjs";

function makeAttempt() {
  return {
    attemptNumber: 1 as const,
    promptText: "prompt text",
    promptHash: "abc123",
    model: "model-a",
    maxTokens: 1500,
    rawResponseText: "raw response",
    threwError: false,
    parseSucceeded: true,
  };
}

function makeCapture(overrides: Partial<RawRunCapture> = {}): RawRunCapture {
  return {
    transcriptId: "interview-clean",
    fixtureVersion: "v1",
    promptVariant: "new",
    runNumber: 1,
    modelIdentifier: "claude-fake-model",
    selectionConfig: { contentType: "spoken", maxEndSeconds: 30, snappingEnabled: true },
    attempts: [makeAttempt()],
    attemptsUsed: 1,
    usedFallback: false,
    finalSegments: [{ start_time: 0, end_time: 20, hook_type: "emotional", suggested_caption: "x", confidence: 80 }],
    capturedAt: "2026-12-05T00:00:00.000Z",
    ...overrides,
  };
}

function makeFailure(overrides: Partial<RunFailure> = {}): RunFailure {
  return {
    transcriptId: "interview-clean",
    promptVariant: "new",
    runNumber: 1,
    stage: "new-approach-orchestration",
    reason: "something unexpected happened",
    capturedAt: "2026-12-05T00:00:00.000Z",
    ...overrides,
  };
}

test("a well-formed RawRunCapture passes validation", () => {
  const result = validateRawRunCapture(makeCapture());
  assert.deepEqual(result, []);
});

test("a well-formed RunFailure passes validation", () => {
  const result = validateRunFailure(makeFailure());
  assert.deepEqual(result, []);
});

test("rejects a capture missing required fields", () => {
  const errors = validateRawRunCapture({});
  assert.ok(errors.length > 0);
});

test("rejects a capture with an unknown promptVariant", () => {
  const errors = validateRawRunCapture(makeCapture({ promptVariant: "sideways" as never }));
  assert.ok(errors.some((e) => e.includes("promptVariant")));
});

test("rejects a capture whose attemptsUsed disagrees with attempts.length", () => {
  const errors = validateRawRunCapture(makeCapture({ attemptsUsed: 2 }));
  assert.ok(errors.some((e) => e.includes("attemptsUsed")));
});

test("rejects a capture with zero finalSegments", () => {
  const errors = validateRawRunCapture(makeCapture({ finalSegments: [] }));
  assert.ok(errors.some((e) => e.includes("finalSegments")));
});

test("rejects a capture with an impossible calendar date (leap-year check, not Date.parse rollover)", () => {
  // Date.parse("2026-02-30...") rolls over to March instead of rejecting —
  // this must be caught explicitly, matching ../results/validate.mts's
  // isValidIsoDate exactly (see that file's and this file's comments).
  const errors = validateRawRunCapture(makeCapture({ capturedAt: "2026-02-30T00:00:00.000Z" }));
  assert.ok(errors.some((e) => e.includes("capturedAt")));
});

test("accepts Feb 29 on a real leap year and rejects it on a non-leap year", () => {
  assert.deepEqual(validateRawRunCapture(makeCapture({ capturedAt: "2028-02-29T00:00:00.000Z" })), []);
  const errors = validateRawRunCapture(makeCapture({ capturedAt: "2026-02-29T00:00:00.000Z" }));
  assert.ok(errors.some((e) => e.includes("capturedAt")));
});

test("rejects an attempt where parseSucceeded is true despite threwError being true", () => {
  const errors = validateRawRunCapture(
    makeCapture({ attempts: [{ ...makeAttempt(), threwError: true, errorMessage: "boom", parseSucceeded: true }] }),
  );
  assert.ok(errors.some((e) => e.includes("parseSucceeded cannot be true when threwError is true")));
});

test("rejects a thrown attempt missing an errorMessage", () => {
  const errors = validateRawRunCapture(makeCapture({ attempts: [{ ...makeAttempt(), threwError: true, parseSucceeded: false, rawResponseText: null }] }));
  assert.ok(errors.some((e) => e.includes("errorMessage")));
});

test("rejects a RunFailure missing required fields", () => {
  const errors = validateRunFailure({});
  assert.ok(errors.length > 0);
});

test("validateRawResultsFile accepts a clean file with only captures", () => {
  const result = validateRawResultsFile({ captures: [makeCapture()], failures: [] });
  assert.deepEqual(result, { valid: true, errors: [] });
});

test("validateRawResultsFile rejects a non-array captures or failures field", () => {
  const result = validateRawResultsFile({ captures: "not an array", failures: [] });
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((e) => e.includes("captures")));
});

test("validateRawResultsFile rejects a duplicate run key within captures", () => {
  const capture = makeCapture();
  const result = validateRawResultsFile({ captures: [capture, { ...capture }], failures: [] });
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((e) => e.includes("duplicate run key")));
});

test("validateRawResultsFile rejects a duplicate run key within failures", () => {
  const failure = makeFailure();
  const result = validateRawResultsFile({ captures: [], failures: [failure, { ...failure }] });
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((e) => e.includes("duplicate run key")));
});

test("validateRawResultsFile rejects a run key appearing in both captures and failures", () => {
  const capture = makeCapture({ transcriptId: "same-run", runNumber: 7, promptVariant: "new" });
  const failure = makeFailure({ transcriptId: "same-run", runNumber: 7, promptVariant: "new" });
  const result = validateRawResultsFile({ captures: [capture], failures: [failure] });
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((e) => e.includes("appears in both captures and failures")));
});

test("validateRawResultsFile surfaces per-record errors without crashing on malformed entries", () => {
  const result = validateRawResultsFile({ captures: [{}], failures: [{}] });
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((e) => e.startsWith("captures[0]")));
  assert.ok(result.errors.some((e) => e.startsWith("failures[0]")));
});

// --- Per-attempt model/maxTokens: missing metadata ---

test("rejects an attempt with an empty-string model", () => {
  const errors = validateRawRunCapture(makeCapture({ attempts: [{ ...makeAttempt(), model: "" }] }));
  assert.ok(errors.some((e) => e.includes(".model is required")));
});

test("rejects an attempt with a non-string model", () => {
  const errors = validateRawRunCapture(makeCapture({ attempts: [{ ...makeAttempt(), model: 42 as unknown as string }] }));
  assert.ok(errors.some((e) => e.includes(".model is required")));
});

test("rejects an attempt with a non-integer maxTokens", () => {
  const errors = validateRawRunCapture(makeCapture({ attempts: [{ ...makeAttempt(), maxTokens: 1500.5 }] }));
  assert.ok(errors.some((e) => e.includes(".maxTokens is required and must be a positive integer")));
});

test("rejects an attempt with a non-positive maxTokens", () => {
  const errors = validateRawRunCapture(makeCapture({ attempts: [{ ...makeAttempt(), maxTokens: 0 }] }));
  assert.ok(errors.some((e) => e.includes(".maxTokens is required and must be a positive integer")));
});

test("rejects an attempt with maxTokens missing entirely", () => {
  const attempt = makeAttempt() as Partial<ReturnType<typeof makeAttempt>>;
  delete attempt.maxTokens;
  const errors = validateRawRunCapture(makeCapture({ attempts: [attempt as never] }));
  assert.ok(errors.some((e) => e.includes(".maxTokens is required")));
});

// --- Model consistency across approaches: mismatched models ---

test("validateModelConsistency accepts identical models across old/new for the same fixture+repetition", () => {
  const oldCapture = makeCapture({ promptVariant: "old", attempts: [{ ...makeAttempt(), model: "model-a" }] });
  const newCapture = makeCapture({ promptVariant: "new", attempts: [{ ...makeAttempt(), model: "model-a" }] });
  assert.deepEqual(validateModelConsistency([oldCapture, newCapture]), []);
});

test("validateModelConsistency rejects old and new using different models for the same fixture+repetition", () => {
  const oldCapture = makeCapture({ promptVariant: "old", attempts: [{ ...makeAttempt(), model: "model-a" }] });
  const newCapture = makeCapture({ promptVariant: "new", attempts: [{ ...makeAttempt(), model: "model-b" }] });
  const errors = validateModelConsistency([oldCapture, newCapture]);
  assert.ok(errors.length > 0);
  assert.ok(errors[0]!.includes("inconsistent model identifiers"));
  assert.ok(errors[0]!.includes("model-a"));
  assert.ok(errors[0]!.includes("model-b"));
});

test("validateModelConsistency does NOT trust capture.modelIdentifier — a mismatch in actual attempts.model is caught even when modelIdentifier claims they match", () => {
  // Both captures CLAIM the same modelIdentifier, but their actual,
  // per-attempt recorded model differs — exactly the scenario the Step
  // 3C review flagged as undetectable before this fix.
  const oldCapture = makeCapture({ promptVariant: "old", modelIdentifier: "claimed-model", attempts: [{ ...makeAttempt(), model: "model-a" }] });
  const newCapture = makeCapture({ promptVariant: "new", modelIdentifier: "claimed-model", attempts: [{ ...makeAttempt(), model: "model-b" }] });
  assert.equal(oldCapture.modelIdentifier, newCapture.modelIdentifier, "sanity check: the claimed values match");
  const errors = validateModelConsistency([oldCapture, newCapture]);
  assert.ok(errors.length > 0, "the actual mismatch must still be caught despite the matching claimed modelIdentifier");
});

test("validateModelConsistency scopes by (transcriptId, runNumber) — different fixtures/repetitions may legitimately use different models", () => {
  const fixtureA = makeCapture({ transcriptId: "fixture-a", runNumber: 1, attempts: [{ ...makeAttempt(), model: "model-a" }] });
  const fixtureB = makeCapture({ transcriptId: "fixture-b", runNumber: 1, attempts: [{ ...makeAttempt(), model: "model-b" }] });
  assert.deepEqual(validateModelConsistency([fixtureA, fixtureB]), []);
});

test("validateModelConsistency also checks the derived new-prompt-no-snap capture against old/new for the same run", () => {
  const oldCapture = makeCapture({ promptVariant: "old", attempts: [{ ...makeAttempt(), model: "model-a" }] });
  const newCapture = makeCapture({ promptVariant: "new", attempts: [{ ...makeAttempt(), model: "model-a" }] });
  const noSnapCapture = makeCapture({ promptVariant: "new-prompt-no-snap", attempts: [{ ...makeAttempt(), model: "model-b" }] });
  const errors = validateModelConsistency([oldCapture, newCapture, noSnapCapture]);
  assert.ok(errors.length > 0);
});

test("validateRawResultsFile reports a model-consistency mismatch as part of the full file validation", () => {
  const oldCapture = makeCapture({ promptVariant: "old", attempts: [{ ...makeAttempt(), model: "model-a" }] });
  const newCapture = makeCapture({ promptVariant: "new", attempts: [{ ...makeAttempt(), model: "model-b" }] });
  const result = validateRawResultsFile({ captures: [oldCapture, newCapture], failures: [] });
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((e) => e.includes("inconsistent model identifiers")));
});
