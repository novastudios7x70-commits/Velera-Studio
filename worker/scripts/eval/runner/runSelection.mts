// Orchestrates the full evaluation matrix: 10 fixtures x {old, new} x N
// runs, plus the zero-cost new-prompt-no-snap derivation. This phase is
// strictly offline — by default every run here is driven by a
// RecordingFakeClient backed by scripted responses the caller supplies;
// nothing in this file constructs a real Anthropic client or reads any
// environment variable. Client CONSTRUCTION is injectable
// (DryRunOptions.makeClient) so a future, separately-authorized live phase
// can supply a RecordingLiveClient (liveClient.mts) wrapping a real,
// already-constructed Anthropic client instead — this file never builds
// that client itself, and the default (fake) path remains fully
// functional and unchanged when makeClient is omitted.
//
// Model consistency: "old" has always used options.modelIdentifier
// directly (it builds its own request). "new" calls real production
// code, which otherwise sends `model: env.anthropicModel` — so, by
// default (no makeClient), this file now ALWAYS wraps "new"'s client in
// a RecordingLiveClient that overrides the model to options.modelIdentifier
// too, in both the default fake-client path and a future live one. This
// means the same explicit model reaches both approaches unconditionally,
// not just by convention in how a caller happens to write makeClient —
// and makeClient itself now receives modelIdentifier as an explicit
// argument, so a custom live implementation has it directly rather than
// needing to close over DryRunOptions itself.

import { FIXTURES } from "../fixtures/index.mjs";
import { fixtureToTranscript, maxEndSecondsFor } from "./fixtureTranscript.mjs";
import { runOldApproach, buildRawRunCapture as buildOldRawRunCapture } from "./oldApproach.mjs";
import {
  RecordingFakeClient,
  runNewApproach,
  buildRawRunCapture as buildNewRawRunCapture,
  validateRequestConfig,
  EXPECTED_MAX_TOKENS,
} from "./newApproach.mjs";
import type { RecordingClient } from "./newApproach.mjs";
import { RecordingLiveClient } from "./liveClient.mjs";
import { deriveNoSnapResult, replayNewPipeline } from "./noSnapAblation.mjs";
import { extractAndValidate, groupIntoSentences } from "./sharedPipeline.mjs";
import type { AttemptCapture, RawResultsFile, RawRunCapture, RunFailure } from "./types.mjs";
import type { Fixture } from "../fixtures/types.mjs";
import type { Transcript } from "../../../src/lib/database.types.js";

export interface DryRunOptions {
  modelIdentifier: string;
  runsPerFixturePerVariant: number;
  // Supplies the scripted response queue for one (fixture, variant, run).
  // Each element simulates one attempt's raw response text; "__THROW__"
  // simulates a thrown API error on that attempt, "__NO_TEXT_BLOCK__" a
  // response with no text content block at all — see RecordingFakeClient.
  // Ignored for a given (fixtureId, variant, runNumber) when makeClient
  // supplies its own client for that call instead.
  scriptResponses: (fixtureId: string, variant: "old" | "new", runNumber: number) => string[];
  capturedAt: () => string; // injectable clock, so tests can assert on a fixed timestamp
  // Optional injection point for client construction. Omitted (the
  // default, and every existing call site's behavior): builds a
  // RecordingFakeClient from scriptResponses() — for "new", wrapped in a
  // RecordingLiveClient overriding the model to modelIdentifier (see
  // header comment) — the fake-client workflow this whole phase relies
  // on, left fully functional. Supplied: called once per (fixtureId,
  // variant, runNumber, modelIdentifier) instead of the default
  // construction, so a future live entry point can hand back a
  // RecordingLiveClient wrapping a real client — this file itself never
  // decides which, never constructs a real client, and never reads
  // process.env either way. modelIdentifier is passed explicitly (the
  // SAME value for both "old" and "new" calls — it's the same
  // options.modelIdentifier both times) so a live implementation never
  // needs to independently close over it to stay consistent.
  makeClient?: (fixtureId: string, variant: "old" | "new", runNumber: number, modelIdentifier: string) => RecordingClient;
}

// Reconstructs AttemptCapture[] from a client's raw call log — the same
// mapping runOneNew()'s normal path already needed, factored out so the
// catch-block recovery below (see runOneOld()/runOneNew()) can reuse it
// verbatim instead of duplicating the parse logic. Exported so the mapping
// itself can be tested directly in isolation (see runSelection.test.mts).
export function recoverAttemptsFromCalls(
  calls: RecordingClient["calls"],
  maxEndSeconds: number,
  enforceDurationBounds: boolean,
): AttemptCapture[] {
  return calls.map((call, i) => {
    const parsedHere = call.rawResponseText !== null ? extractAndValidate(call.rawResponseText, maxEndSeconds, { enforceDurationBounds }) : null;
    return {
      attemptNumber: (i + 1) as 1 | 2,
      promptText: call.promptText,
      promptHash: call.promptHash,
      model: call.model,
      maxTokens: call.maxTokens,
      rawResponseText: call.rawResponseText,
      threwError: call.threwError,
      errorMessage: call.errorMessage,
      parseSucceeded: parsedHere !== null,
    };
  });
}

// Thrown at a specific checkpoint (request-config validation, the
// equivalence cross-check) to carry a precise `stage` name through to
// pushFailure() without restructuring the try/catch around each run —
// falling back to a generic "<variant>-approach-orchestration" stage for
// anything else unexpected (e.g. RecordingFakeClient itself failing to
// construct). This is what keeps "a normal per-attempt parse failure
// inside the 2-attempt loop" (never a RunFailure — it's just an
// AttemptCapture with parseSucceeded:false inside a successful capture)
// distinguishable from "an orchestration-level or equivalence-check
// failure" (always a RunFailure, always with a specific stage name).
export class StageError extends Error {
  constructor(public readonly stage: string, message: string) {
    super(message);
    this.name = "StageError";
  }
}

// Exported so the attempt-preservation contract can be tested directly
// and precisely (see runSelection.test.mts) — given a correct
// reconstruction, the full runFullDryRun() path has no reachable way to
// produce an orchestration-level RunFailure AFTER attempts already exist
// (the equivalence check and request-config validation only fail on a
// genuine defect, which a correct system should never exhibit), so the
// preservation mechanism itself is verified here rather than via a
// contrived end-to-end failure.
export function pushFailure(
  failures: RunFailure[],
  transcriptId: string,
  promptVariant: RunFailure["promptVariant"],
  runNumber: number,
  fallbackStage: string,
  err: unknown,
  capturedAt: string,
  attempts: AttemptCapture[],
): void {
  failures.push({
    transcriptId,
    promptVariant,
    runNumber,
    stage: err instanceof StageError ? err.stage : fallbackStage,
    reason: err instanceof Error ? err.message : String(err),
    // Never an empty array — see types.mts's RunFailure doc comment.
    attempts: attempts.length > 0 ? attempts : undefined,
    capturedAt,
  });
}

async function runOneOld(
  fixture: Fixture,
  transcript: Transcript,
  maxEndSeconds: number,
  runNumber: number,
  options: DryRunOptions,
  captures: RawRunCapture[],
  failures: RunFailure[],
): Promise<void> {
  const capturedAt = options.capturedAt();
  // Hoisted OUTSIDE the try block (not declared with `const` inside it) so
  // the catch block below can still reach whatever the client had already
  // recorded even if an exception occurred before the normal attempts-
  // assignment line ever ran — see recoverAttemptsFromCalls() below. This
  // closes the defensive gap the Step 3C review identified: previously,
  // `client` existed only inside the try block's scope, so there was no
  // way to recover its `.calls` log from the catch block at all.
  let client: RecordingClient | undefined;
  // Populated as soon as attempts exist, so a failure thrown AFTER that
  // point (e.g. the request-config check below) still has them to
  // preserve — never silently discarded, per the Step 3B audit's fix.
  let attemptsSoFar: AttemptCapture[] = [];
  try {
    client = options.makeClient
      ? options.makeClient(fixture.id, "old", runNumber, options.modelIdentifier)
      : new RecordingFakeClient(options.scriptResponses(fixture.id, "old", runNumber));
    const result = await runOldApproach(transcript, maxEndSeconds, client, options.modelIdentifier);
    attemptsSoFar = result.attempts;

    // "Old" builds its own request (see oldApproach.mts), so its
    // intended model value IS known here — full validation, both fields.
    const configErrors = validateRequestConfig(client.calls, { model: options.modelIdentifier, maxTokens: EXPECTED_MAX_TOKENS });
    if (configErrors.length > 0) {
      throw new StageError("old-request-config-validation", `request configuration mismatch: ${configErrors.join("; ")}`);
    }

    captures.push(buildOldRawRunCapture(fixture.id, fixture.version, runNumber, options.modelIdentifier, maxEndSeconds, result, capturedAt));
  } catch (err) {
    // Best-effort recovery: if nothing set attemptsSoFar through the
    // normal path (runOldApproach() itself never got to return — not
    // reachable with today's correct runOldApproach(), which catches
    // every per-attempt failure internally and always returns normally,
    // but defended against regardless), fall back to whatever the client
    // itself already logged. "old" never enforces duration bounds.
    if (attemptsSoFar.length === 0 && client) {
      attemptsSoFar = recoverAttemptsFromCalls(client.calls, maxEndSeconds, false);
    }
    pushFailure(failures, fixture.id, "old", runNumber, "old-approach-orchestration", err, capturedAt, attemptsSoFar);
  }
}

async function runOneNew(
  fixture: Fixture,
  transcript: Transcript,
  maxEndSeconds: number,
  runNumber: number,
  options: DryRunOptions,
  captures: RawRunCapture[],
  failures: RunFailure[],
): Promise<RawRunCapture | null> {
  const capturedAt = options.capturedAt();
  // Hoisted outside the try block for the same reason as runOneOld() —
  // see that function's comment.
  let client: RecordingClient | undefined;
  let attemptsSoFar: AttemptCapture[] = [];
  try {
    // "New" calls real production code, which otherwise always sends
    // `model: env.anthropicModel` — read internally, from an environment
    // variable this runner must not read. Rather than leaving "new"'s
    // model up to whatever that happens to resolve to, the DEFAULT
    // construction here always wraps the fake delegate in a
    // RecordingLiveClient overriding the model to options.modelIdentifier
    // — the same value "old" already uses directly. This is what makes
    // model consistency between old and new unconditional rather than a
    // convention a caller's makeClient has to remember to honor; a
    // supplied makeClient is trusted to do the same (and
    // validateRequestConfig below now checks it either way).
    client = options.makeClient
      ? options.makeClient(fixture.id, "new", runNumber, options.modelIdentifier)
      : new RecordingLiveClient({ delegate: new RecordingFakeClient(options.scriptResponses(fixture.id, "new", runNumber)), modelOverride: options.modelIdentifier });
    const { finalSegments } = await runNewApproach("spoken", transcript, null, maxEndSeconds, client);
    const sentences = groupIntoSentences(transcript);

    // "new" always enforces duration bounds, matching production's own
    // filter — see recoverAttemptsFromCalls()'s shared logic.
    const attempts = recoverAttemptsFromCalls(client.calls, maxEndSeconds, true);
    attemptsSoFar = attempts;

    // Now fully validated, both fields — the model override above (or a
    // correctly-written makeClient) means options.modelIdentifier IS the
    // value "new" actually sent, the same guarantee "old" has always had.
    // A mismatch here means the actual request diverged from what was
    // configured — exactly the "could a live run accidentally use
    // different models for old and new" risk the Step 3C review raised.
    const configErrors = validateRequestConfig(client.calls, { model: options.modelIdentifier, maxTokens: EXPECTED_MAX_TOKENS });
    if (configErrors.length > 0) {
      throw new StageError("new-request-config-validation", `request configuration mismatch: ${configErrors.join("; ")}`);
    }

    const lastAttempt = attempts[attempts.length - 1]!;
    const usedFallback = attempts.length === 2 ? !lastAttempt.parseSucceeded : false;

    // Defensive equivalence cross-check (item 5's fidelity guarantee,
    // enforced at runtime for every run, not only in the dedicated test):
    // if we believe this run was NOT a fallback, replaying the last
    // attempt's raw response through our own reconstruction (snapping
    // enabled) must reproduce EXACTLY what real production returned. A
    // mismatch means either our reconstruction or our fallback inference
    // is wrong — never silently trust the capture in that case.
    if (!usedFallback) {
      const replayed = replayNewPipeline(lastAttempt.rawResponseText ?? "", sentences, maxEndSeconds, { snappingEnabled: true });
      if (JSON.stringify(replayed) !== JSON.stringify(finalSegments)) {
        throw new StageError(
          "new-approach-equivalence-check",
          `new-approach equivalence check failed for ${fixture.id} run ${runNumber}: replaying the captured raw response did not reproduce production's actual output`,
        );
      }
    }

    const capture = buildNewRawRunCapture(fixture.id, fixture.version, runNumber, options.modelIdentifier, maxEndSeconds, attempts, usedFallback, finalSegments, capturedAt);
    captures.push(capture);
    return capture;
  } catch (err) {
    // Same best-effort recovery as runOneOld() — not reachable with
    // today's correct runNewApproach() (production catches every
    // per-attempt failure internally), but defended against regardless.
    if (attemptsSoFar.length === 0 && client) {
      attemptsSoFar = recoverAttemptsFromCalls(client.calls, maxEndSeconds, true);
    }
    pushFailure(failures, fixture.id, "new", runNumber, "new-approach-orchestration", err, capturedAt, attemptsSoFar);
    return null;
  }
}

/**
 * Runs the full primary matrix (fixtures x {old, new} x runsPerFixturePerVariant)
 * entirely offline against scripted fake responses, then derives the
 * new-prompt-no-snap ablation from every successfully-captured "new" run
 * at zero additional cost. Returns both successful captures and any
 * unexpected failures — never silently drops a failed run, and never
 * folds a failure into the captures array.
 */
export async function runFullDryRun(options: DryRunOptions): Promise<RawResultsFile> {
  const captures: RawRunCapture[] = [];
  const failures: RunFailure[] = [];

  for (const fixture of FIXTURES) {
    const transcript = fixtureToTranscript(fixture);
    const maxEndSeconds = maxEndSecondsFor(transcript);

    for (let runNumber = 1; runNumber <= options.runsPerFixturePerVariant; runNumber++) {
      await runOneOld(fixture, transcript, maxEndSeconds, runNumber, options, captures, failures);
      const newCapture = await runOneNew(fixture, transcript, maxEndSeconds, runNumber, options, captures, failures);

      if (newCapture) {
        const capturedAt = options.capturedAt();
        try {
          captures.push(deriveNoSnapResult(newCapture, transcript));
        } catch (err) {
          // The source "new" capture's own attempts are exactly the raw
          // data relevant to diagnosing a derivation failure — preserved
          // here rather than discarded, same as the other two call sites.
          pushFailure(failures, fixture.id, "new-prompt-no-snap", runNumber, "no-snap-derivation", err, capturedAt, newCapture.attempts);
        }
      }
    }
  }

  return { captures, failures };
}
