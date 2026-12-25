// backends/codex/rules.ts
// Codex's ID and the value rules used when its model list cannot be read. Kept free of runtime
// imports, so anything may import it without starting a process.

export const CODEX_BACKEND_ID = "codex";

/** Codex model IDs: lowercase letters, digits, ".", "-" and "_". */
const MODEL_PATTERN = /^[a-z0-9._-]+$/;

export const CODEX_MODEL_HINT = "a Codex model ID (lowercase letters, digits, '.', '-', '_')";

export function isCodexModelId(value: string): boolean {
  return MODEL_PATTERN.test(value);
}

/** Effort names are lowercase words (Codex types effort as a plain string). */
export function isCodexEffortName(value: string): boolean {
  return /^[a-z]+$/.test(value);
}

/** Used until the model list is read: the effort levels every model of Codex 0.180.0's catalog supports. */
export const CODEX_FALLBACK_EFFORT_LEVELS: readonly string[] = ["low", "medium", "high", "xhigh"];
