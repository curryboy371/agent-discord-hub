// backends/catalog.ts
// The backends this version can build. To add one: write its folder with a definition and list it here.
// The first entry runs an install that sets no BACKENDS.
import { claudeDefinition } from "./claude/definition.ts";
import { codexDefinition } from "./codex/definition.ts";
import type { BackendDefinition } from "./types.ts";

export const BACKEND_DEFINITIONS: readonly BackendDefinition[] = [claudeDefinition, codexDefinition];

/** Backend IDs this version can build. */
export const KNOWN_BACKEND_IDS: readonly string[] = BACKEND_DEFINITIONS.map((d) => d.id);
