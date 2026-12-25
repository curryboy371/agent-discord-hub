// tests/codex-billing.test.ts
import { assert, assertEquals, assertInstanceOf } from "jsr:@std/assert@1";
import { BillingGuardError } from "../backends/errors.ts";
import {
  accountPlan,
  accountStopReason,
  accountUpdateStopReason,
  configStopReason,
  describeBillingState,
  errorStopReason,
  mergeLimitUpdate,
  mergeSnapshot,
  type Plan,
  planClass,
  planOf,
  rateLimitsStopReason,
  snapshotStopReason,
  type StopReason,
  stopError,
  stricterPlan,
} from "../backends/codex/billing.ts";
import { okSnapshot } from "./codex-fake-server.ts";

const chatgpt = (planType: unknown) => ({ account: { type: "chatgpt", email: null, planType, workspaceName: null }, userId: null, requiresOpenaiAuth: true });
const limits = (snapshot: unknown, byId: unknown = null) => ({ ordinaryUsageAllowed: true, rateLimits: snapshot, rateLimitsByLimitId: byId });
const PLUS: Plan = planOf("plus");
const TEAM: Plan = planOf("team");
/** A workspace snapshot with positive evidence of no credits and no spend control. */
const teamSnapshot = (overrides: Record<string, unknown> = {}) => okSnapshot({ planType: "team", ...overrides });

function billingMessage(reason: StopReason | null): string {
  assert(reason, "expected a stop");
  assertEquals(reason.kind, "billing");
  return reason.message;
}

Deno.test("a ChatGPT subscription account passes", () => {
  for (const plan of ["free", "go", "plus", "pro", "team", "business", "enterprise", "edu"]) {
    assertEquals(accountStopReason(chatgpt(plan)), null, plan);
  }
});

Deno.test("an account that does not need OpenAI auth (another model provider) is a billing stop", () => {
  for (const requiresOpenaiAuth of [false, undefined, null, "true"]) {
    const response = { ...chatgpt("plus"), requiresOpenaiAuth };
    assert(billingMessage(accountStopReason(response)).includes("모델 제공자"), String(requiresOpenaiAuth));
  }
  // checked before the login state: a billed provider needs no login at all
  billingMessage(accountStopReason({ account: null, userId: null, requiresOpenaiAuth: false }));
});

Deno.test("plan classes: billed, personal, workspace", () => {
  for (const plan of ["unknown", "self_serve_business_usage_based", "enterprise_cbp_usage_based", "enterprise_cbp_automation", "hc_consumption", "new_usage_based_x", "future_cbp"]) {
    assertEquals(planClass(plan), "billed", plan);
  }
  for (const plan of ["free", "go", "plus", "pro", "prolite", "promax"]) assertEquals(planClass(plan), "personal", plan);
  for (const plan of ["team", "self_serve_business_prolite", "business", "ent26", "law", "finserv", "enterprise", "edu", "edu_plus", "edu_pro", "sci", "sci_plus", "brand_new_plan"]) {
    assertEquals(planClass(plan), "workspace", plan);
  }
});

Deno.test("the stricter plan wins", () => {
  assertEquals(stricterPlan(PLUS, TEAM), TEAM);
  assertEquals(stricterPlan(TEAM, PLUS), TEAM);
  assertEquals(stricterPlan(TEAM, planOf("unknown")).name, "unknown");
  assertEquals(stricterPlan(PLUS, planOf("pro")), PLUS);
  assertEquals(accountPlan(chatgpt("team")), TEAM);
});

Deno.test("account null means not logged in (a login error, not billing)", () => {
  const reason = accountStopReason({ account: null, userId: null, requiresOpenaiAuth: true });
  assertEquals(reason?.kind, "login");
  assert(reason!.message.includes("codex login"));
  assertEquals(stopError(reason!) instanceof BillingGuardError, false);
});

Deno.test("an account that is not a ChatGPT login is a billing stop", () => {
  for (const type of ["apiKey", "amazonBedrock", "gcp", "somethingNew"]) {
    assert(billingMessage(accountStopReason({ account: { type }, userId: null, requiresOpenaiAuth: true })).includes(type), type);
  }
});

Deno.test("usage-billed and unknown plans are billing stops naming the plan", () => {
  for (const plan of ["self_serve_business_usage_based", "enterprise_cbp_usage_based", "enterprise_cbp_automation", "hc_consumption", "unknown"]) {
    assert(billingMessage(accountStopReason(chatgpt(plan))).includes(plan), plan);
  }
});

Deno.test("a missing or malformed account stops the job", () => {
  for (const response of [null, "x", {}, { account: "chatgpt" }, { account: { planType: "plus" } }, chatgpt(undefined), chatgpt(null), chatgpt("")]) {
    billingMessage(accountStopReason(response));
  }
});

Deno.test("a snapshot with usage left and no credits passes", () => {
  assertEquals(snapshotStopReason(okSnapshot(), PLUS), null);
  assertEquals(rateLimitsStopReason(limits(okSnapshot(), { codex: okSnapshot() }), PLUS), null);
});

Deno.test("personal plans: null credits, spendControlReached and ordinaryUsageAllowed pass", () => {
  for (const plan of ["free", "go", "plus", "pro", "prolite", "promax"]) {
    const p = planOf(plan);
    const snapshot = okSnapshot({ planType: plan, credits: null, spendControlReached: null });
    assertEquals(snapshotStopReason(okSnapshot({ credits: null }), p), null, plan);
    assertEquals(snapshotStopReason(okSnapshot({ spendControlReached: null }), p), null, plan);
    assertEquals(rateLimitsStopReason({ ...limits(snapshot), ordinaryUsageAllowed: null }, p), null, plan);
  }
});

Deno.test("workspace plans run only on positive evidence of no credits and no spend control", () => {
  assertEquals(rateLimitsStopReason(limits(teamSnapshot()), TEAM), null);
  const cases: [string, unknown][] = [
    ["credits null", limits(teamSnapshot({ credits: null }))],
    ["spendControlReached null", limits(teamSnapshot({ spendControlReached: null }))],
    ["ordinaryUsageAllowed null", { ...limits(teamSnapshot()), ordinaryUsageAllowed: null }],
    ["per-limit credits null", limits(teamSnapshot(), { codex: teamSnapshot({ credits: null }) })],
  ];
  for (const [name, response] of cases) {
    const message = billingMessage(rateLimitsStopReason(response, TEAM));
    assert(message.includes("워크스페이스") && message.includes("team"), `${name}: ${message}`);
  }
});

Deno.test("a snapshot's workspace plan applies workspace rules to a personal account, and the reverse", () => {
  // account plus, snapshot team: workspace rules
  billingMessage(rateLimitsStopReason(limits(teamSnapshot({ credits: null })), PLUS));
  billingMessage(rateLimitsStopReason({ ...limits(teamSnapshot()), ordinaryUsageAllowed: null }, PLUS));
  billingMessage(rateLimitsStopReason(limits(okSnapshot(), { codex: teamSnapshot({ spendControlReached: null }) }), PLUS));
  // account team, snapshot plus: still workspace rules
  billingMessage(rateLimitsStopReason(limits(okSnapshot({ credits: null })), TEAM));
  // a billed plan in a snapshot stops whatever the account says
  for (const plan of ["unknown", "enterprise_cbp_automation"]) {
    assert(billingMessage(rateLimitsStopReason(limits(okSnapshot({ planType: plan })), PLUS)).includes(plan), plan);
  }
});

Deno.test("every class: ordinaryUsageAllowed false, absent or of a wrong type stops", () => {
  for (const plan of [PLUS, TEAM]) {
    const ok = limits(plan === TEAM ? teamSnapshot() : okSnapshot());
    assert(billingMessage(rateLimitsStopReason({ ...ok, ordinaryUsageAllowed: false }, plan)).includes("허용"), plan.name);
    const { ordinaryUsageAllowed: _, ...absent } = ok;
    billingMessage(rateLimitsStopReason(absent, plan));
    billingMessage(rateLimitsStopReason({ ...ok, ordinaryUsageAllowed: "yes" }, plan));
  }
});

Deno.test("every class: credits, spend control, a reached limit, absent keys and wrong types stop", () => {
  for (const plan of [PLUS, TEAM, planOf("unknown")]) {
    const base = (o: Record<string, unknown>) => (plan === TEAM ? teamSnapshot(o) : okSnapshot(o));
    const cases: Record<string, unknown>[] = [
      { credits: { hasCredits: true, unlimited: false, balance: "5" } },
      { credits: { hasCredits: false, unlimited: true, balance: null } },
      { credits: { hasCredits: "no", unlimited: false } },
      { credits: "none" },
      { spendControlReached: true },
      { spendControlReached: "false" },
      { rateLimitReachedType: "rate_limit_reached" },
      { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: null } },
    ];
    for (const overrides of cases) billingMessage(snapshotStopReason(base(overrides), plan));
    for (const key of ["credits", "spendControlReached", "rateLimitReachedType"]) {
      const snapshot = Object.fromEntries(Object.entries(base({})).filter(([k]) => k !== key));
      billingMessage(snapshotStopReason(snapshot, plan));
    }
  }
});

Deno.test("an account that holds credits is a billing stop", () => {
  for (const credits of [{ hasCredits: true, unlimited: false, balance: "5" }, { hasCredits: false, unlimited: true, balance: null }]) {
    assert(billingMessage(snapshotStopReason(okSnapshot({ credits }), PLUS)).includes("크레딧"));
  }
});

Deno.test("a reached limit is a billing stop with the reset time when known", () => {
  const full = { usedPercent: 100, windowDurationMins: 300, resetsAt: 1_800_000_000 };
  assert(billingMessage(snapshotStopReason(okSnapshot({ primary: full }), PLUS)).includes("초기화"));
  assert(billingMessage(snapshotStopReason(okSnapshot({ secondary: { ...full, usedPercent: 120 } }), PLUS)).includes("초기화"));
  assert(billingMessage(snapshotStopReason(okSnapshot({ rateLimitReachedType: "rate_limit_reached" }), PLUS)).includes("rate_limit_reached"));
  billingMessage(snapshotStopReason(okSnapshot({ spendControlReached: true }), PLUS));
  const noReset = billingMessage(snapshotStopReason(okSnapshot({ primary: { ...full, resetsAt: null } }), PLUS));
  assertEquals(noReset.includes("초기화"), false);
});

Deno.test("every other missing or unknown snapshot value stops the job", () => {
  const ok = okSnapshot() as unknown as Record<string, unknown>;
  const without = (key: string) => Object.fromEntries(Object.entries(ok).filter(([k]) => k !== key));
  const cases: unknown[] = [
    null,
    "x",
    without("rateLimitReachedType"),
    { ...ok, rateLimitReachedType: 3 },
    without("spendControlReached"),
    without("credits"),
    { ...ok, credits: { hasCredits: "no", unlimited: false } },
    { ...ok, credits: { hasCredits: false } },
    { ...ok, primary: null, secondary: null },
    without("primary"),
    { ...ok, primary: { usedPercent: "10" } },
    { ...ok, secondary: { usedPercent: Number.NaN } },
    { ...ok, planType: "unknown" },
    { ...ok, planType: "hc_consumption" },
  ];
  for (const snapshot of cases) billingMessage(snapshotStopReason(snapshot, PLUS));
});

Deno.test("rateLimitsStopReason checks the main and every per-limit snapshot", () => {
  billingMessage(rateLimitsStopReason(null, PLUS));
  billingMessage(rateLimitsStopReason({ rateLimitsByLimitId: null }, PLUS));
  billingMessage(rateLimitsStopReason(limits(okSnapshot(), { other: okSnapshot({ spendControlReached: true }) }), PLUS));
  billingMessage(rateLimitsStopReason(limits(okSnapshot(), "x"), PLUS));
});

Deno.test("a sparse update keeps earlier values where it has none", () => {
  const merged = mergeSnapshot(okSnapshot(), {
    limitId: null,
    primary: { usedPercent: 99, windowDurationMins: 300, resetsAt: null },
    secondary: null,
    credits: null,
    spendControlReached: null,
    planType: null,
    rateLimitReachedType: null,
  });
  assertEquals(merged.primary?.usedPercent, 99);
  assertEquals([merged.secondary, merged.credits, merged.spendControlReached], [okSnapshot().secondary, okSnapshot().credits, false]);
  assertEquals(snapshotStopReason(merged, PLUS), null);
  billingMessage(snapshotStopReason(mergeSnapshot(okSnapshot(), { credits: { hasCredits: true, unlimited: false, balance: "1" } }), PLUS));
  assertEquals(mergeSnapshot(okSnapshot(), "garbage"), okSnapshot());
});

Deno.test("account/updated stops on a non-ChatGPT auth mode or a billed plan and ignores nulls", () => {
  assertEquals(accountUpdateStopReason({ authMode: null, planType: null, reason: null }), null);
  assertEquals(accountUpdateStopReason({ authMode: "chatgpt", planType: "pro", reason: null }), null);
  assertEquals(accountUpdateStopReason({ authMode: "chatgpt", planType: "team", reason: null }), null);
  billingMessage(accountUpdateStopReason({ authMode: null, planType: "enterprise_cbp_automation" }));
  assert(billingMessage(accountUpdateStopReason({ authMode: "apikey", planType: null })).includes("apikey"));
  // a login with tokens supplied from outside is refused on purpose
  assert(billingMessage(accountUpdateStopReason({ authMode: "chatgptAuthTokens", planType: null })).includes("chatgptAuthTokens"));
  billingMessage(accountUpdateStopReason({ authMode: null, planType: "enterprise_cbp_usage_based" }));
  billingMessage(accountUpdateStopReason({ authMode: null, planType: "unknown" }));
});

Deno.test("error notifications with a usage or spend limit code are billing stops", () => {
  const error = (codexErrorInfo: unknown) => ({ error: { message: "x", codexErrorInfo, additionalDetails: null }, willRetry: false, threadId: "t", turnId: "u" });
  for (const code of ["usageLimitExceeded", "apiKeySpendLimitExceeded", "projectSpendLimitExceeded", "organizationSpendLimitExceeded", "gatewaySpendLimitExceeded"]) {
    assert(billingMessage(errorStopReason(error(code))).includes(code), code);
  }
  billingMessage(errorStopReason(error({ usageLimitExceeded: {} })));
  assertEquals(errorStopReason(error("serverOverloaded")), null);
  assertEquals(errorStopReason(error({ httpConnectionFailed: { httpStatusCode: 401 } })), null);
  assertEquals(errorStopReason(null), null);
});

Deno.test("stopError makes a BillingGuardError for billing stops", () => {
  assertInstanceOf(stopError({ kind: "billing", message: "m" }), BillingGuardError);
});

// --- final review B, C, D1, D2, D4 ---

Deno.test("config/read: openai_base_url set to anything stops; null runs; an unreadable reply stops", () => {
  const config = (openai_base_url: unknown) => ({ config: { model_provider: null, openai_base_url }, origins: {}, layers: null });
  assertEquals(configStopReason(config(null)), null);
  for (const url of ["http://127.0.0.1:9/v1", "https://api.openai.com/v1", ""]) {
    assert(billingMessage(configStopReason(config(url))).includes("openai_base_url"), url);
  }
  // the key is in every reply of Codex 0.180.0 (null when unset); without it the setting is unknown
  billingMessage(configStopReason({ config: { model_provider: null }, origins: {}, layers: null }));
  for (const reply of [null, undefined, "x", {}, { config: null }, { config: "x" }, { config: [] }]) {
    billingMessage(configStopReason(reply));
  }
});

Deno.test("an absent rateLimitsByLimitId stops; null is allowed", () => {
  assertEquals(rateLimitsStopReason(limits(okSnapshot(), null), PLUS), null);
  const { rateLimitsByLimitId: _, ...absent } = limits(okSnapshot());
  assert(billingMessage(rateLimitsStopReason(absent, PLUS)).includes("rateLimitsByLimitId"));
});

Deno.test("credits with hasCredits false: a positive balance stops, an unparsable one stops, null or zero passes", () => {
  const withBalance = (balance: unknown) => okSnapshot({ credits: { hasCredits: false, unlimited: false, balance } as never });
  for (const balance of [null, "0", "0.00", " 0 "]) assertEquals(snapshotStopReason(withBalance(balance), PLUS), null, String(balance));
  for (const balance of ["5", "0.01", "12.50"]) {
    assert(billingMessage(snapshotStopReason(withBalance(balance), PLUS)).includes("크레딧"), balance);
  }
  for (const balance of ["abc", "", "  ", 5, true, {}]) {
    assert(billingMessage(snapshotStopReason(withBalance(balance), PLUS)).includes("balance"), String(balance));
  }
  billingMessage(snapshotStopReason(okSnapshot({ credits: { hasCredits: false, unlimited: false } as never }), PLUS));
});

Deno.test("a limit update goes to the bucket of its limitId; to the main snapshot when it matches the main one, is null or matches nothing", () => {
  const read = {
    ordinaryUsageAllowed: true,
    rateLimits: okSnapshot({ limitId: "codex" }),
    rateLimitsByLimitId: { codex: okSnapshot({ limitId: "codex" }), codex_other: okSnapshot({ limitId: "codex_other" }) },
  };
  const full = (limitId: string | null) => ({ limitId, primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: null } });
  const other = mergeLimitUpdate(read, full("codex_other"));
  assertEquals(other.rateLimits, read.rateLimits);
  assertEquals(other.rateLimitsByLimitId?.codex, read.rateLimitsByLimitId.codex);
  assertEquals(other.rateLimitsByLimitId?.codex_other?.primary?.usedPercent, 100);
  billingMessage(rateLimitsStopReason(other, PLUS));

  const main = mergeLimitUpdate(read, full("codex"));
  assertEquals([main.rateLimits.primary?.usedPercent, main.rateLimitsByLimitId?.codex?.primary?.usedPercent], [100, 100]);
  assertEquals(main.rateLimitsByLimitId?.codex_other, read.rateLimitsByLimitId.codex_other);

  for (const limitId of [null, "nowhere"]) {
    const merged = mergeLimitUpdate(read, full(limitId));
    assertEquals(merged.rateLimits.primary?.usedPercent, 100, String(limitId));
    assertEquals(merged.rateLimitsByLimitId, read.rateLimitsByLimitId, String(limitId));
  }
  assertEquals(mergeLimitUpdate(read, "garbage"), read);
  // a missing main snapshot stays missing (and stops the job)
  const noMain = { ...read, rateLimits: null as never };
  assertEquals(mergeLimitUpdate(noMain, full(null)).rateLimits, null);
});

Deno.test("describeBillingState: one [codex] line with the non-secret billing values only", () => {
  const account = {
    account: { type: "chatgpt", email: "someone@example.com", planType: "plus", workspaceName: "Secret Workspace" },
    userId: "user-SECRET-1",
    requiresOpenaiAuth: true,
  };
  const limitsRead = {
    ordinaryUsageAllowed: null,
    rateLimits: okSnapshot({ credits: { hasCredits: false, unlimited: false, balance: "0" } }),
    rateLimitsByLimitId: { codex: okSnapshot(), codex_other: okSnapshot() },
    accountId: "acct-SECRET-2",
    rateLimitResetCredits: null,
    rateLimitUpsell: null,
  };
  const line = describeBillingState("c1", { account, plan: PLUS, limits: limitsRead });
  assertEquals(
    line,
    "[codex] c1 billing state: account=chatgpt requiresOpenaiAuth=true planType=plus planClass=personal" +
      " ordinaryUsageAllowed=null credits=object hasCredits=false unlimited=false balance=0" +
      " spendControlReached=false rateLimitReachedType=null snapshotPlanType=plus primary=10 secondary=20" +
      " limitIds=[codex,codex_other]",
  );
  for (const secret of ["someone@example.com", "Secret Workspace", "user-SECRET-1", "acct-SECRET-2"]) {
    assertEquals(line.includes(secret), false, secret);
  }
  assertEquals(
    describeBillingState("c1", { account, plan: TEAM, limits: { ...limitsRead, rateLimits: okSnapshot({ credits: null, primary: null }), rateLimitsByLimitId: null }, modelProvider: "openai" }),
    "[codex] c1 billing state: account=chatgpt requiresOpenaiAuth=true planType=plus planClass=workspace" +
      " ordinaryUsageAllowed=null credits=null spendControlReached=false rateLimitReachedType=null snapshotPlanType=plus" +
      " primary=null secondary=20 limitIds=null modelProvider=openai",
  );
  assertEquals(
    describeBillingState("c1", { account: { account: null, userId: "u-1", requiresOpenaiAuth: true } }),
    "[codex] c1 billing state: account=null requiresOpenaiAuth=true planType=absent planClass=absent limits=unread",
  );
  assertEquals(describeBillingState("c1", {}), "[codex] c1 billing state: account=unread limits=unread");
  // a value that is not a plain token is quoted and cut, so it cannot forge other fields
  assert(describeBillingState("c1", { account: { account: { type: "x y=1" }, requiresOpenaiAuth: true } }).includes('account="x y=1"'));
});
