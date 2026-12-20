// Reconstructed pieces of worker/src/pipeline/selectSegments.ts's response
// pipeline that are NOT exported from production, needed here to:
//   (a) run the "old" approach locally (it has no production equivalent to
//       call at all — that code was replaced in commit 06cc5ed), and
//   (b) replay a captured "new" raw response with snapping enabled or
//       disabled, for the no-snapping ablation (noSnapAblation.mts).
//
// Everything that IS exported from production is imported directly and
// reused unchanged — never reimplemented: MIN_CLIP_SECONDS and
// groupIntoSentences. Only the private pieces (segmentSchema/
// responseSchema, the duration/basic-validity filters, MAX_CLIP_SECONDS,
// heuristicFallback, and the snap functions) are reconstructed, from the
// exact logic read directly out of selectSegments.ts.
//
// Fidelity is NOT just asserted by this comment — see
// noSnapAblation.test.mts's "replaying with snapping enabled reproduces
// production selectSegments() for identical inputs" test, which proves
// this reconstruction matches the real function empirically, not just by
// inspection.

import { z } from "zod";
import { MIN_CLIP_SECONDS, groupIntoSentences } from "../../../src/pipeline/selectSegments.js";
import type { SelectedSegment, Transcript } from "../../../src/lib/database.types.js";
import type { Sentence } from "../../../src/pipeline/selectSegments.js";

export { MIN_CLIP_SECONDS, groupIntoSentences };
export type { Sentence };

// Not exported from production (`const MAX_CLIP_SECONDS = 45;`) — mirrored
// here as a literal. Stable and low-risk to mirror: it also appears
// directly in the prompt text both approaches send ("Clip length must be
// between 12 and 45 seconds"), so a silent drift would be immediately
// visible in any prompt-text assertion, not just here.
export const MAX_CLIP_SECONDS = 45;

// Identical to production's private segmentSchema/responseSchema — same
// 7-value hook_type enum, same confidence/caption constraints, same
// 1-5 segment count bounds.
const segmentSchema = z.object({
  start_time: z.number().nonnegative(),
  end_time: z.number().positive(),
  hook_type: z.enum(["surprising_claim", "question", "contrarian", "result_number", "emotional", "chorus", "bridge"]),
  suggested_caption: z.string().min(1).max(140),
  confidence: z.number().int().min(0).max(100),
});
const responseSchema = z.object({ segments: z.array(segmentSchema).min(1).max(5) });

export interface ParseOptions {
  // "old" never filtered by MIN/MAX_CLIP_SECONDS at all (confirmed from
  // commit 76be86f) — that duration check was added later, "new"-only.
  // "new"'s replay must apply it; "old"'s reconstruction must not.
  enforceDurationBounds: boolean;
}

/**
 * Extracts and validates one attempt's raw response text exactly the way
 * production does: find a text block (the caller already has the text, so
 * this starts from there), regex-extract the first `{...}` span, parse as
 * JSON, validate against the schema, then apply the same
 * start_time>=0 && end_time>start_time && end_time<=maxEndSeconds+0.5
 * filter production applies — and, only when `enforceDurationBounds` is
 * true, the MIN_CLIP_SECONDS/MAX_CLIP_SECONDS duration filter "new" added.
 * Returns `null` on any failure (no JSON match, schema failure, or zero
 * segments surviving the filters) — exactly the condition that makes
 * production's loop `continue` to the next attempt.
 */
export function extractAndValidate(rawText: string, maxEndSeconds: number, options: ParseOptions): SelectedSegment[] | null {
  const jsonMatch = rawText.match(/\{[\s\S]*\}/);
  if (!jsonMatch) return null;

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(jsonMatch[0]);
  } catch {
    return null;
  }

  const parsed = responseSchema.safeParse(parsedJson);
  if (!parsed.success) return null;

  const valid = parsed.data.segments.filter((s) => s.start_time >= 0 && s.end_time > s.start_time && s.end_time <= maxEndSeconds + 0.5);

  const final = options.enforceDurationBounds
    ? valid.filter((s) => {
        const duration = s.end_time - s.start_time;
        return duration >= MIN_CLIP_SECONDS && duration <= MAX_CLIP_SECONDS;
      })
    : valid;

  return final.length > 0 ? (final as SelectedSegment[]) : null;
}

/**
 * Reconstructed from production's heuristicFallback() — confirmed
 * unchanged across both Step 1 and Step 2, and identical for "old" and
 * "new" (production never varies this by prompt version). Only the
 * spoken branch is exercised by the Step 3A/3B fixtures (all 10 are
 * `contentType: "spoken"`); the music branch is included for fidelity to
 * the real function's full shape, not because anything here calls it yet.
 */
export function heuristicFallback(
  contentType: "music" | "spoken",
  transcript: Transcript | null,
  audioAnalysis: { windows: { start: number; end: number; energy: number; label: string }[] } | null,
  maxEndSeconds: number,
): SelectedSegment[] {
  if (contentType === "music" && audioAnalysis) {
    return [...audioAnalysis.windows]
      .sort((a, b) => b.energy - a.energy)
      .slice(0, 4)
      .map((w) => {
        const end = Math.min(w.end + 15, w.start + MAX_CLIP_SECONDS, maxEndSeconds);
        const start = Math.max(0, Math.min(w.start, end - MIN_CLIP_SECONDS));
        return {
          start_time: start,
          end_time: end,
          hook_type: (w.label === "chorus" ? "chorus" : "bridge") as SelectedSegment["hook_type"],
          suggested_caption: "the part everyone's gonna clip",
          confidence: Math.round(60 + w.energy * 30),
        };
      })
      .filter((s) => s.end_time - s.start_time >= 1);
  }

  if (transcript && transcript.words.length > 0) {
    const totalMs = Math.min(transcript.words[transcript.words.length - 1]!.end, maxEndSeconds * 1000);
    const segments: SelectedSegment[] = [];
    const chunkCount = 3;
    for (let i = 0; i < chunkCount; i++) {
      const startMs = (totalMs / chunkCount) * i;
      const endMs = Math.min(startMs + 25000, totalMs);
      segments.push({
        start_time: startMs / 1000,
        end_time: endMs / 1000,
        hook_type: "result_number",
        suggested_caption: "worth the watch",
        confidence: 55,
      });
    }
    return segments.filter((s) => s.end_time - s.start_time >= 1);
  }

  return [];
}

// Reconstructed from production's snap constants/functions exactly —
// 1.5s absolute cap, 25% of the candidate sentence's own duration,
// whichever is tighter; independent per-endpoint snapping; reject the
// whole snap (never a partial one) if the result isn't duration-valid.
const ABSOLUTE_SNAP_TOLERANCE_SECONDS = 1.5;
const RELATIVE_SNAP_FRACTION = 0.25;

function snapToNearestSentenceBoundary(time: number, sentences: Sentence[], boundary: "start" | "end"): number {
  let nearest: number | null = null;
  let nearestDistance = Infinity;
  let nearestSentenceDuration = 0;

  for (const sentence of sentences) {
    const candidate = boundary === "start" ? sentence.start : sentence.end;
    const distance = Math.abs(candidate - time);
    if (distance < nearestDistance) {
      nearestDistance = distance;
      nearest = candidate;
      nearestSentenceDuration = sentence.end - sentence.start;
    }
  }

  if (nearest === null) return time;

  const tolerance = Math.min(ABSOLUTE_SNAP_TOLERANCE_SECONDS, RELATIVE_SNAP_FRACTION * nearestSentenceDuration);
  return nearestDistance <= tolerance ? nearest : time;
}

export function snapSegmentToSentenceBoundaries(segment: SelectedSegment, sentences: Sentence[], maxEndSeconds: number): SelectedSegment {
  if (sentences.length === 0) return segment;

  const snappedStart = snapToNearestSentenceBoundary(segment.start_time, sentences, "start");
  const snappedEnd = snapToNearestSentenceBoundary(segment.end_time, sentences, "end");

  if (snappedStart === segment.start_time && snappedEnd === segment.end_time) {
    return segment;
  }

  const snappedDuration = snappedEnd - snappedStart;
  const isValid =
    snappedDuration >= MIN_CLIP_SECONDS && snappedDuration <= MAX_CLIP_SECONDS && snappedStart >= 0 && snappedEnd <= maxEndSeconds + 0.5;

  if (!isValid) return segment;

  return { ...segment, start_time: snappedStart, end_time: snappedEnd };
}
