// Orchestrates the full evaluation matrix: 10 fixtures x {old, new} x N
// runs, plus the zero-cost new-prompt-no-snap derivation. This phase is
// strictly offline — every run here is driven by a RecordingFakeClient
// backed by scripted responses the caller supplies; nothing in this file
// constructs a real Anthropic client or reads any environment variable.
// A future, separately-authorized phase would swap the fake client for a
// real one and pass a real, explicitly-resolved model identifier — this
// file's shape already supports that without changes, since modelIdentifier
// and the response source are both caller-supplied, never assumed here.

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
  scriptResponses: (fixtureId: string, variant: "old" | "new", runNumber: number) => string[];
  capturedAt: () => string; // injectable clock, so tests can assert on a fixed timestamp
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
  // Populated as soon as attempts exist, so a failure thrown AFTER that
  // point (e.g. the request-config check below) still has them to
  // preserve — never silently discarded, per the Step 3B audit's fix.
  let attemptsSoFar: AttemptCapture[] = [];
  try {
    const responses = options.scriptResponses(fixture.id, "old", runNumber);
    const client = new RecordingFakeClient(responses);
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
  let attemptsSoFar: AttemptCapture[] = [];
  try {
    const responses = options.scriptResponses(fixture.id, "new", runNumber);
    const client = new RecordingFakeClient(responses);
    const { finalSegments } = await runNewApproach("spoken", transcript, null, maxEndSeconds, client);
    const sentences = groupIntoSentences(transcript);

    const attempts: AttemptCapture[] = client.calls.map((call, i) => {
      const parsedHere = call.rawResponseText !== null ? extractAndValidate(call.rawResponseText, maxEndSeconds, { enforceDurationBounds: true }) : null;
      return {
        attemptNumber: (i + 1) as 1 | 2,
        promptText: call.promptText,
        promptHash: call.promptHash,
        rawResponseText: call.rawResponseText,
        threwError: call.threwError,
        errorMessage: call.errorMessage,
        parseSucceeded: parsedHere !== null,
      };
    });
    attemptsSoFar = attempts;

    // "New" calls real production code, which always sends
    // `model: env.anthropicModel` — read internally, from an environment
    // variable this runner must not read (see newApproach.mts's
    // RequestConfigExpectation doc comment). No `model` expectation is
    // passed here: this honestly reports that limitation rather than
    // working around it by reading the env var ourselves. max_tokens IS
    // a literal production never reads from the environment, so it is
    // fully validated.
    const configErrors = validateRequestConfig(client.calls, { maxTokens: EXPECTED_MAX_TOKENS });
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
