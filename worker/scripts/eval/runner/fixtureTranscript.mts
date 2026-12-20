// Converts a Step 3A Fixture (plain sentences + optional pause durations)
// into a real word-level Transcript, using the exact same convention
// already established and used in ../selectSegments.eval.mts's
// wordsFromSentences()/fixtureTranscript() — reused here unchanged for
// consistency rather than inventing a second timing convention.

import type { Fixture, FixtureSentence } from "../fixtures/types.mjs";
import type { Transcript, TranscriptWord } from "../../../src/lib/database.types.js";

const WORDS_PER_SECOND = 2.5;
const DEFAULT_PAUSE_SECONDS = 0.3;

function wordsFromSentences(sentences: FixtureSentence[]): TranscriptWord[] {
  const words: TranscriptWord[] = [];
  let clockMs = 0;

  for (const sentence of sentences) {
    clockMs += (sentence.pauseBeforeSeconds ?? DEFAULT_PAUSE_SECONDS) * 1000;
    for (const token of sentence.text.split(/\s+/).filter(Boolean)) {
      const durationMs = (1 / WORDS_PER_SECOND) * 1000;
      words.push({ text: token, start: Math.round(clockMs), end: Math.round(clockMs + durationMs) });
      clockMs += durationMs;
    }
  }
  return words;
}

export function fixtureToTranscript(fixture: Fixture): Transcript {
  const words = wordsFromSentences(fixture.sentences);
  return { full_text: words.map((w) => w.text).join(" "), words };
}

// Mirrors ../selectSegments.eval.mts's own main() convention: the source
// is exactly as long as its last word's end, plus a small buffer so a
// segment ending exactly on the last word doesn't get clipped by the
// "end_time <= maxEndSeconds + 0.5" filter both approaches apply.
export function maxEndSecondsFor(transcript: Transcript): number {
  if (transcript.words.length === 0) return 0;
  return transcript.words[transcript.words.length - 1]!.end / 1000 + 0.5;
}
