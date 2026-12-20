// Focused tests for runSelection.mts: the full 10-fixture fake-client dry
// run, and failure handling for an unexpected orchestration error. Run
// directly:
//
//   node --import tsx --test worker/scripts/eval/runner/runSelection.test.mts

import { test } from "node:test";
import assert from "node:assert/strict";
import { runFullDryRun, pushFailure, recoverAttemptsFromCalls, StageError, type DryRunOptions } from "./runSelection.mjs";
import { validateRawResultsFile } from "./validateRaw.mjs";
import { FIXTURES } from "../fixtures/index.mjs";
import { RecordingFakeClient } from "./newApproach.mjs";
import { RecordingLiveClient } from "./liveClient.mjs";
import type { AttemptCapture, RunFailure } from "./types.mjs";

// A single segment comfortably within every fixture's bounds (all 10
// fixtures run 34-54 seconds long — see fixtureTranscript.mts) and within
// MIN_CLIP_SECONDS(12)/MAX_CLIP_SECONDS(45), so both old (no duration
// filter) and new (duration filter enforced) accept it on the first
// attempt, for every fixture.
const ALWAYS_VALID_RESPONSE = JSON.stringify({
  segments: [{ start_time: 5, end_time: 20, hook_type: "emotional", suggested_caption: "clip", confidence: 80 }],
});

function fixedClock(): () => string {
  return () => "2026-12-05T00:00:00.000Z";
}

test("a full 10-fixture x 3-run dry run produces exactly the expected matrix with zero failures", async () => {
  const options: DryRunOptions = {
    modelIdentifier: "claude-fake-model",
    runsPerFixturePerVariant: 3,
    scriptResponses: () => [ALWAYS_VALID_RESPONSE],
    capturedAt: fixedClock(),
  };

  const result = await runFullDryRun(options);

  assert.equal(FIXTURES.length, 10, "sanity check: the fixture set this task specifies");
  // 10 fixtures x 3 runs x 3 variants (old, new, new-prompt-no-snap) = 90.
  assert.equal(result.captures.length, 90);
  assert.equal(result.failures.length, 0);

  const validation = validateRawResultsFile(result);
  assert.deepEqual(validation.errors, []);
  assert.equal(validation.valid, true);

  // Every fixture x run has all three variants, each with exactly one
  // attempt (the always-valid response succeeds immediately).
  for (const fixture of FIXTURES) {
    for (let runNumber = 1; runNumber <= 3; runNumber++) {
      for (const variant of ["old", "new", "new-prompt-no-snap"] as const) {
        const capture = result.captures.find(
          (c) => c.transcriptId === fixture.id && c.runNumber === runNumber && c.promptVariant === variant,
        );
        assert.ok(capture, `expected a capture for ${fixture.id} run ${runNumber} variant ${variant}`);
        assert.equal(capture!.usedFallback, false);
        assert.equal(capture!.attemptsUsed, 1);
      }
    }
  }
});

test("the no-snapping ablation makes zero additional scripted calls beyond old+new", async () => {
  let callCount = 0;
  const options: DryRunOptions = {
    modelIdentifier: "claude-fake-model",
    runsPerFixturePerVariant: 1,
    scriptResponses: (_fixtureId, variant) => {
      callCount++;
      // Called exactly once per (fixture, {old, new}) pair — never for
      // "new-prompt-no-snap", which is derived, not separately requested.
      assert.notEqual(variant, "new-prompt-no-snap" as unknown);
      return [ALWAYS_VALID_RESPONSE];
    },
    capturedAt: fixedClock(),
  };

  await runFullDryRun(options);

  // 10 fixtures x 1 run x 2 primary variants (old, new) = 20 scriptResponses calls.
  assert.equal(callCount, 20);
});

test("an unexpected orchestration error is recorded as a RunFailure, never as a plausible success", async () => {
  const targetFixtureId = FIXTURES[0]!.id;
  const options: DryRunOptions = {
    modelIdentifier: "claude-fake-model",
    runsPerFixturePerVariant: 1,
    scriptResponses: (fixtureId, variant, runNumber) => {
      // Simulate a bug: this particular run supplies zero scripted
      // responses, which RecordingFakeClient's constructor rejects
      // synchronously — an UNEXPECTED failure, not a normal 2-attempt
      // parse/fallback outcome.
      if (fixtureId === targetFixtureId && variant === "new" && runNumber === 1) return [];
      return [ALWAYS_VALID_RESPONSE];
    },
    capturedAt: fixedClock(),
  };

  const result = await runFullDryRun(options);

  const failure = result.failures.find((f) => f.transcriptId === targetFixtureId && f.promptVariant === "new" && f.runNumber === 1);
  assert.ok(failure, "the broken run must be recorded as a RunFailure");
  assert.equal(failure!.stage, "new-approach-orchestration");
  assert.ok(failure!.reason.length > 0);

  // The broken run must NOT also appear as a capture — a run is either a
  // success or a failure, never both (validateRawResultsFile enforces
  // this structurally too).
  const strayCapture = result.captures.find((c) => c.transcriptId === targetFixtureId && c.promptVariant === "new" && c.runNumber === 1);
  assert.equal(strayCapture, undefined);

  // Since "new" failed for this run, no-snap derivation (which depends on
  // a successful "new" capture) must simply be skipped for it — not
  // recorded as its own spurious success or failure.
  const noSnapEntry = [...result.captures, ...result.failures].find(
    (x) => x.transcriptId === targetFixtureId && x.promptVariant === "new-prompt-no-snap" && x.runNumber === 1,
  );
  assert.equal(noSnapEntry, undefined);

  // "old" for this same run was unaffected and must still have succeeded.
  const oldCapture = result.captures.find((c) => c.transcriptId === targetFixtureId && c.promptVariant === "old" && c.runNumber === 1);
  assert.ok(oldCapture);

  const validation = validateRawResultsFile(result);
  assert.equal(validation.valid, true, "a file with a legitimate failure recorded separately from captures must still validate");
});

test("old and new fall back to their respective heuristics independently when both attempts fail, without becoming RunFailures", async () => {
  const targetFixtureId = FIXTURES[1]!.id;
  const options: DryRunOptions = {
    modelIdentifier: "claude-fake-model",
    runsPerFixturePerVariant: 1,
    scriptResponses: (fixtureId) => (fixtureId === targetFixtureId ? ["not json", "__THROW__"] : [ALWAYS_VALID_RESPONSE]),
    capturedAt: fixedClock(),
  };

  const result = await runFullDryRun(options);

  assert.equal(result.failures.length, 0, "a deterministic fallback is an expected outcome, not an unexpected failure");

  const oldCapture = result.captures.find((c) => c.transcriptId === targetFixtureId && c.promptVariant === "old")!;
  const newCapture = result.captures.find((c) => c.transcriptId === targetFixtureId && c.promptVariant === "new")!;
  const noSnapCapture = result.captures.find((c) => c.transcriptId === targetFixtureId && c.promptVariant === "new-prompt-no-snap")!;

  assert.equal(oldCapture.usedFallback, true);
  assert.equal(newCapture.usedFallback, true);
  // A fallback "new" capture's no-snap derivation must be identical, not
  // re-derived from a (nonexistent) successful raw response — see
  // deriveNoSnapResult's fallback branch, proven directly in
  // noSnapAblation.test.mts.
  assert.deepEqual(noSnapCapture.finalSegments, newCapture.finalSegments);
});

// --- pushFailure: the attempt-preservation contract, tested directly ---
//
// Given a correct reconstruction (verified elsewhere — see
// noSnapAblation.test.mts's production-equivalence test), there is no
// reachable way through the public runFullDryRun() API to make the
// equivalence check or request-config validation actually fail after
// attempts were captured — both only fail on a genuine defect, which a
// correct system should never exhibit. So the mechanism that would
// preserve those attempts on such a failure is verified directly here,
// rather than by fabricating an artificial end-to-end defect just to
// exercise the path.

function makeAttempt(overrides: Partial<AttemptCapture> = {}): AttemptCapture {
  return {
    attemptNumber: 1,
    promptText: "prompt text",
    promptHash: "abc123",
    model: "model-a",
    maxTokens: 1500,
    rawResponseText: "raw response",
    threwError: false,
    parseSucceeded: true,
    ...overrides,
  };
}

test("pushFailure retains the complete captured attempt data when attempts exist before the failure", () => {
  const failures: RunFailure[] = [];
  const attemptsSoFar = [makeAttempt({ attemptNumber: 1 }), makeAttempt({ attemptNumber: 2, rawResponseText: "second raw response" })];

  pushFailure(failures, "interview-clean", "new", 1, "new-approach-orchestration", new Error("boom"), "2026-12-07T00:00:00.000Z", attemptsSoFar);

  assert.equal(failures.length, 1);
  assert.deepEqual(failures[0]!.attempts, attemptsSoFar, "every captured attempt — raw prompts, responses, hashes — must be retained verbatim, not summarized or dropped");
  assert.equal(failures[0]!.reason, "boom");
  assert.equal(failures[0]!.stage, "new-approach-orchestration");
});

test("pushFailure omits attempts entirely (never a lying empty array) when nothing was captured yet", () => {
  const failures: RunFailure[] = [];
  pushFailure(failures, "interview-clean", "old", 1, "old-approach-orchestration", new Error("boom"), "2026-12-07T00:00:00.000Z", []);
  assert.equal(failures[0]!.attempts, undefined);
});

test("pushFailure reads a precise stage from a thrown StageError instead of the generic fallback stage", () => {
  const failures: RunFailure[] = [];
  pushFailure(
    failures,
    "interview-clean",
    "new",
    1,
    "new-approach-orchestration",
    new StageError("new-request-config-validation", "max_tokens mismatch"),
    "2026-12-07T00:00:00.000Z",
    [makeAttempt()],
  );
  assert.equal(failures[0]!.stage, "new-request-config-validation");
  assert.equal(failures[0]!.reason, "max_tokens mismatch");
});

// --- New orchestrator: retry-then-succeed through the FULL path ---

test("new: first attempt fails to parse, second succeeds — the equivalence check uses the SECOND attempt's response, not the first's", async () => {
  const targetFixtureId = FIXTURES[2]!.id;
  const secondResponse = JSON.stringify({
    segments: [{ start_time: 5, end_time: 22, hook_type: "question", suggested_caption: "retry clip", confidence: 70 }],
  });
  const options: DryRunOptions = {
    modelIdentifier: "claude-fake-model",
    runsPerFixturePerVariant: 1,
    scriptResponses: (fixtureId, variant) =>
      fixtureId === targetFixtureId && variant === "new" ? ["this is not valid json at all", secondResponse] : [ALWAYS_VALID_RESPONSE],
    capturedAt: fixedClock(),
  };

  const result = await runFullDryRun(options);

  assert.equal(result.failures.length, 0, "a correct retry-then-succeed run must not be recorded as a failure (the equivalence check must pass)");

  const newCapture = result.captures.find((c) => c.transcriptId === targetFixtureId && c.promptVariant === "new")!;
  assert.ok(newCapture);
  assert.equal(newCapture.attemptsUsed, 2);
  assert.equal(newCapture.usedFallback, false);
  assert.equal(newCapture.attempts[0]!.parseSucceeded, false, "the first attempt genuinely failed to parse");
  assert.equal(newCapture.attempts[1]!.rawResponseText, secondResponse);
  // The captured final segments must correspond to the SECOND attempt's
  // response (start_time 5, confidence 70, caption "retry clip") — not
  // the first attempt's (which never produced any segments at all).
  assert.equal(newCapture.finalSegments[0]!.suggested_caption, "retry clip");
  assert.equal(newCapture.finalSegments[0]!.confidence, 70);

  const noSnapCapture = result.captures.find((c) => c.transcriptId === targetFixtureId && c.promptVariant === "new-prompt-no-snap")!;
  assert.ok(noSnapCapture, "the no-snap ablation must still be derived from this retry-then-succeed run");
});

// --- No-text-block response handling, through the full path ---

test("new: both attempts return no text block at all — falls back correctly, both attempts preserved", async () => {
  const targetFixtureId = FIXTURES[3]!.id;
  const options: DryRunOptions = {
    modelIdentifier: "claude-fake-model",
    runsPerFixturePerVariant: 1,
    scriptResponses: (fixtureId, variant) =>
      fixtureId === targetFixtureId && variant === "new" ? ["__NO_TEXT_BLOCK__", "__NO_TEXT_BLOCK__"] : [ALWAYS_VALID_RESPONSE],
    capturedAt: fixedClock(),
  };

  const result = await runFullDryRun(options);

  assert.equal(result.failures.length, 0, "a no-text-block response is a normal, expected condition production already handles — not an unexpected failure");

  const newCapture = result.captures.find((c) => c.transcriptId === targetFixtureId && c.promptVariant === "new")!;
  assert.ok(newCapture);
  assert.equal(newCapture.usedFallback, true);
  assert.equal(newCapture.attemptsUsed, 2);
  for (const attempt of newCapture.attempts) {
    assert.equal(attempt.rawResponseText, null);
    assert.equal(attempt.threwError, false, "a no-text-block response is not a thrown error — production's `if (!textBlock) continue;` path");
    assert.equal(attempt.parseSucceeded, false);
  }
});

// --- Both attempts failing (thrown), through the full path ---

test("new: both attempts throw — falls back correctly, both thrown attempts preserved with their error messages", async () => {
  const targetFixtureId = FIXTURES[4]!.id;
  const options: DryRunOptions = {
    modelIdentifier: "claude-fake-model",
    runsPerFixturePerVariant: 1,
    scriptResponses: (fixtureId, variant) => (fixtureId === targetFixtureId && variant === "new" ? ["__THROW__", "__THROW__"] : [ALWAYS_VALID_RESPONSE]),
    capturedAt: fixedClock(),
  };

  const result = await runFullDryRun(options);

  assert.equal(result.failures.length, 0);

  const newCapture = result.captures.find((c) => c.transcriptId === targetFixtureId && c.promptVariant === "new")!;
  assert.equal(newCapture.usedFallback, true);
  assert.equal(newCapture.attempts.length, 2);
  for (const attempt of newCapture.attempts) {
    assert.equal(attempt.threwError, true);
    assert.equal(attempt.rawResponseText, null);
    assert.equal(attempt.errorMessage, "simulated Anthropic API failure");
  }
});

// --- Request parameter capture and validation, through the full path ---

test("the full dry run's every captured request passes request-configuration validation (max_tokens=1500, non-empty model)", async () => {
  const options: DryRunOptions = {
    modelIdentifier: "claude-fake-model",
    runsPerFixturePerVariant: 3,
    scriptResponses: () => [ALWAYS_VALID_RESPONSE],
    capturedAt: fixedClock(),
  };

  const result = await runFullDryRun(options);

  // If max_tokens or model had ever been wrong, this would show up as a
  // "*-request-config-validation" RunFailure (see runOneOld()/runOneNew())
  // instead of a clean 60-capture-plus-30-derived matrix (10 fixtures x
  // 3 runs x {old, new} = 60 primary runs).
  assert.equal(result.failures.filter((f) => f.stage.endsWith("request-config-validation")).length, 0);
  assert.equal(result.captures.filter((c) => c.promptVariant === "old" || c.promptVariant === "new").length, 60);
});

// --- recoverAttemptsFromCalls: the attempt-recovery mechanism, tested directly ---
//
// Given a correct runOldApproach()/runNewApproach() (both verified
// elsewhere to catch every per-attempt failure internally and always
// return normally), there is no reachable way through the public
// runFullDryRun() API to make an exception escape AFTER a client has
// recorded calls but BEFORE the normal attempts-assignment line runs —
// consistent with the Step 3B/3C reviews' own conclusion for the
// equivalence-check and request-config-validation paths. Hoisting `client`
// outside the try block in runOneOld()/runOneNew() is a real, defensive
// improvement against a FUTURE change that might let such an exception
// through; what's directly testable today is the recovery mechanism
// itself, in isolation, which is what this section proves.

test("recoverAttemptsFromCalls reconstructs AttemptCapture[] from raw RecordedCall[] data, preserving every field", () => {
  const calls = [
    { promptText: "p1", promptHash: "h1", model: "model-a", maxTokens: 1500, rawResponseText: "not json", threwError: false },
    { promptText: "p2", promptHash: "h2", model: "model-a", maxTokens: 1500, rawResponseText: ALWAYS_VALID_RESPONSE, threwError: false },
  ];

  const attempts = recoverAttemptsFromCalls(calls, 30, true);

  assert.equal(attempts.length, 2);
  assert.equal(attempts[0]!.attemptNumber, 1);
  assert.equal(attempts[0]!.promptText, "p1");
  assert.equal(attempts[0]!.promptHash, "h1");
  assert.equal(attempts[0]!.rawResponseText, "not json");
  assert.equal(attempts[0]!.parseSucceeded, false, "malformed JSON must not parse as successful");
  assert.equal(attempts[1]!.attemptNumber, 2);
  assert.equal(attempts[1]!.parseSucceeded, true, "a valid, in-bounds response must parse as successful");
});

test("recoverAttemptsFromCalls respects enforceDurationBounds the same way extractAndValidate does", () => {
  const shortClipResponse = JSON.stringify({ segments: [{ start_time: 0, end_time: 5, hook_type: "emotional", suggested_caption: "short", confidence: 80 }] });
  const calls = [{ promptText: "p", promptHash: "h", model: "model-a", maxTokens: 1500, rawResponseText: shortClipResponse, threwError: false }];

  // "old" (enforceDurationBounds: false) accepts a sub-12s clip; "new" (true) rejects it.
  assert.equal(recoverAttemptsFromCalls(calls, 30, false)[0]!.parseSucceeded, true);
  assert.equal(recoverAttemptsFromCalls(calls, 30, true)[0]!.parseSucceeded, false);
});

test("recoverAttemptsFromCalls preserves threwError/errorMessage for a thrown attempt, with rawResponseText null and parseSucceeded false", () => {
  const calls = [{ promptText: "p", promptHash: "h", model: "model-a", maxTokens: 1500, rawResponseText: null, threwError: true, errorMessage: "simulated failure" }];
  const attempts = recoverAttemptsFromCalls(calls, 30, true);
  assert.equal(attempts[0]!.threwError, true);
  assert.equal(attempts[0]!.errorMessage, "simulated failure");
  assert.equal(attempts[0]!.rawResponseText, null);
  assert.equal(attempts[0]!.parseSucceeded, false);
});

// --- Injectable client construction (makeClient): live-wrapper wiring, exercised entirely with fake delegates ---
//
// Every test below uses RecordingFakeClient as the RecordingLiveClient's
// delegate — never a real Anthropic client, never a network call. This
// proves the WIRING (DryRunOptions.makeClient reaching RecordingLiveClient
// correctly) without this phase ever constructing a live client or
// reading any environment variable. Model strings here are arbitrary test
// placeholders, not the real candidate model under consideration.

test("makeClient lets old and new both be wired through RecordingLiveClient with the identical chosen model", async () => {
  const chosenModel = "chosen-model-for-live-run";
  const targetFixtureId = FIXTURES[0]!.id;
  const liveClients: RecordingLiveClient[] = [];

  const options: DryRunOptions = {
    modelIdentifier: chosenModel,
    runsPerFixturePerVariant: 1,
    scriptResponses: () => [ALWAYS_VALID_RESPONSE],
    capturedAt: fixedClock(),
    makeClient: (fixtureId, variant, _runNumber, modelIdentifier) => {
      // Every fixture's "new" client must honor modelIdentifier now that
      // validateRequestConfig() enforces it unconditionally (see
      // runOneNew()) — not just the one this test specifically inspects.
      const delegate = new RecordingFakeClient([ALWAYS_VALID_RESPONSE]);
      const client = variant === "old" ? new RecordingLiveClient({ delegate }) : new RecordingLiveClient({ delegate, modelOverride: modelIdentifier });
      if (fixtureId === targetFixtureId) liveClients.push(client);
      return client;
    },
  };

  const result = await runFullDryRun(options);

  assert.equal(result.failures.length, 0);
  assert.equal(liveClients.length, 2, "exactly one live client for old and one for new, for the targeted fixture");
  for (const client of liveClients) {
    assert.equal(client.calls[0]!.model, chosenModel);
    assert.equal(client.calls[0]!.maxTokens, 1500);
  }

  // The resulting captures must still look completely ordinary — the live
  // wrapper changes nothing about how attempts/captures are recorded.
  const oldCapture = result.captures.find((c) => c.transcriptId === targetFixtureId && c.promptVariant === "old")!;
  const newCapture = result.captures.find((c) => c.transcriptId === targetFixtureId && c.promptVariant === "new")!;
  assert.ok(oldCapture);
  assert.ok(newCapture);
  assert.equal(oldCapture.usedFallback, false);
  assert.equal(newCapture.usedFallback, false);
});

test("an exception from makeClient itself is recorded as an orchestration RunFailure with no attempts (nothing was ever captured)", async () => {
  const chosenModel = "chosen-model-for-live-run";
  const targetFixtureId = FIXTURES[1]!.id;
  const options: DryRunOptions = {
    modelIdentifier: chosenModel,
    runsPerFixturePerVariant: 1,
    scriptResponses: () => [ALWAYS_VALID_RESPONSE],
    capturedAt: fixedClock(),
    makeClient: (fixtureId, variant, _runNumber, modelIdentifier) => {
      if (fixtureId === targetFixtureId && variant === "new") {
        throw new Error("simulated client-construction failure");
      }
      // Every OTHER fixture's "new" client must still explicitly honor
      // modelIdentifier here, exactly like the sibling test above —
      // otherwise it would fall back to whatever env.anthropicModel
      // happens to resolve to in whatever environment this runs in
      // (production's real selectSegments() reads it internally
      // regardless), producing environment-dependent extra failures this
      // test was never asserting on. Mirroring that pattern is what
      // keeps this test's result fully offline and deterministic.
      const delegate = new RecordingFakeClient([ALWAYS_VALID_RESPONSE]);
      return variant === "old" ? new RecordingLiveClient({ delegate }) : new RecordingLiveClient({ delegate, modelOverride: modelIdentifier });
    },
  };

  const result = await runFullDryRun(options);

  // Exactly the one deliberately injected failure — nothing else. A
  // broader count here would mean some OTHER fixture/approach failed for
  // an unintended reason (e.g. a model mismatch), which this test must
  // not silently tolerate.
  assert.equal(result.failures.length, 1, "exactly the one deliberately injected failure, no environment-dependent side failures");

  const failure = result.failures[0]!;
  assert.equal(failure.transcriptId, targetFixtureId);
  assert.equal(failure.promptVariant, "new");
  assert.equal(failure.stage, "new-approach-orchestration");
  assert.equal(failure.reason, "simulated client-construction failure");
  assert.equal(failure.attempts, undefined, "nothing was ever captured, so attempts must be omitted, not an empty array");

  const oldCapture = result.captures.find((c) => c.transcriptId === targetFixtureId && c.promptVariant === "old");
  assert.ok(oldCapture, "old, on the same fixture/run, must be unaffected by new's makeClient failure");
});

test("omitting makeClient entirely preserves the exact original fake-client-only behavior", async () => {
  const options: DryRunOptions = {
    modelIdentifier: "claude-fake-model",
    runsPerFixturePerVariant: 1,
    scriptResponses: () => [ALWAYS_VALID_RESPONSE],
    capturedAt: fixedClock(),
    // makeClient deliberately omitted.
  };

  const result = await runFullDryRun(options);

  assert.equal(result.failures.length, 0);
  assert.equal(result.captures.length, 30); // 10 fixtures x 1 run x {old, new, new-prompt-no-snap}
});
