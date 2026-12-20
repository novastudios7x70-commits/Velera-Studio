// Types for UNSCORED raw run data — captured by the Step 3B runner, before
// any human scoring happens. Deliberately a SEPARATE type hierarchy from
// ../results/types.mts's SegmentEvaluation/RunEvaluation (the SCORED,
// validated schema): a RawRunCapture has no scores field at all, so it is
// structurally impossible to mistake one for the other, and impossible to
// "accidentally" satisfy the scored schema's required 1-5 integer score
// fields with placeholder data. See ../runner/convertToEvaluation.mts for
// the only sanctioned path from a RawRunCapture to a scored record — it
// requires real scores to be passed in; nothing in this file or elsewhere
// in runner/ invents one.

import type { PromptVariant, SelectionConfig } from "../results/types.mjs";
import type { SelectedSegment } from "../../../src/lib/database.types.js";

// A capture of one real (or, in this phase, fake-client) Anthropic
// request/response pair within a run's attempt loop.
export interface AttemptCapture {
  attemptNumber: 1 | 2;
  // The exact text of the prompt sent — identical across every attempt
  // within one run, but recorded per attempt anyway so each AttemptCapture
  // is independently self-describing.
  promptText: string;
  promptHash: string; // sha256 hex digest of promptText — see hash.mts
  // The ACTUAL model/max_tokens this attempt's underlying client received
  // — not what any caller merely intended to send, and never silently
  // trusted to equal RawRunCapture.modelIdentifier (see that field's own
  // comment). Recorded independently per attempt, exactly as captured by
  // RecordingFakeClient/RecordingLiveClient (see newApproach.mts), so a
  // retry that somehow used a different model or max_tokens than the
  // first attempt would still be visible here rather than silently
  // assumed uniform. This is the one authoritative source for "which
  // model and request configuration actually produced this response" —
  // see validateRaw.mts's cross-capture model-consistency check, which
  // reads these fields, never RawRunCapture.modelIdentifier.
  model: string;
  maxTokens: number;
  // The raw text block returned by the model for this attempt, exactly as
  // received — null only if the attempt threw before any text was
  // produced, or the response had no text content block at all.
  rawResponseText: string | null;
  threwError: boolean;
  errorMessage?: string; // present only when threwError is true
  // Whether this attempt's response, parsed the same way the real pipeline
  // parses it (JSON extraction + schema validation + the basic
  // start/end/duration filters for this promptVariant), yielded at least
  // one usable segment. False whenever threwError is true.
  parseSucceeded: boolean;
}

// One full run: one (fixture, promptVariant, runNumber) attempt sequence,
// ending either in a model-derived result or the deterministic fallback.
// This is the UNSCORED record — compare with ../results/types.mts's
// RunEvaluation, which additionally requires a (human-provided)
// varietyScore.
export interface RawRunCapture {
  transcriptId: string; // matches a Fixture.id from ../fixtures
  fixtureVersion: string;
  // "old" and "new" are captured directly from an actual (or fake-client)
  // model call. "new-prompt-no-snap" is DERIVED from a "new" capture's
  // raw response after the fact (see noSnapAblation.mts) — never captured
  // directly, but still a RawRunCapture, since it still needs the same
  // shape (attempts, finalSegments, etc.) to flow through the same
  // validation and comparison-filtering machinery. "old-prompt-new-
  // transcript" is reserved for the further, not-yet-built ablation (see
  // results/types.mts) and never produced by anything in this file.
  promptVariant: PromptVariant;
  runNumber: number;
  modelIdentifier: string; // supplied explicitly by the caller — never read from process.env here
  selectionConfig: SelectionConfig;
  attempts: AttemptCapture[]; // length 1 or 2, in order
  attemptsUsed: 1 | 2;
  usedFallback: boolean;
  // What the approach actually returned: the model-derived segments, or
  // heuristicFallback()'s output when usedFallback is true. This is the
  // production-equivalent FINAL result for "new" (snapped) and the final
  // result for "old" (never snapped, since old has no snap step at all).
  finalSegments: SelectedSegment[];
  capturedAt: string; // ISO-8601 UTC, matching results/types.mts's documented format
}

// Recorded instead of a RawRunCapture whenever something OUTSIDE the
// normal 2-attempt/parse/fallback envelope goes wrong — e.g. the runner's
// own orchestration code throws, or a produced result fails its own
// sanity check. A RunFailure is a different TYPE, not a RawRunCapture with
// an error flag set, specifically so nothing downstream can treat a
// failure as "just another capture to convert" by accident — see
// RawResultsFile and convertToEvaluation.mts, neither of which accepts a
// RunFailure as input to anything that produces a scored record.
export interface RunFailure {
  transcriptId: string;
  promptVariant: PromptVariant;
  runNumber: number;
  // Which stage the failure happened at — free text, not a closed enum,
  // since this exists to capture the UNEXPECTED, not something this
  // module already has a name for.
  stage: string;
  reason: string;
  // Whatever attempts were actually captured before the failure happened
  // — e.g. attempt 1 produced a real raw response, and it was attempt 2's
  // handling (or a later defensive check, like the equivalence
  // cross-check or request-config validation) that actually threw. This
  // is what makes a RunFailure preserve raw prompts/responses/hashes
  // rather than discarding them the moment something unexpected happens
  // — see runSelection.mts's pushFailure(). Omitted entirely (never an
  // empty array) when the failure happened before any attempt was
  // captured at all (e.g. the fake client itself failed to construct).
  // Still a DIFFERENT type from RawRunCapture, not a capture-with-an-
  // error-flag: a RunFailure with `attempts` present is still never a
  // candidate for conversion via convertToEvaluation.mts, and
  // validateRaw.mts's cross-array duplicate-key check still treats it as
  // exclusively a failure, never also a capture.
  attempts?: AttemptCapture[];
  capturedAt: string;
}

export interface RawResultsFile {
  captures: RawRunCapture[];
  failures: RunFailure[];
}
