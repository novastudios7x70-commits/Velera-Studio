// Focused tests for oldApproach.mts: prompt reconstruction, retry
// behavior, and fallback behavior — entirely offline against a
// MinimalAnthropicClient fake, no real API calls. Run directly:
//
//   node --import tsx --test worker/scripts/eval/runner/oldApproach.test.mts

import { test } from "node:test";
import assert from "node:assert/strict";
import { buildOldPrompt, runOldApproach, buildRawRunCapture, type MinimalAnthropicClient } from "./oldApproach.mjs";
import { heuristicFallback } from "./sharedPipeline.mjs";
import { sha256PromptHash } from "./hash.mjs";
import type { Transcript, TranscriptWord } from "../../../src/lib/database.types.js";

function makeWord(text: string, startMs: number, endMs: number): TranscriptWord {
  return { text, start: startMs, end: endMs };
}

function makeTranscript(words: TranscriptWord[]): Transcript {
  return { full_text: words.map((w) => w.text).join(" "), words };
}

// A scripted fake matching MinimalAnthropicClient exactly — no production
// code or real HTTP involved. "__THROW__" simulates a thrown API error,
// mirroring the same sentinel convention newApproach.mts's
// RecordingFakeClient and production's own selectSegments.test.mts use.
function makeFakeClient(responses: string[]): MinimalAnthropicClient & { callCount: number } {
  let callIndex = 0;
  const client = {
    callCount: 0,
    messages: {
      async create() {
        client.callCount++;
        const responseText = responses[Math.min(callIndex, responses.length - 1)]!;
        callIndex++;
        if (responseText === "__THROW__") throw new Error("simulated Anthropic API failure");
        return { content: [{ type: "text", text: responseText }] };
      },
    },
  };
  return client;
}

const VALID_RESPONSE = JSON.stringify({
  segments: [
    { start_time: 0, end_time: 20, hook_type: "emotional", suggested_caption: "wow", confidence: 80 },
  ],
});

test("buildOldPrompt reconstructs the exact pre-Step-2 prompt shape", () => {
  const transcript = makeTranscript([makeWord("hello", 0, 400), makeWord("world", 400, 800)]);
  const prompt = buildOldPrompt(transcript, 30);

  // The pre-Step-2 prompt formats the transcript as flat per-word
  // timestamps — no sentence grouping, unlike "new".
  assert.ok(prompt.includes("[0.0s] hello"), "must include flat per-word timestamp formatting");
  assert.ok(prompt.includes("[0.4s] world"), "must include flat per-word timestamp formatting for every word");
  assert.ok(prompt.includes("Clip length must be between 12 and 30 seconds"), "must clamp max clip length to the short source duration");
  assert.ok(!prompt.includes("SENTENCES"), "old's transcript section must not be sentence-grouped like new's");
});

test("buildOldPrompt clamps clip length to 45 when the source is long enough", () => {
  const transcript = makeTranscript([makeWord("hi", 0, 400)]);
  const prompt = buildOldPrompt(transcript, 120);
  assert.ok(prompt.includes("Clip length must be between 12 and 45 seconds"));
});

test("runOldApproach succeeds on the first attempt without retrying", async () => {
  const transcript = makeTranscript([makeWord("hello", 0, 400), makeWord("world", 400, 800)]);
  const client = makeFakeClient([VALID_RESPONSE]);

  const result = await runOldApproach(transcript, 30, client, "claude-fake-model");

  assert.equal(client.callCount, 1, "a successful first attempt must not trigger a retry");
  assert.equal(result.usedFallback, false);
  assert.equal(result.attempts.length, 1);
  assert.equal(result.attempts[0]!.parseSucceeded, true);
  assert.equal(result.finalSegments.length, 1);
  assert.equal(result.finalSegments[0]!.start_time, 0);
  assert.equal(result.finalSegments[0]!.end_time, 20);
});

test("runOldApproach retries once when the first attempt's response fails to parse", async () => {
  const transcript = makeTranscript([makeWord("hello", 0, 400), makeWord("world", 400, 800)]);
  const client = makeFakeClient(["not valid json at all", VALID_RESPONSE]);

  const result = await runOldApproach(transcript, 30, client, "claude-fake-model");

  assert.equal(client.callCount, 2, "a failed first attempt must trigger exactly one retry");
  assert.equal(result.usedFallback, false);
  assert.equal(result.attempts.length, 2);
  assert.equal(result.attempts[0]!.parseSucceeded, false);
  assert.equal(result.attempts[1]!.parseSucceeded, true);
  assert.equal(result.finalSegments.length, 1);
});

test("runOldApproach retries once when the first attempt throws", async () => {
  const transcript = makeTranscript([makeWord("hello", 0, 400), makeWord("world", 400, 800)]);
  const client = makeFakeClient(["__THROW__", VALID_RESPONSE]);

  const result = await runOldApproach(transcript, 30, client, "claude-fake-model");

  assert.equal(client.callCount, 2);
  assert.equal(result.usedFallback, false);
  assert.equal(result.attempts[0]!.threwError, true);
  assert.equal(result.attempts[0]!.rawResponseText, null);
  assert.equal(result.attempts[0]!.errorMessage, "simulated Anthropic API failure");
  assert.equal(result.attempts[1]!.parseSucceeded, true);
});

test("runOldApproach falls back to the deterministic heuristic after two failed attempts", async () => {
  const transcript = makeTranscript([
    makeWord("hello", 0, 400),
    makeWord("world", 400, 800),
    makeWord("today", 800, 1200),
  ]);
  const client = makeFakeClient(["not json", "__THROW__"]);

  const result = await runOldApproach(transcript, 30, client, "claude-fake-model");

  assert.equal(client.callCount, 2, "must never attempt a third time");
  assert.equal(result.usedFallback, true);
  assert.equal(result.attempts.length, 2);
  assert.deepEqual(
    result.finalSegments,
    heuristicFallback("spoken", transcript, null, 30),
    "fallback output must come from the exact same reconstructed heuristicFallback() the sharedPipeline module exports",
  );
});

test("runOldApproach does not enforce the new-only duration-bounds filter", async () => {
  // A 5-second clip: below MIN_CLIP_SECONDS (12). Production's "new"
  // pipeline would filter this out; old (reconstructed from commit
  // 76be86f) never applied that filter at all.
  const shortClipResponse = JSON.stringify({
    segments: [{ start_time: 0, end_time: 5, hook_type: "emotional", suggested_caption: "short", confidence: 80 }],
  });
  const transcript = makeTranscript([makeWord("hello", 0, 400)]);
  const client = makeFakeClient([shortClipResponse]);

  const result = await runOldApproach(transcript, 30, client, "claude-fake-model");

  assert.equal(result.usedFallback, false);
  assert.equal(result.finalSegments.length, 1, "a sub-12-second clip must survive old's parsing, unlike new's");
  assert.equal(result.finalSegments[0]!.end_time - result.finalSegments[0]!.start_time, 5);
});

test("buildRawRunCapture records promptVariant \"old\" with snapping disabled", async () => {
  const transcript = makeTranscript([makeWord("hello", 0, 400)]);
  const client = makeFakeClient([VALID_RESPONSE]);
  const result = await runOldApproach(transcript, 30, client, "claude-fake-model");

  const capture = buildRawRunCapture("fixture-x", "v1", 1, "claude-fake-model", 30, result, "2026-12-05T00:00:00.000Z");

  assert.equal(capture.promptVariant, "old");
  assert.equal(capture.selectionConfig.snappingEnabled, false);
  assert.equal(capture.selectionConfig.contentType, "spoken");
  assert.equal(capture.modelIdentifier, "claude-fake-model");
  assert.equal(capture.attemptsUsed, 1);
  assert.equal(capture.attempts[0]!.promptHash, sha256PromptHash(capture.attempts[0]!.promptText));
});

test("every attempt — including after a retry — independently records the actual model and max_tokens it used", async () => {
  const transcript = makeTranscript([makeWord("hello", 0, 400), makeWord("world", 400, 800)]);
  const client = makeFakeClient(["not valid json at all", VALID_RESPONSE]);

  const result = await runOldApproach(transcript, 30, client, "a-specific-model-id");

  assert.equal(result.attempts.length, 2, "sanity check: this is actually exercising a retry, not a single attempt");
  for (const attempt of result.attempts) {
    assert.equal(attempt.model, "a-specific-model-id", "every attempt must record its own model, not assume it from elsewhere");
    assert.equal(attempt.maxTokens, 1500);
  }
});
