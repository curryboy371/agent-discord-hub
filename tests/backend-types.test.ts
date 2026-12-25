// tests/backend-types.test.ts
import { assertEquals, assertStrictEquals } from "jsr:@std/assert@1";
import { BillingGuardError } from "../backends/errors.ts";
import { BillingGuardError as FromClaude } from "../backends/claude/billing-guard.ts";

Deno.test("every backend throws the same BillingGuardError class", () => {
  assertStrictEquals(FromClaude, BillingGuardError);
  const err = new BillingGuardError("stop");
  assertEquals([err.name, err.message, err instanceof Error], ["BillingGuardError", "stop", true]);
});
