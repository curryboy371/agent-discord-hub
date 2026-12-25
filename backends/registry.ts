// backends/registry.ts
// The backends this install has enabled, and which one a channel uses.
import type { AgentBackend } from "./types.ts";

export class BackendRegistry {
  private readonly byId: Map<string, AgentBackend>;
  readonly default: AgentBackend;

  constructor(backends: readonly AgentBackend[], defaultId: string) {
    this.byId = new Map(backends.map((b) => [b.id, b]));
    const fallback = this.byId.get(defaultId);
    if (!fallback) throw new Error(`Default backend "${defaultId}" is not enabled`);
    this.default = fallback;
  }

  get(id: string): AgentBackend | undefined {
    return this.byId.get(id);
  }

  list(): AgentBackend[] {
    return [...this.byId.values()];
  }

  /** The backend for a channel: its own, or the default when it has none. Undefined when its own is not enabled. */
  resolve(record: { backend: string | null }): AgentBackend | undefined {
    return record.backend === null ? this.default : this.byId.get(record.backend);
  }
}

/** Startup problems of every enabled backend, one "<id>: <problem>" entry each. */
export async function preflightProblems(
  backends: readonly AgentBackend[],
  env: Record<string, string | undefined>,
): Promise<string[]> {
  const perBackend = await Promise.all(
    backends.map(async (b) => (await b.preflight(env)).map((problem) => `${b.id}: ${problem}`)),
  );
  return perBackend.flat();
}
