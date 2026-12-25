// tests/backend-switch.test.ts
import { assertEquals } from "jsr:@std/assert@1";
import { BackendRegistry } from "../backends/registry.ts";
import { planBackendSwitch } from "../backends/switch.ts";
import type { AgentBackend } from "../backends/types.ts";

function backend(id: string): AgentBackend {
  return {
    id,
    label: id.toUpperCase(),
    effortLevels: ["low"],
    modelHint: `${id}-*`,
    isValidModel: () => true,
    preflight: () => Promise.resolve([]),
    isResumeFailure: () => false,
    run: () => Promise.resolve({}),
  };
}

const backends = new BackendRegistry([backend("a"), backend("b")], "a");

/** [ok, stored backend, target ID, reset] or [false, reason] */
function plan(current: string | null, value: string, running = false) {
  const p = planBackendSwitch(backends, running, { backend: current }, value);
  return p.ok ? [true, p.backendId, p.target.id, p.reset] : [false, p.reason];
}

Deno.test("changing to another backend resets the channel's settings", () => {
  assertEquals(plan(null, "b"), [true, "b", "b", true]);
  assertEquals(plan("b", "a"), [true, "a", "a", true]);
  assertEquals(plan("b", "default"), [true, null, "a", true]);
});

Deno.test("naming the backend that already runs the channel keeps its settings", () => {
  assertEquals(plan(null, "a"), [true, "a", "a", false]);
  assertEquals(plan("a", "default"), [true, null, "a", false]);
  assertEquals(plan("b", "b"), [true, "b", "b", false]);
});

Deno.test("leaving a backend that is no longer enabled resets", () => {
  assertEquals(plan("gone", "default"), [true, null, "a", true]);
});

Deno.test("an unknown backend and a busy channel are refused", () => {
  assertEquals(plan(null, "zzz"), [false, "unknown-backend"]);
  assertEquals(plan(null, "b", true), [false, "busy"]);
});
