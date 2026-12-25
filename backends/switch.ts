// backends/switch.ts
// The one rule for changing a channel's backend, shared by /backend and the manager tool.
import type { BackendRegistry } from "./registry.ts";
import type { AgentBackend } from "./types.ts";

export type BackendSwitchPlan =
  | {
    ok: true;
    /** What to store: null for "use the default backend". */
    backendId: string | null;
    /** The backend that will run the channel. */
    target: AgentBackend;
    /** True when a different backend will run the channel, so its model, effort and session must go. */
    reset: boolean;
  }
  | { ok: false; reason: "unknown-backend" | "busy" };

/** `value` is a backend ID or "default". `running` is whether the channel has a running job. */
export function planBackendSwitch(
  backends: Pick<BackendRegistry, "get" | "default" | "resolve">,
  running: boolean,
  record: { backend: string | null },
  value: string,
): BackendSwitchPlan {
  if (running) return { ok: false, reason: "busy" };
  const backendId = value === "default" ? null : value;
  const target = backendId === null ? backends.default : backends.get(backendId);
  if (!target) return { ok: false, reason: "unknown-backend" };
  return { ok: true, backendId, target, reset: backends.resolve(record)?.id !== target.id };
}
