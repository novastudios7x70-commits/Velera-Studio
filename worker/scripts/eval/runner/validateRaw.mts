// Validation for the UNSCORED RawRunCapture/RunFailure records this
// runner produces — the raw-data counterpart to ../results/validate.mts,
// which validates the SCORED EvaluationResultsFile. Deliberately a
// separate validator for a separate type hierarchy: nothing here ever
// checks for a `scores` field, because a RawRunCapture never has one.

import type { RawRunCapture, RunFailure } from "./types.mjs";

export interface RawValidationResult {
  valid: boolean;
  errors: string[];
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

// Ported verbatim from ../results/validate.mts's isValidIsoDate — see that
// file's comment for why this deliberately does NOT use Date.parse() for
// the calendar-validity decision (it silently rolls over impossible dates
// like "2026-02-30" instead of rejecting them). Kept in sync by hand since
// this is a separate validator for a separate type hierarchy (see header
// comment above); do not weaken this back to a Date.parse()-reliant check.
const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?Z$/;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]; // index 0 = January

function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = ISO_DATE_PATTERN.exec(value);
  if (!match) return false;

  const year = Number(match[1]);
  const month = Number(match[2]); // 1-12
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);

  if (month < 1 || month > 12) return false;
  const daysInThisMonth = month === 2 && isLeapYear(year) ? 29 : DAYS_IN_MONTH[month - 1]!;
  if (day < 1 || day > daysInThisMonth) return false;
  if (hour > 23) return false;
  if (minute > 59) return false;
  if (second > 59) return false;

  return true;
}

function runKeyOf(x: { transcriptId: string; promptVariant: string; runNumber: number }): string {
  return `${x.transcriptId}::${x.promptVariant}::${x.runNumber}`;
}

function validateAttempt(value: unknown, path: string): string[] {
  const errors: string[] = [];
  if (typeof value !== "object" || value === null) return [`${path} must be an object (got: ${JSON.stringify(value)})`];
  const v = value as Record<string, unknown>;

  if (v.attemptNumber !== 1 && v.attemptNumber !== 2) {
    errors.push(`${path}.attemptNumber must be exactly 1 or 2 (got: ${JSON.stringify(v.attemptNumber)})`);
  }
  if (!isNonEmptyString(v.promptText)) errors.push(`${path}.promptText is required and must be a non-empty string`);
  if (!isNonEmptyString(v.promptHash)) errors.push(`${path}.promptHash is required and must be a non-empty string`);
  if (!isNonEmptyString(v.model)) errors.push(`${path}.model is required and must be a non-empty string`);
  if (!Number.isInteger(v.maxTokens) || (v.maxTokens as number) <= 0) {
    errors.push(`${path}.maxTokens is required and must be a positive integer (got: ${JSON.stringify(v.maxTokens)})`);
  }
  if (v.rawResponseText !== null && typeof v.rawResponseText !== "string") {
    errors.push(`${path}.rawResponseText must be a string or null (got: ${JSON.stringify(v.rawResponseText)})`);
  }
  if (typeof v.threwError !== "boolean") errors.push(`${path}.threwError is required and must be a boolean`);
  if (typeof v.parseSucceeded !== "boolean") errors.push(`${path}.parseSucceeded is required and must be a boolean`);
  // A thrown attempt has no text to have parsed successfully from.
  if (v.threwError === true && v.parseSucceeded === true) {
    errors.push(`${path}: parseSucceeded cannot be true when threwError is true — a thrown attempt produced no response to parse`);
  }
  if (v.threwError === true && !isNonEmptyString(v.errorMessage)) {
    errors.push(`${path}.errorMessage is required and must be a non-empty string when threwError is true`);
  }

  return errors;
}

export function validateRawRunCapture(value: unknown, path = "capture"): string[] {
  const errors: string[] = [];
  if (typeof value !== "object" || value === null) return [`${path} must be an object (got: ${JSON.stringify(value)})`];
  const v = value as Record<string, unknown>;

  if (!isNonEmptyString(v.transcriptId)) errors.push(`${path}.transcriptId is required and must be a non-empty string`);
  if (!isNonEmptyString(v.fixtureVersion)) errors.push(`${path}.fixtureVersion is required and must be a non-empty string`);
  if (v.promptVariant !== "old" && v.promptVariant !== "new" && v.promptVariant !== "new-prompt-no-snap" && v.promptVariant !== "old-prompt-new-transcript") {
    errors.push(`${path}.promptVariant must be a known PromptVariant (got: ${JSON.stringify(v.promptVariant)})`);
  }
  if (!Number.isInteger(v.runNumber) || (v.runNumber as number) < 1) {
    errors.push(`${path}.runNumber is required and must be a positive integer`);
  }
  if (!isNonEmptyString(v.modelIdentifier)) errors.push(`${path}.modelIdentifier is required and must be a non-empty string`);

  if (typeof v.selectionConfig !== "object" || v.selectionConfig === null) {
    errors.push(`${path}.selectionConfig is required and must be an object`);
  } else {
    const cfg = v.selectionConfig as Record<string, unknown>;
    if (cfg.contentType !== "spoken") errors.push(`${path}.selectionConfig.contentType must be "spoken"`);
    if (typeof cfg.maxEndSeconds !== "number" || !Number.isFinite(cfg.maxEndSeconds) || cfg.maxEndSeconds <= 0) {
      errors.push(`${path}.selectionConfig.maxEndSeconds must be a positive finite number`);
    }
    if (typeof cfg.snappingEnabled !== "boolean") errors.push(`${path}.selectionConfig.snappingEnabled is required and must be a boolean`);
  }

  if (!Array.isArray(v.attempts) || v.attempts.length < 1 || v.attempts.length > 2) {
    errors.push(`${path}.attempts is required and must be an array of length 1 or 2 (got: ${JSON.stringify(v.attempts)})`);
  } else {
    v.attempts.forEach((a, i) => errors.push(...validateAttempt(a, `${path}.attempts[${i}]`)));
  }

  if (v.attemptsUsed !== 1 && v.attemptsUsed !== 2) {
    errors.push(`${path}.attemptsUsed must be exactly 1 or 2 (got: ${JSON.stringify(v.attemptsUsed)})`);
  }
  if (Array.isArray(v.attempts) && typeof v.attemptsUsed === "number" && v.attempts.length !== v.attemptsUsed) {
    errors.push(`${path}.attemptsUsed (${v.attemptsUsed}) must equal attempts.length (${v.attempts.length})`);
  }

  if (typeof v.usedFallback !== "boolean") errors.push(`${path}.usedFallback is required and must be a boolean`);

  if (!Array.isArray(v.finalSegments) || v.finalSegments.length === 0) {
    errors.push(`${path}.finalSegments is required and must be a non-empty array (got: ${JSON.stringify(v.finalSegments)})`);
  }

  if (!isValidIsoDate(v.capturedAt)) {
    errors.push(`${path}.capturedAt is required and must be an ISO-8601 UTC date-time string (got: ${JSON.stringify(v.capturedAt)})`);
  }

  return errors;
}

export function validateRunFailure(value: unknown, path = "failure"): string[] {
  const errors: string[] = [];
  if (typeof value !== "object" || value === null) return [`${path} must be an object (got: ${JSON.stringify(value)})`];
  const v = value as Record<string, unknown>;

  if (!isNonEmptyString(v.transcriptId)) errors.push(`${path}.transcriptId is required and must be a non-empty string`);
  if (v.promptVariant !== "old" && v.promptVariant !== "new" && v.promptVariant !== "new-prompt-no-snap" && v.promptVariant !== "old-prompt-new-transcript") {
    errors.push(`${path}.promptVariant must be a known PromptVariant (got: ${JSON.stringify(v.promptVariant)})`);
  }
  if (!Number.isInteger(v.runNumber) || (v.runNumber as number) < 1) {
    errors.push(`${path}.runNumber is required and must be a positive integer`);
  }
  if (!isNonEmptyString(v.stage)) errors.push(`${path}.stage is required and must be a non-empty string`);
  if (!isNonEmptyString(v.reason)) errors.push(`${path}.reason is required and must be a non-empty string`);
  if (!isValidIsoDate(v.capturedAt)) errors.push(`${path}.capturedAt is required and must be an ISO-8601 UTC date-time string`);

  // Optional — present only when at least one attempt was actually
  // captured before the failure happened (see types.mts's RunFailure).
  // Never an empty array: "present but empty" would be indistinguishable
  // from "nothing was ever captured", which should just omit the field.
  if (v.attempts !== undefined) {
    if (!Array.isArray(v.attempts) || v.attempts.length === 0) {
      errors.push(`${path}.attempts, if present, must be a non-empty array (got: ${JSON.stringify(v.attempts)})`);
    } else {
      v.attempts.forEach((a, i) => errors.push(...validateAttempt(a, `${path}.attempts[${i}]`)));
    }
  }

  return errors;
}

function fixtureRunKeyOf(x: { transcriptId: string; runNumber: number }): string {
  return `${x.transcriptId}::${x.runNumber}`;
}

/**
 * Enforces that the same explicit model actually reached every approach
 * for a given (fixture, repetition) — old, new, and new-prompt-no-snap
 * alike. Deliberately reads ONLY capture.attempts[].model — the ACTUAL,
 * per-attempt recorded value — and never capture.modelIdentifier, which
 * is merely the orchestrator's claimed/intended value and must not be
 * silently trusted (see RawRunCapture's own doc comment and the Step 3C
 * review that raised this). This is what turns "old and new use the same
 * model" from a convention a caller's makeClient has to remember into an
 * invariant the saved data itself proves or disproves.
 *
 * Assumes every capture has already passed validateRawRunCapture (so
 * every attempt has a valid, non-empty `model`) — call this only after
 * that has already succeeded, same as validateRawResultsFile does.
 */
export function validateModelConsistency(captures: RawRunCapture[]): string[] {
  const errors: string[] = [];
  const modelsByRunKey = new Map<string, Map<string, string[]>>(); // runKey -> model -> [promptVariant@attemptNumber, ...]

  for (const capture of captures) {
    const key = fixtureRunKeyOf(capture);
    const models = modelsByRunKey.get(key) ?? new Map<string, string[]>();
    capture.attempts.forEach((a) => {
      const label = `${capture.promptVariant}@attempt${a.attemptNumber}`;
      models.set(a.model, [...(models.get(a.model) ?? []), label]);
    });
    modelsByRunKey.set(key, models);
  }

  for (const [key, models] of modelsByRunKey) {
    if (models.size > 1) {
      const detail = [...models.entries()].map(([model, labels]) => `"${model}" (${labels.join(", ")})`).join(" vs. ");
      errors.push(`run key ${key}: inconsistent model identifiers across approaches/attempts — ${detail}`);
    }
  }

  return errors;
}

/**
 * Validates a whole RawResultsFile: every capture and failure
 * individually, plus the cross-cutting rules that make incomplete/failed
 * runs impossible to confuse with successful ones — no (transcriptId,
 * promptVariant, runNumber) key may appear in BOTH `captures` and
 * `failures` (a run either succeeded or failed, never both), no key may
 * be duplicated WITHIN `captures` (mirrors ../results/validate.mts's
 * duplicate-run-key check) or WITHIN `failures` — and that old/new/
 * no-snap all actually used the same model for the same fixture and
 * repetition (see validateModelConsistency() above).
 */
export function validateRawResultsFile(value: unknown): RawValidationResult {
  const errors: string[] = [];
  if (typeof value !== "object" || value === null) {
    return { valid: false, errors: [`raw results file must be an object (got: ${JSON.stringify(value)})`] };
  }
  const v = value as Record<string, unknown>;

  if (!Array.isArray(v.captures)) errors.push(`captures is required and must be an array`);
  if (!Array.isArray(v.failures)) errors.push(`failures is required and must be an array`);
  if (errors.length > 0) return { valid: false, errors };

  const captures = v.captures as unknown[];
  const failures = v.failures as unknown[];

  captures.forEach((c, i) => errors.push(...validateRawRunCapture(c, `captures[${i}]`)));
  failures.forEach((f, i) => errors.push(...validateRunFailure(f, `failures[${i}]`)));
  if (errors.length > 0) return { valid: false, errors };

  const typedCaptures = captures as RawRunCapture[];
  const typedFailures = failures as RunFailure[];

  const captureKeyIndices = new Map<string, number[]>();
  typedCaptures.forEach((c, i) => {
    const key = runKeyOf(c);
    captureKeyIndices.set(key, [...(captureKeyIndices.get(key) ?? []), i]);
  });
  for (const [key, indices] of captureKeyIndices) {
    if (indices.length > 1) errors.push(`captures contains duplicate run key ${key} at indices [${indices.join(", ")}]`);
  }

  const failureKeyIndices = new Map<string, number[]>();
  typedFailures.forEach((f, i) => {
    const key = runKeyOf(f);
    failureKeyIndices.set(key, [...(failureKeyIndices.get(key) ?? []), i]);
  });
  for (const [key, indices] of failureKeyIndices) {
    if (indices.length > 1) errors.push(`failures contains duplicate run key ${key} at indices [${indices.join(", ")}]`);
  }

  for (const key of captureKeyIndices.keys()) {
    if (failureKeyIndices.has(key)) {
      errors.push(`run key ${key} appears in both captures and failures — a run must not be recorded as both successful and failed`);
    }
  }

  errors.push(...validateModelConsistency(typedCaptures));

  return { valid: errors.length === 0, errors };
}
