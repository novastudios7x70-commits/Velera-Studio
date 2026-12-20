// SHA-256 of the exact prompt string sent to the model — the authoritative
// reproducibility anchor for a run, since the prompts themselves are
// inline template literals in selectSegments.ts with no version number of
// their own. Node's built-in crypto module — no new dependency.

import { createHash } from "node:crypto";

export function sha256PromptHash(promptText: string): string {
  return createHash("sha256").update(promptText, "utf8").digest("hex");
}
