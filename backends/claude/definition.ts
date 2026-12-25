// backends/claude/definition.ts
// How the hub learns about the Claude backend: its ID, its env settings and how to build it.
import { ConfigError } from "../errors.ts";
import type { BackendDefinition } from "../types.ts";
import { createClaudeBackend } from "./backend.ts";
import { CLAUDE_BACKEND_ID, CLAUDE_EFFORT_LEVELS, isClaudeEffort, isClaudeModel } from "./rules.ts";

export interface ClaudeSettings {
  /** CLAUDE_MODEL: the model of a channel that sets none. */
  defaultModel?: string;
  /** CLAUDE_EFFORT: the effort of a channel that sets none. */
  defaultEffort?: string;
}

export const claudeDefinition: BackendDefinition<ClaudeSettings> = {
  id: CLAUDE_BACKEND_ID,
  // the Agent SDK takes the manager tools as an in-process server
  needsManagerHost: false,
  readSettings(env) {
    const value = (key: string): string | undefined => env[key]?.trim() || undefined;
    const defaultModel = value("CLAUDE_MODEL");
    if (defaultModel && !isClaudeModel(defaultModel)) {
      throw new ConfigError(`Invalid CLAUDE_MODEL: ${defaultModel}`);
    }
    const defaultEffort = value("CLAUDE_EFFORT");
    if (defaultEffort && !isClaudeEffort(defaultEffort)) {
      throw new ConfigError(`Invalid CLAUDE_EFFORT: ${defaultEffort} (use ${CLAUDE_EFFORT_LEVELS.join("/")})`);
    }
    return { ...(defaultModel && { defaultModel }), ...(defaultEffort && { defaultEffort }) };
  },
  create: (settings) => createClaudeBackend(settings),
};
