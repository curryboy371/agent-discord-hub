// backends/claude/rules.ts
// Claude's ID and value rules. Kept free of runtime imports, so anything may import it without
// pulling in the SDK.
import type { ClaudeEffort } from "./query.ts";

export const CLAUDE_BACKEND_ID = "claude";

export const CLAUDE_EFFORT_LEVELS: readonly ClaudeEffort[] = ["low", "medium", "high", "max"];

export function isClaudeEffort(value: string): value is ClaudeEffort {
  return (CLAUDE_EFFORT_LEVELS as readonly string[]).includes(value);
}

const MODEL_PATTERN = /^(?:opus|sonnet|haiku|fable|claude-[a-z0-9][a-z0-9.-]*)(?:\[1m\])?$/;

export const CLAUDE_MODEL_HINT = "opus, sonnet, haiku, fable or a claude-* model ID";

export function isClaudeModel(value: string): boolean {
  return MODEL_PATTERN.test(value);
}
