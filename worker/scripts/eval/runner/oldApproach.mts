// Reconstruction of the pre-Step-2 ("old") spoken-content selection
// approach, from commit 76be86f (the Step 1 commit — the last commit
// before Step 2 replaced this code in 06cc5ed). That code no longer
// exists in production, so it can't be called directly without reverting
// production files, which this task does not do — this is a local,
// read-only reconstruction, verified against the actual git history (see
// the Step 3B investigation report) and reusing the exact prompt text
// already proven correct in ../selectSegments.eval.mts's
// oldFormatPrompt().
//
// Old's own request loop is reconstructed here too, because old has no
// injectable-client production function to call at all. It deliberately
// mirrors the SAME 2-attempt/parse/fallback control flow "new" uses
// (that part of the code is unchanged between old and new — only the
// prompt text and the absence of a duration filter/snap step differ for
// old) — see oldApproach.test.mts for the fake-client tests proving this.
//
// Scope: this reconstruction covers ONLY commit 76be86f's historical
// SPOKEN-content branch (buildOldPrompt() always formats a flat per-word
// transcript; runOldApproach() always falls back via heuristicFallback()'s
// spoken branch). Old's historical buildPrompt() also had a music/
// audio-energy-windows branch (used when contentType !== "spoken" or the
// transcript was null) — that branch is intentionally NOT reconstructed
// here, because all 10 current evaluation fixtures (../fixtures/types.mts's
// FixtureCategory) are spoken-content fixtures; there is nothing in this
// task's fixture set that would ever exercise it. If a music fixture is
// ever added, this file's music branch would need to be reconstructed
// from commit 76be86f before old/new could be compared on it.

import type { Transcript, SelectedSegment } from "../../../src/lib/database.types.js";
import { extractAndValidate, heuristicFallback } from "./sharedPipeline.mjs";
import { sha256PromptHash } from "./hash.mjs";
import type { AttemptCapture, RawRunCapture } from "./types.mjs";

// Matches selectSegments.ts's injectable client pattern exactly, so the
// same kind of fake/recording client used for "new" can be reused here —
// see newApproach.mts's RecordingFakeClient, which both approaches share.
export interface MinimalAnthropicClient {
  messages: {
    create(params: { model: string; max_tokens: number; messages: { role: "user"; content: string }[] }): Promise<{
      content: { type: string; text?: string }[];
    }>;
  };
}

/**
 * The exact pre-Step-2 spoken-content prompt, reconstructed from commit
 * 76be86f. Verbatim match (content, not just structure) with
 * ../selectSegments.eval.mts's oldFormatPrompt() — reproduced here rather
 * than imported, since that file lives outside this directory's module
 * graph by design (it's its own standalone diagnostic script) and this
 * runner should not depend on it.
 */
export function buildOldPrompt(transcript: Transcript, maxEndSeconds: number): string {
  const instructions = `You select the 3-5 best short-form-video moments from the source below.
Return ONLY valid JSON matching this shape, nothing else:
{"segments":[{"start_time":number,"end_time":number,"hook_type":"surprising_claim"|"question"|"contrarian"|"result_number"|"emotional"|"chorus"|"bridge","suggested_caption":string,"confidence":0-100}]}

Rules:
- The source is only ${maxEndSeconds.toFixed(1)} seconds long — every segment's end_time must be <= ${maxEndSeconds.toFixed(1)}. Do not propose anything past that.
- Each segment must be self-contained and make sense with no other context.
- Clip length must be between 12 and ${Math.min(45, maxEndSeconds)} seconds.
- Prefer moments with a strong opening line/beat within the first 2 seconds (the "hook").
- suggested_caption is a short, punchy on-screen caption a creator would post with the clip — not a summary.
- confidence reflects how likely this specific moment is to stop a scroll, 0-100.
- Order segments by confidence, descending.
- For music, only use hook_type "chorus" or "bridge". For spoken content, use the other five types.`;

  const transcriptText = transcript.words.map((w) => `[${(w.start / 1000).toFixed(1)}s] ${w.text}`).join(" ");
  return `${instructions}\n\nTRANSCRIPT (word start times in seconds):\n${transcriptText}`;
}

export interface RunOldApproachResult {
  finalSegments: SelectedSegment[];
  usedFallback: boolean;
  attempts: AttemptCapture[];
}

/**
 * Runs the reconstructed old approach's full 2-attempt loop against a
 * single transcript, mirroring selectSegments.ts's control flow exactly
 * (just with the old prompt and no duration-bounds filter, matching
 * commit 76be86f precisely — old never enforced MIN_CLIP_SECONDS/
 * MAX_CLIP_SECONDS on raw model output, confirmed from that commit).
 */
export async function runOldApproach(
  transcript: Transcript,
  maxEndSeconds: number,
  client: MinimalAnthropicClient,
  modelIdentifier: string,
): Promise<RunOldApproachResult> {
  const promptText = buildOldPrompt(transcript, maxEndSeconds);
  const promptHash = sha256PromptHash(promptText);
  // The literal values old actually sends — recorded on every attempt
  // below, independently, the same way RecordingFakeClient/
  // RecordingLiveClient capture them for "new". Old builds this request
  // itself, so there's no separate "actual vs intended" distinction here
  // the way there is for "new" — but attempts still record it directly,
  // not derived later from some other field, matching AttemptCapture's
  // own contract that this is never silently assumed uniform.
  const maxTokens = 1500;
  const attempts: AttemptCapture[] = [];

  for (let attempt = 0; attempt < 2; attempt++) {
    const attemptNumber = (attempt + 1) as 1 | 2;
    try {
      const message = await client.messages.create({
        model: modelIdentifier,
        max_tokens: maxTokens,
        messages: [{ role: "user", content: promptText }],
      });

      const textBlock = message.content.find((b) => b.type === "text" && typeof b.text === "string");
      const rawResponseText = textBlock?.text ?? null;

      if (rawResponseText === null) {
        attempts.push({ attemptNumber, promptText, promptHash, model: modelIdentifier, maxTokens, rawResponseText: null, threwError: false, parseSucceeded: false });
        continue;
      }

      const parsedSegments = extractAndValidate(rawResponseText, maxEndSeconds, { enforceDurationBounds: false });
      attempts.push({
        attemptNumber,
        promptText,
        promptHash,
        model: modelIdentifier,
        maxTokens,
        rawResponseText,
        threwError: false,
        parseSucceeded: parsedSegments !== null,
      });

      if (parsedSegments !== null) {
        return { finalSegments: parsedSegments, usedFallback: false, attempts };
      }
    } catch (err) {
      attempts.push({
        attemptNumber,
        promptText,
        promptHash,
        model: modelIdentifier,
        maxTokens,
        rawResponseText: null,
        threwError: true,
        errorMessage: err instanceof Error ? err.message : String(err),
        parseSucceeded: false,
      });
    }
  }

  return { finalSegments: heuristicFallback("spoken", transcript, null, maxEndSeconds), usedFallback: true, attempts };
}

export function buildRawRunCapture(
  transcriptId: string,
  fixtureVersion: string,
  runNumber: number,
  modelIdentifier: string,
  maxEndSeconds: number,
  result: RunOldApproachResult,
  capturedAt: string,
): RawRunCapture {
  return {
    transcriptId,
    fixtureVersion,
    promptVariant: "old",
    runNumber,
    modelIdentifier,
    selectionConfig: { contentType: "spoken", maxEndSeconds, snappingEnabled: false },
    attempts: result.attempts,
    attemptsUsed: result.attempts.length as 1 | 2,
    usedFallback: result.usedFallback,
    finalSegments: result.finalSegments,
    capturedAt,
  };
}
