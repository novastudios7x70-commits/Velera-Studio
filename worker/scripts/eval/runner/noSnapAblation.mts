// Derives the "new-prompt-no-snap" ablation variant from a "new" run's
// already-captured raw response — never from an already-snapped
// production result, and never via a second API call. "new" and
// "new-prompt-no-snap" send an IDENTICAL prompt (snapping is pure
// post-processing on the response, not part of prompt construction), so
// replaying the same raw text through the same parse step with the snap
// step switched off is the correct, zero-marginal-cost way to get this
// ablation — see the Step 3B investigation report for why this is
// architecturally free.

import type { SelectedSegment, Transcript } from "../../../src/lib/database.types.js";
import { extractAndValidate, groupIntoSentences, snapSegmentToSentenceBoundaries, type Sentence } from "./sharedPipeline.mjs";
import type { RawRunCapture } from "./types.mjs";

export interface ReplayOptions {
  snappingEnabled: boolean;
}

/**
 * Replays ONE raw response text through the "new" parse pipeline
 * (schema + basic filter + duration filter — identical regardless of
 * snappingEnabled, since those run before the snap step in production
 * too), then applies the snap step only when snappingEnabled is true.
 * Returns null if the parse itself fails (nothing to replay) — matching
 * extractAndValidate()'s own null-on-failure contract.
 */
export function replayNewPipeline(
  rawResponseText: string,
  sentences: Sentence[],
  maxEndSeconds: number,
  options: ReplayOptions,
): SelectedSegment[] | null {
  const parsed = extractAndValidate(rawResponseText, maxEndSeconds, { enforceDurationBounds: true });
  if (parsed === null) return null;

  if (!options.snappingEnabled) return parsed;

  return parsed.map((s) => snapSegmentToSentenceBoundaries(s, sentences, maxEndSeconds));
}

/**
 * Derives a "new-prompt-no-snap" RawRunCapture from a "new" capture.
 *
 * If the "new" run fell back (usedFallback), there is no model response
 * to re-derive anything from — snapping was never involved in producing
 * `finalSegments` in that case either (heuristicFallback() output is
 * never snapped in production), so the no-snap result is identical to
 * the "new" result by construction, not by coincidence.
 *
 * Otherwise, replays the LAST attempt's raw response (the one that
 * actually produced "new"'s result) with snapping disabled. The
 * transcript is required to recompute the same sentence list
 * groupIntoSentences() would have produced for this fixture — passed in
 * rather than re-derived from the capture, since a RawRunCapture doesn't
 * carry the full transcript (only its derived outputs).
 */
export function deriveNoSnapResult(capture: RawRunCapture, transcript: Transcript): RawRunCapture {
  if (capture.promptVariant !== "new") {
    throw new Error(`deriveNoSnapResult requires a "new" capture, got "${capture.promptVariant}"`);
  }

  if (capture.usedFallback) {
    return { ...capture, promptVariant: "new-prompt-no-snap", selectionConfig: { ...capture.selectionConfig, snappingEnabled: false } };
  }

  const lastAttempt = capture.attempts[capture.attempts.length - 1];
  if (!lastAttempt || lastAttempt.rawResponseText === null) {
    throw new Error(`capture for ${capture.transcriptId} run ${capture.runNumber} has no usable raw response to replay`);
  }

  const sentences = groupIntoSentences(transcript);
  const unsnapped = replayNewPipeline(lastAttempt.rawResponseText, sentences, capture.selectionConfig.maxEndSeconds, { snappingEnabled: false });

  if (unsnapped === null) {
    throw new Error(`replaying the raw response for ${capture.transcriptId} run ${capture.runNumber} with snapping disabled produced no valid segments — this should be unreachable since the same response already parsed successfully for "new"`);
  }

  return {
    ...capture,
    promptVariant: "new-prompt-no-snap",
    selectionConfig: { ...capture.selectionConfig, snappingEnabled: false },
    finalSegments: unsnapped,
  };
}
