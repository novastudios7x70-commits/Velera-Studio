// Runs the CURRENT ("new") approach through production selectSegments()
// itself — unmodified, imported directly — via its injectable `client`
// parameter (added in Step 2 for exactly this kind of testing). No
// production code is touched or reimplemented here: the recording client
// below is purely an observer wrapped around whatever backs it (a
// scripted fake response queue in this phase; a real Anthropic client in
// a future, separately-authorized phase this file does not build).

import Anthropic from "@anthropic-ai/sdk";
import { selectSegments } from "../../../src/pipeline/selectSegments.js";
import type { AudioAnalysis, ContentType, SelectedSegment, Transcript } from "../../../src/lib/database.types.js";
import { sha256PromptHash } from "./hash.mjs";
import type { AttemptCapture, RawRunCapture } from "./types.mjs";

// Same type selectSegments()'s own test suite uses to inject a fake
// client — recovered via Parameters<> rather than exporting an
// implementation-detail type from production just for this. NonNullable
// because the production parameter has a default value (`= anthropic`),
// which makes TypeScript widen its recorded parameter type to include
// `| undefined`; the client itself is never actually optional here.
// Exported so liveClient.mts can build a client wrapper that structurally
// satisfies the exact same seam production's own selectSegments() takes —
// a REAL Anthropic client instance (production's own `= anthropic`
// default) already satisfies this type, since it's recovered from that
// same default's type.
export type AnthropicMessagesClient = NonNullable<Parameters<typeof selectSegments>[4]>;

// The shape both RecordingFakeClient and liveClient.mts's RecordingLiveClient
// implement: something that can stand in for the real Anthropic client AND
// exposes a `calls` log the orchestrator (runSelection.mts) reads directly.
// Letting runSelection.mts depend on this interface instead of the
// concrete RecordingFakeClient class is what makes client construction
// injectable (DryRunOptions.makeClient) without this file needing to know
// anything about liveClient.mts.
export interface RecordingClient {
  readonly calls: RecordedCall[];
  readonly messages: AnthropicMessagesClient["messages"];
}

export interface RecordedCall {
  promptText: string;
  promptHash: string;
  // The ACTUAL request parameters this call received — not what calling
  // code merely intended to send. Captured unconditionally (even on a
  // simulated throw or no-text-block response), since the request itself
  // was genuinely made before any of that happened. See
  // validateRequestConfig() below for what these are checked against.
  model: string;
  maxTokens: number;
  rawResponseText: string | null;
  threwError: boolean;
  errorMessage?: string;
}

// The literal `max_tokens: 1500` both old's reconstruction
// (oldApproach.mts) and current production (selectSegments.ts) hardcode
// — mirrored here, the same way MAX_CLIP_SECONDS is mirrored in
// sharedPipeline.mts, as the one value every approach's request is
// expected to actually send.
export const EXPECTED_MAX_TOKENS = 1500;

export interface RequestConfigExpectation {
  // Omitted for "new": production's real selectSegments() always sends
  // `model: env.anthropicModel`, read internally from an environment
  // variable this runner is explicitly forbidden from reading (see this
  // file's header and runSelection.mts's call site). There is therefore
  // no way to know an expected value for "new" without reading that env
  // var ourselves to work around the limitation — which the task
  // explicitly prohibits. When omitted, only non-empty-string sanity is
  // checked, never equality. For "old", the reconstruction builds the
  // request itself (see oldApproach.mts), so its intended model value
  // (options.modelIdentifier) IS known and should be passed here.
  model?: string;
  maxTokens: number;
}

/**
 * Validates what a RecordingFakeClient's calls ACTUALLY received as
 * request parameters, not what calling code merely intended to send —
 * catching a real bug (the wrong max_tokens, or a model value that
 * silently failed to thread through) rather than trusting the call
 * site's own construction of the request object. See
 * RequestConfigExpectation's `model` field for why "new"'s model value
 * can only ever be sanity-checked here, never asserted equal to a
 * specific expected value, in this offline, env-value-free phase.
 */
export function validateRequestConfig(calls: RecordedCall[], expected: RequestConfigExpectation): string[] {
  const errors: string[] = [];
  calls.forEach((call, i) => {
    if (typeof call.model !== "string" || call.model.length === 0) {
      errors.push(`attempt ${i + 1}: model must be a non-empty string (got: ${JSON.stringify(call.model)})`);
    } else if (expected.model !== undefined && call.model !== expected.model) {
      errors.push(`attempt ${i + 1}: model "${call.model}" does not match expected "${expected.model}"`);
    }
    if (call.maxTokens !== expected.maxTokens) {
      errors.push(`attempt ${i + 1}: max_tokens ${call.maxTokens} does not match expected ${expected.maxTokens}`);
    }
  });
  return errors;
}

/**
 * Wraps a scripted response queue as an Anthropic-shaped client, recording
 * every call's exact prompt, actual request parameters, and raw response
 * text as production's own selectSegments() makes them — this is how
 * "the exact request prompt, the raw response, the number of attempts"
 * get captured for "new" without touching selectSegments.ts itself.
 *
 * `responses` is consumed in order, one per call; `"__THROW__"` simulates
 * a thrown API failure (mirrors the same sentinel convention
 * selectSegments.test.mts already uses); `"__NO_TEXT_BLOCK__"` simulates
 * a response that resolves normally but contains no text content block
 * at all — production's `if (!textBlock) continue;` path. If more calls
 * happen than responses were supplied, the last response is reused —
 * matching selectSegments.test.mts's makeFakeClient() convention exactly,
 * so a 2-attempt loop only needs one scripted failure to exercise a retry.
 */
export class RecordingFakeClient implements RecordingClient {
  readonly calls: RecordedCall[] = [];
  private callIndex = 0;

  constructor(private readonly responses: string[]) {
    if (responses.length === 0) throw new Error("RecordingFakeClient requires at least one scripted response");
  }

  get messages(): AnthropicMessagesClient["messages"] {
    return {
      create: async (params: { model: string; max_tokens: number; messages: { content: string }[] }) => {
        const promptText = params.messages[0]!.content;
        const promptHash = sha256PromptHash(promptText);
        const model = params.model;
        const maxTokens = params.max_tokens;
        const responseText = this.responses[Math.min(this.callIndex, this.responses.length - 1)]!;
        this.callIndex++;

        if (responseText === "__THROW__") {
          this.calls.push({ promptText, promptHash, model, maxTokens, rawResponseText: null, threwError: true, errorMessage: "simulated Anthropic API failure" });
          throw new Error("simulated Anthropic API failure");
        }

        if (responseText === "__NO_TEXT_BLOCK__") {
          this.calls.push({ promptText, promptHash, model, maxTokens, rawResponseText: null, threwError: false });
          return { content: [] } as unknown as Anthropic.Message;
        }

        this.calls.push({ promptText, promptHash, model, maxTokens, rawResponseText: responseText, threwError: false });
        return { content: [{ type: "text" as const, text: responseText }] } as unknown as Anthropic.Message;
      },
    } as unknown as AnthropicMessagesClient["messages"];
  }
}

export interface RunNewApproachResult {
  finalSegments: SelectedSegment[];
  calls: RecordedCall[];
}

/**
 * Calls REAL, unmodified production selectSegments() with a
 * RecordingFakeClient standing in for the real Anthropic client. The
 * returned finalSegments are exactly what production itself produced
 * (snapped, duration-filtered, or the real heuristicFallback() output) —
 * nothing here reimplements any of that.
 */
export async function runNewApproach(
  contentType: ContentType,
  transcript: Transcript | null,
  audioAnalysis: AudioAnalysis | null,
  maxEndSeconds: number,
  client: RecordingClient,
): Promise<RunNewApproachResult> {
  const finalSegments = await selectSegments(contentType, transcript, audioAnalysis, maxEndSeconds, client);
  return { finalSegments, calls: client.calls };
}

/**
 * Builds the AttemptCapture[] for a "new" run from the recording client's
 * call log, matching AttemptCapture's shape exactly (promptHash per
 * attempt, parseSucceeded inferred from whether the final result could
 * plausibly have come from that attempt — see newApproach.test.mts for
 * why attempt count alone, not a guess about parse success, is what
 * downstream fallback detection actually relies on).
 */
export function toAttemptCaptures(calls: RecordedCall[]): AttemptCapture[] {
  return calls.map((call, i) => ({
    attemptNumber: (i + 1) as 1 | 2,
    promptText: call.promptText,
    promptHash: call.promptHash,
    model: call.model,
    maxTokens: call.maxTokens,
    rawResponseText: call.rawResponseText,
    threwError: call.threwError,
    errorMessage: call.errorMessage,
    // Whether THIS attempt's own response, parsed the "new" way, produced
    // a usable result — computed by the caller (runSelection.mts), which
    // has access to extractAndValidate() and the sentence list; left
    // false here and overwritten there, since this function only sees
    // the raw text, not the sentence boundaries needed to parse it fully.
    parseSucceeded: false,
  }));
}

export function buildRawRunCapture(
  transcriptId: string,
  fixtureVersion: string,
  runNumber: number,
  modelIdentifier: string,
  maxEndSeconds: number,
  attempts: AttemptCapture[],
  usedFallback: boolean,
  finalSegments: SelectedSegment[],
  capturedAt: string,
): RawRunCapture {
  return {
    transcriptId,
    fixtureVersion,
    promptVariant: "new",
    runNumber,
    modelIdentifier,
    selectionConfig: { contentType: "spoken", maxEndSeconds, snappingEnabled: true },
    attempts,
    attemptsUsed: attempts.length as 1 | 2,
    usedFallback,
    finalSegments,
    capturedAt,
  };
}
