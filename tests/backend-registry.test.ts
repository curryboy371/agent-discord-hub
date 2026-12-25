// tests/backend-registry.test.ts
import { assertEquals, assertStrictEquals, assertThrows } from "jsr:@std/assert@1";
import { BackendRegistry, preflightProblems } from "../backends/registry.ts";
import type { AgentBackend } from "../backends/types.ts";

function backend(id: string, problems: string[] = []): AgentBackend {
  return {
    id,
    label: id.toUpperCase(),
    effortLevels: ["low", "high"],
    modelHint: `${id}-*`,
    isValidModel: (value) => value.startsWith(`${id}-`),
    preflight: () => Promise.resolve(problems),
    isResumeFailure: () => false,
    run: () => Promise.resolve({}),
  };
}

Deno.test("resolve returns the channel's backend, or the default when it has none", () => {
  const a = backend("a");
  const b = backend("b");
  const registry = new BackendRegistry([a, b], "b");
  assertStrictEquals(registry.default, b);
  assertStrictEquals(registry.resolve({ backend: null }), b);
  assertStrictEquals(registry.resolve({ backend: "a" }), a);
  assertStrictEquals(registry.get("a"), a);
  assertEquals(registry.list().map((x) => x.id), ["a", "b"]);
});

Deno.test("resolve returns nothing for a backend that is not enabled", () => {
  const registry = new BackendRegistry([backend("a")], "a");
  assertEquals(registry.resolve({ backend: "gone" }), undefined);
  assertEquals(registry.get("gone"), undefined);
});

Deno.test("the default backend must be enabled", () => {
  assertThrows(() => new BackendRegistry([backend("a")], "b"), Error, 'Default backend "b" is not enabled');
});

Deno.test("preflightProblems labels each problem with its backend", async () => {
  const problems = await preflightProblems([backend("a"), backend("b", ["no login", "billed key"])], {});
  assertEquals(problems, ["b: no login", "b: billed key"]);
});
