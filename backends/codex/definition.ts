// backends/codex/definition.ts
// How the hub learns about the Codex backend: its ID, its env settings and how to build it.
import { ConfigError } from "../errors.ts";
import type { BackendDefinition } from "../types.ts";
import { createCodexBackend } from "./backend.ts";
import { CODEX_BACKEND_ID, isCodexEffortName, isCodexModelId } from "./rules.ts";

export interface CodexSettings {
  /** CODEX_PATH: the Codex CLI executable (default "codex"). */
  codexPath: string;
  /** CODEX_MODEL: the model of a channel that sets none (default: Codex's own). */
  defaultModel?: string;
  /** CODEX_EFFORT: the effort of a channel that sets none (default: Codex's own). */
  defaultEffort?: string;
}

export const codexDefinition: BackendDefinition<CodexSettings> = {
  id: CODEX_BACKEND_ID,
  // the app-server only takes MCP servers it can connect to, so manager tools come over local HTTP
  needsManagerHost: true,
  readSettings(env) {
    const value = (key: string): string | undefined => env[key]?.trim() || undefined;
    const defaultModel = value("CODEX_MODEL");
    if (defaultModel && !isCodexModelId(defaultModel)) {
      throw new ConfigError(`Invalid CODEX_MODEL: ${defaultModel}`);
    }
    const defaultEffort = value("CODEX_EFFORT");
    if (defaultEffort && !isCodexEffortName(defaultEffort)) {
      throw new ConfigError(`Invalid CODEX_EFFORT: ${defaultEffort}`);
    }
    return {
      codexPath: value("CODEX_PATH") ?? "codex",
      ...(defaultModel && { defaultModel }),
      ...(defaultEffort && { defaultEffort }),
    };
  },
  create: (settings, deps) => createCodexBackend({ ...settings, managerHost: deps.managerHost }),
};
