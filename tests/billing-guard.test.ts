// tests/billing-guard.test.ts
// Money guard: the bot must stop instead of paying per use. Event shapes match what the
// SDK (0.2.45) emitted in a real run on a subscription login.
import { assert, assertEquals } from "jsr:@std/assert@1";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { billingStopReason, findBillingEnv, stripBillingEnv } from "../backends/claude/billing-guard.ts";

const init = (apiKeySource: unknown) => ({ type: "system", subtype: "init", apiKeySource }) as unknown as SDKMessage;
const rateLimit = (info: Record<string, unknown>) =>
  ({ type: "rate_limit_event", rate_limit_info: info, uuid: "u", session_id: "s" }) as unknown as SDKMessage;

Deno.test("init: subscription login passes, any key source stops (fail closed)", () => {
  assertEquals(billingStopReason(init("none")), null);
  for (const source of ["ANTHROPIC_API_KEY", "apiKeyHelper", "/login managed key", "user", undefined]) {
    assert(billingStopReason(init(source)), `should stop for ${String(source)}`);
  }
});

Deno.test("rate limit: allowed passes, used-up subscription and overage stop", () => {
  const observed = {
    status: "allowed",
    resetsAt: 1797775800,
    rateLimitType: "five_hour",
    overageStatus: "rejected",
    overageDisabledReason: "org_level_disabled",
    isUsingOverage: false,
  };
  assertEquals(billingStopReason(rateLimit(observed)), null);
  assertEquals(billingStopReason(rateLimit({ ...observed, status: "allowed_warning" })), null);
  assert(billingStopReason(rateLimit({ ...observed, status: "rejected" })));
  assert(billingStopReason(rateLimit({ status: "rejected", overageStatus: "allowed", isUsingOverage: true }))?.includes("추가 사용량"));
});

Deno.test("billing env is detected and stripped", () => {
  const env: Record<string, string> = { ANTHROPIC_API_KEY: "k", CLAUDE_CODE_USE_BEDROCK: "1", PATH: "/bin" };
  assertEquals(findBillingEnv(env), ["ANTHROPIC_API_KEY", "CLAUDE_CODE_USE_BEDROCK"]);
  assertEquals(findBillingEnv({ ANTHROPIC_API_KEY: "  " }), []);
  stripBillingEnv(env);
  assertEquals(env, { PATH: "/bin" });
});
