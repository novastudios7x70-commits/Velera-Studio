// Focused tests for newApproach.mts: raw-response capture, prompt
// hashing, and run metadata, driven through REAL, unmodified production
// selectSegments() via RecordingFakeClient — never a real API call. Run
// directly:
//
//   node --import tsx --test worker/scripts/eval/runner/newApproach.test.mts

import { test } from "node:test";
import assert from "node:assert/strict";
import { RecordingFakeClient, runNewApproach, toAttemptCaptures, buildRawRunCapture, validateRequestConfig, EXPECTED_MAX_TOKENS } from "./newApproach.mjs";
import { RecordingLiveClient } from "./liveClient.mjs";
import { sha256PromptHash } from "./hash.mjs";
import type { Transcript, TranscriptWord } from "../../../src/lib/database.types.js";

function makeWord(text: string, startMs: number, endMs: number): TranscriptWord {
  return { text, start: startMs, end: endMs };
}

function makeTranscript(words: TranscriptWord[]): Transcript {
  return { full_text: words.map((w) => w.text).join(" "), words };
}

const VALID_RESPONSE = JSON.stringify({
  segments: [
    { start_time: 0, end_time: 20, hook_type: "emotional", suggested_caption: "wow", confidence: 80 },
  ],
});

test("RecordingFakeClient rejects an empty response queue", () => {
  assert.throws(() => new RecordingFakeClient([]));
});

test("runNewApproach captures the exact prompt text and raw response for a single attempt", async () => {
  const transcript = makeTranscript([
    makeWord("Hello", 0, 400),
    makeWord("world.", 400, 800),
    makeWord("More", 1100, 1500),
    makeWord("content", 1500, 1900),
    makeWord("here.", 1900, 2300),
  ]);
  const client = new RecordingFakeClient([VALID_RESPONSE]);

  const { finalSegments, calls } = await runNewApproach("spoken", transcript, null, 30, client);

  assert.equal(calls.length, 1, "a successful first attempt must not trigger a retry");
  assert.equal(calls[0]!.rawResponseText, VALID_RESPONSE, "the raw response must be captured byte-for-byte");
  assert.ok(calls[0]!.promptText.length > 0);
  assert.equal(calls[0]!.threwError, false);
  // selectSegments() snaps the result against sentence boundaries, so the
  // raw [0,20] may differ slightly from finalSegments — only the capture
  // mechanism itself is under test here, not snap behavior (see
  // noSnapAblation.test.mts for that).
  assert.equal(finalSegments.length, 1);
});

test("runNewApproach's prompt hash matches an independent sha256 of the exact captured prompt", async () => {
  const transcript = makeTranscript([makeWord("Hello", 0, 400), makeWord("world.", 400, 800)]);
  const client = new RecordingFakeClient([VALID_RESPONSE]);

  await runNewApproach("spoken", transcript, null, 30, client);

  const call = client.calls[0]!;
  assert.equal(call.promptHash, sha256PromptHash(call.promptText));
});

test("runNewApproach records a retry when the first attempt throws", async () => {
  const transcript = makeTranscript([makeWord("Hello", 0, 400), makeWord("world.", 400, 800)]);
  const client = new RecordingFakeClient(["__THROW__", VALID_RESPONSE]);

  const { calls } = await runNewApproach("spoken", transcript, null, 30, client);

  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.threwError, true);
  assert.equal(calls[0]!.rawResponseText, null);
  assert.equal(calls[0]!.errorMessage, "simulated Anthropic API failure");
  assert.equal(calls[1]!.threwError, false);
  assert.equal(calls[1]!.rawResponseText, VALID_RESPONSE);
});

test("runNewApproach falls back to production's real heuristicFallback() after two failed attempts", async () => {
  const transcript = makeTranscript([
    makeWord("Hello", 0, 400),
    makeWord("world.", 400, 800),
    makeWord("More", 1100, 1500),
    makeWord("content", 1500, 1900),
    makeWord("here.", 1900, 2300),
  ]);
  const client = new RecordingFakeClient(["not json", "__THROW__"]);

  const { finalSegments, calls } = await runNewApproach("spoken", transcript, null, 30, client);

  assert.equal(calls.length, 2, "must never attempt a third time");
  // Production's heuristicFallback() for spoken content always returns 3
  // chunks (filtered to those >= 1 second) — this just confirms real
  // production fallback logic actually ran, not any reconstruction here.
  assert.ok(finalSegments.length > 0);
});

test("every attempt — including after a retry — independently records the actual model and max_tokens it used", async () => {
  // Production's real selectSegments() always sends `model:
  // env.anthropicModel` internally — this test must not read that env
  // var itself (forbidden), so it uses RecordingLiveClient's override to
  // pin "new"'s actual model to a known value, the same mechanism
  // runSelection.mts's default construction now uses unconditionally.
  const transcript = makeTranscript([
    makeWord("Hello", 0, 400),
    makeWord("world.", 400, 800),
    makeWord("More", 1100, 1500),
    makeWord("content", 1500, 1900),
    makeWord("here.", 1900, 2300),
  ]);
  const delegate = new RecordingFakeClient(["not valid json at all", VALID_RESPONSE]);
  const client = new RecordingLiveClient({ delegate, modelOverride: "a-specific-model-id" });

  const { calls } = await runNewApproach("spoken", transcript, null, 30, client);

  assert.equal(calls.length, 2, "sanity check: this is actually exercising a retry, not a single attempt");
  for (const call of calls) {
    assert.equal(call.model, "a-specific-model-id", "every attempt must record its own actual model, not assume it from elsewhere");
    assert.equal(call.maxTokens, 1500);
  }
});

test("toAttemptCaptures maps each recorded call 1:1, numbering attempts from 1", async () => {
  const transcript = makeTranscript([makeWord("Hello", 0, 400), makeWord("world.", 400, 800)]);
  const client = new RecordingFakeClient(["__THROW__", VALID_RESPONSE]);
  await runNewApproach("spoken", transcript, null, 30, client);

  const attempts = toAttemptCaptures(client.calls);

  assert.equal(attempts.length, 2);
  assert.equal(attempts[0]!.attemptNumber, 1);
  assert.equal(attempts[1]!.attemptNumber, 2);
  assert.equal(attempts[0]!.threwError, true);
  assert.equal(attempts[1]!.rawResponseText, VALID_RESPONSE);
  // Deliberately left false here — see toAttemptCaptures' own doc comment:
  // the orchestrator (runSelection.mts) overwrites this using
  // extractAndValidate(), since this function alone doesn't have the
  // sentence list needed to parse fully.
  assert.equal(attempts[0]!.parseSucceeded, false);
  assert.equal(attempts[1]!.parseSucceeded, false);
  // model/maxTokens must be carried straight through from the recorded
  // calls, not dropped — this is exactly the field the Step 3C review
  // found missing before this fix.
  assert.equal(attempts[0]!.model, client.calls[0]!.model);
  assert.equal(attempts[0]!.maxTokens, client.calls[0]!.maxTokens);
  assert.equal(attempts[1]!.model, client.calls[1]!.model);
});

test("buildRawRunCapture records promptVariant \"new\" with snapping enabled and preserves run metadata", () => {
  const attempts = toAttemptCaptures([
    { promptText: "p", promptHash: sha256PromptHash("p"), model: "claude-fake-model", maxTokens: 1500, rawResponseText: VALID_RESPONSE, threwError: false },
  ]);
  const finalSegments = [{ start_time: 0, end_time: 20, hook_type: "emotional" as const, suggested_caption: "wow", confidence: 80 }];

  const capture = buildRawRunCapture("fixture-x", "v1", 2, "claude-fake-model", 30, attempts, false, finalSegments, "2026-12-05T00:00:00.000Z");

  assert.equal(capture.transcriptId, "fixture-x");
  assert.equal(capture.fixtureVersion, "v1");
  assert.equal(capture.promptVariant, "new");
  assert.equal(capture.runNumber, 2);
  assert.equal(capture.modelIdentifier, "claude-fake-model");
  assert.equal(capture.selectionConfig.snappingEnabled, true);
  assert.equal(capture.selectionConfig.contentType, "spoken");
  assert.equal(capture.attemptsUsed, 1);
  assert.equal(capture.usedFallback, false);
  assert.equal(capture.capturedAt, "2026-12-05T00:00:00.000Z");
  assert.deepEqual(capture.finalSegments, finalSegments);
});

// --- No-text-block response handling ---

test("RecordingFakeClient's \"__NO_TEXT_BLOCK__\" sentinel resolves with no text content block, not a thrown error", async () => {
  const transcript = makeTranscript([makeWord("Hello", 0, 400), makeWord("world.", 400, 800)]);
  const client = new RecordingFakeClient(["__NO_TEXT_BLOCK__", VALID_RESPONSE]);

  const { calls } = await runNewApproach("spoken", transcript, null, 30, client);

  assert.equal(calls.length, 2, "production's own `if (!textBlock) continue;` path must trigger a retry, same as any other unusable attempt");
  assert.equal(calls[0]!.threwError, false, "a no-text-block response is not a thrown error");
  assert.equal(calls[0]!.rawResponseText, null);
  assert.equal(calls[1]!.rawResponseText, VALID_RESPONSE);
});

// --- Request parameter capture and validation ---

test("validateRequestConfig passes when every call's actual request matches the expected configuration", async () => {
  const transcript = makeTranscript([makeWord("Hello", 0, 400), makeWord("world.", 400, 800)]);
  const client = new RecordingFakeClient([VALID_RESPONSE]);
  await runNewApproach("spoken", transcript, null, 30, client);

  const errors = validateRequestConfig(client.calls, { maxTokens: EXPECTED_MAX_TOKENS });
  assert.deepEqual(errors, []);
  // The actual model string production sent really was captured (not
  // merely assumed) — but see the next test for why its VALUE can never
  // be asserted against a specific expectation in this phase.
  assert.equal(typeof client.calls[0]!.model, "string");
  assert.ok(client.calls[0]!.model.length > 0);
});

test("validateRequestConfig flags a max_tokens mismatch — a value this runner never derives from an environment variable", () => {
  const calls = [{ promptText: "p", promptHash: "h", model: "claude-whatever", maxTokens: 999, rawResponseText: "r", threwError: false }];
  const errors = validateRequestConfig(calls, { maxTokens: EXPECTED_MAX_TOKENS });
  assert.ok(errors.some((e) => e.includes("max_tokens 999 does not match expected 1500")));
});

test("validateRequestConfig flags an empty/missing model even when no specific model is expected", () => {
  const calls = [{ promptText: "p", promptHash: "h", model: "", maxTokens: EXPECTED_MAX_TOKENS, rawResponseText: "r", threwError: false }];
  const errors = validateRequestConfig(calls, { maxTokens: EXPECTED_MAX_TOKENS });
  assert.ok(errors.some((e) => e.includes("model must be a non-empty string")));
});

test("validateRequestConfig asserts model equality only when an expected model value is explicitly supplied (old's case)", () => {
  const calls = [{ promptText: "p", promptHash: "h", model: "claude-fake-model", maxTokens: EXPECTED_MAX_TOKENS, rawResponseText: "r", threwError: false }];
  assert.deepEqual(validateRequestConfig(calls, { model: "claude-fake-model", maxTokens: EXPECTED_MAX_TOKENS }), []);

  const mismatched = validateRequestConfig(calls, { model: "a-different-model", maxTokens: EXPECTED_MAX_TOKENS });
  assert.ok(mismatched.some((e) => e.includes('does not match expected "a-different-model"')));
});

test("validateRequestConfig does NOT assert model equality for \"new\" — honestly reflects that production reads it from an environment variable this runner must not read", () => {
  const calls = [{ promptText: "p", promptHash: "h", model: "literally-anything", maxTokens: EXPECTED_MAX_TOKENS, rawResponseText: "r", threwError: false }];
  // No `model` key in the expectation at all — this is the documented,
  // deliberate limitation (see RequestConfigExpectation's doc comment),
  // not an oversight: any string passes, since there is no way to know
  // the real expected value without reading env.anthropicModel.
  assert.deepEqual(validateRequestConfig(calls, { maxTokens: EXPECTED_MAX_TOKENS }), []);
});
