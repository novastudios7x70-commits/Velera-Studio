// The ONLY sanctioned path from an unscored RawRunCapture to the scored,
// validated ../results/types.mts shape. Both functions below take scores
// as REQUIRED parameters with no default — there is no code path in this
// file that can produce a SegmentEvaluation or RunEvaluation without a
// caller supplying real scores. Nothing in this module invents one; the
// caller (a human, or code acting on a human's input) is the only source.
//
// Accepts only RawRunCapture — never RunFailure (see types.mts) — so a
// failed/incomplete run cannot be converted into something that looks
// like a scored result at all; TypeScript itself rejects passing a
// RunFailure here.

import type { RawRunCapture } from "./types.mjs";
import type { RunEvaluation, Score, SegmentEvaluation, SegmentScores } from "../results/types.mjs";

export interface ToSegmentEvaluationInput {
  capture: RawRunCapture;
  segmentIndex: number;
  // Required — a RawRunCapture stores only the segment's numeric
  // timestamps, never the transcript text actually spanned by them (see
  // RawRunCapture's own shape), so the human filling in scores/notes
  // supplies this directly rather than it being derived here. Left out
  // entirely (rather than defaulted to "") so ../results/validate.mts's
  // existing non-empty-string requirement can never be silently satisfied
  // with a placeholder.
  selectedText: string;
  scores: SegmentScores; // required — the human's actual scores for this segment
  notes: string;
  evaluatorId?: string;
  evaluatedAt: string; // ISO-8601 UTC, matching ../results/types.mts's documented format
}

export function toSegmentEvaluation(input: ToSegmentEvaluationInput): SegmentEvaluation {
  const segment = input.capture.finalSegments[input.segmentIndex];
  if (!segment) {
    throw new Error(`capture for ${input.capture.transcriptId} run ${input.capture.runNumber} has no segment at index ${input.segmentIndex}`);
  }

  return {
    transcriptId: input.capture.transcriptId,
    promptVariant: input.capture.promptVariant,
    runNumber: input.capture.runNumber,
    segmentIndex: input.segmentIndex,
    selectedText: input.selectedText,
    startTime: segment.start_time,
    endTime: segment.end_time,
    hookType: segment.hook_type,
    suggestedCaption: segment.suggested_caption,
    confidence: segment.confidence,
    scores: input.scores,
    notes: input.notes,
    evaluatorId: input.evaluatorId,
    evaluatedAt: input.evaluatedAt,
  };
}

export interface ToRunEvaluationInput {
  capture: RawRunCapture;
  varietyScore: Score | null; // required — null is only valid when capture.usedFallback is true (validateRunEvaluation enforces this)
  varietyNotes: string;
  promptHash: string; // the hash of the prompt actually used for this run — carried separately since a fallback run's capture may have no successful attempt to read a hash from
  evaluatorId?: string;
  evaluatedAt: string;
}

export function toRunEvaluation(input: ToRunEvaluationInput): RunEvaluation {
  return {
    transcriptId: input.capture.transcriptId,
    promptVariant: input.capture.promptVariant,
    runNumber: input.capture.runNumber,
    segmentCount: input.capture.finalSegments.length,
    varietyScore: input.varietyScore,
    varietyNotes: input.varietyNotes,
    modelIdentifier: input.capture.modelIdentifier,
    promptHash: input.promptHash,
    fixtureVersion: input.capture.fixtureVersion,
    selectionConfig: input.capture.selectionConfig,
    attemptsUsed: input.capture.attemptsUsed,
    usedFallback: input.capture.usedFallback,
    evaluatorId: input.evaluatorId,
    evaluatedAt: input.evaluatedAt,
  };
}
