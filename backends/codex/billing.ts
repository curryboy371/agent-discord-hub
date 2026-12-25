// backends/codex/billing.ts
// Never pay per use: run only on a ChatGPT subscription login, through OpenAI's own model
// provider without an `openai_base_url`, on a plan that is not billed by usage, while the account holds
// no credits (no flag, no positive balance) and has usage left. Pure rules; turn.ts calls them and throws. A value that is missing or of an unknown kind stops
// the job. Plans fall in three classes (planClass): billed plans always stop; personal plans may
// report `credits`, `spendControlReached` and `ordinaryUsageAllowed` as null (unavailable); workspace
// plans run only on positive evidence that they hold no credits and no spend control is reached.
// Also treated as "known" rather than missing: `rateLimitReachedType: null` (not reached) and a null
// usage window (the plan has no such window), as long as one window is present.
import { BillingGuardError } from "../errors.ts";
import type { GetAccountRateLimitsResponse, RateLimitSnapshot, RateLimitWindow } from "./protocol.ts";

export interface StopReason {
  /** "login": not logged in at all (a plain error). "billing": a BillingGuardError. */
  kind: "login" | "billing";
  message: string;
}

/**
 * billed: usage-billed or unknown, never run. personal: a personal subscription, which has no path
 * to billing once login, provider, plan and credits are checked. workspace: every other plan.
 */
export type PlanClass = "billed" | "personal" | "workspace";

export interface Plan {
  name: string;
  class: PlanClass;
}

/** Personal subscription plans. */
export const PERSONAL_PLANS: readonly string[] = ["free", "go", "plus", "pro", "prolite", "promax"];

/** A plan whose name contains one of these is billed by usage. */
export const BILLED_PLAN_MARKERS: readonly string[] = ["usage_based", "consumption", "cbp"];

/** The bot runs Codex only through this model provider (OpenAI on the ChatGPT login). */
export const OPENAI_MODEL_PROVIDER = "openai";

/** `codexErrorInfo` values that mean a usage or spend limit stopped the request. */
export const LIMIT_ERROR_CODES: readonly string[] = [
  "usageLimitExceeded",
  "apiKeySpendLimitExceeded",
  "projectSpendLimitExceeded",
  "organizationSpendLimitExceeded",
  "gatewaySpendLimitExceeded",
];

export const NOT_LOGGED_IN_MESSAGE =
  "Codex가 봇 호스트에 로그인되어 있지 않아요. 호스트에서 `codex login`으로 ChatGPT 계정에 로그인해 주세요.";

const CREDITS_MESSAGE =
  "계정에 크레딧이 있어 중단했어요. 사용 한도를 넘으면 크레딧이 자동으로 쓰여 과금될 수 있어서, Codex는 크레딧이 없는 계정에서만 실행해요.";

function billing(message: string): StopReason {
  return { kind: "billing", message };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatReset(epochSeconds: number | null | undefined): string {
  if (typeof epochSeconds !== "number" || !Number.isFinite(epochSeconds)) return "";
  const at = new Date(epochSeconds * 1000).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" });
  return ` (초기화: ${at})`;
}

function missing(field: string): StopReason {
  return billing(`사용량 정보를 확인할 수 없어 중단했어요 (${field}).`);
}

export function planClass(name: string): PlanClass {
  if (name === "unknown" || BILLED_PLAN_MARKERS.some((m) => name.includes(m))) return "billed";
  return PERSONAL_PLANS.includes(name) ? "personal" : "workspace";
}

export function planOf(name: string): Plan {
  return { name, class: planClass(name) };
}

const STRICTNESS: Record<PlanClass, number> = { personal: 0, workspace: 1, billed: 2 };

/** The plan whose class is stricter (a on a tie). */
export function stricterPlan(a: Plan, b: Plan): Plan {
  return STRICTNESS[b.class] > STRICTNESS[a.class] ? b : a;
}

/** Why a plan value cannot be used, or null. */
function planStopReason(plan: unknown): StopReason | null {
  if (typeof plan !== "string" || plan === "") return billing("요금제를 확인할 수 없어 중단했어요.");
  if (plan === "unknown") return billing("요금제를 확인할 수 없어(unknown) 중단했어요.");
  if (planClass(plan) === "billed") return billing(`사용량만큼 과금되는 요금제(${plan})라서 중단했어요.`);
  return null;
}

function workspaceUnconfirmed(plan: Plan, field: string): StopReason {
  return billing(
    `워크스페이스 요금제(${plan.name})의 크레딧·지출 한도 상태를 확인할 수 없어 중단했어요 (${field}). 워크스페이스 요금제는 크레딧이 없고 지출 한도에 닿지 않았다는 응답이 있을 때만 실행해요.`,
  );
}

/** Checks the `account/read` result. */
export function accountStopReason(response: unknown): StopReason | null {
  if (!isObject(response) || !("account" in response)) return billing("Codex 계정 정보를 확인할 수 없어 중단했어요.");
  // false: the configured model provider does not use the OpenAI login (e.g. a per-use API provider in config.toml)
  if (response.requiresOpenaiAuth !== true) {
    return billing(
      "Codex가 ChatGPT 로그인을 쓰지 않는 다른 모델 제공자로 설정되어 있어 중단했어요. 사용량만큼 과금될 수 있어요. 호스트의 Codex 설정(CODEX_HOME의 config.toml)을 확인해 주세요.",
    );
  }
  const account = response.account;
  if (account === null) return { kind: "login", message: NOT_LOGGED_IN_MESSAGE };
  if (!isObject(account) || typeof account.type !== "string") return billing("Codex 계정 정보를 확인할 수 없어 중단했어요.");
  if (account.type !== "chatgpt") {
    return billing(
      `ChatGPT 구독 로그인이 아닌 과금 인증(${account.type})으로 실행되려 해서 중단했어요. 호스트에서 \`codex login\`으로 ChatGPT 계정에 로그인해 주세요.`,
    );
  }
  return planStopReason(account.planType);
}

/** The account's plan; call only after accountStopReason returned null. */
export function accountPlan(response: unknown): Plan {
  return planOf(String((response as { account: { planType: string } }).account.planType));
}

function windowOf(value: unknown, name: string): { window: RateLimitWindow | null } | { stop: StopReason } {
  if (value === null) return { window: null };
  if (!isObject(value) || typeof value.usedPercent !== "number" || !Number.isFinite(value.usedPercent)) {
    return { stop: missing(`${name}.usedPercent`) };
  }
  return { window: value as unknown as RateLimitWindow };
}

/** The stricter of `plan` and the snapshot's own plan; a stop when the snapshot's plan is unusable. */
function snapshotPlan(snapshot: Record<string, unknown>, plan: Plan): { plan: Plan } | { stop: StopReason } {
  const own = snapshot.planType;
  if (own === null) return { plan };
  const reason = planStopReason(own);
  if (reason) return { stop: reason };
  return { plan: stricterPlan(plan, planOf(own as string)) };
}

/** A credits balance as a number (0 for null), or undefined when it cannot be read. */
function balanceOf(value: unknown): number | undefined {
  if (value === null) return 0;
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const n = Number(value.trim());
  return Number.isFinite(n) ? n : undefined;
}

/** Checks one rate limit snapshot under `plan` (the account's plan, or a stricter one). */
export function snapshotStopReason(snapshot: unknown, plan: Plan): StopReason | null {
  if (!isObject(snapshot)) return missing("rateLimits");
  if (!("planType" in snapshot)) return missing("planType");
  const planned = snapshotPlan(snapshot, plan);
  if ("stop" in planned) return planned.stop;
  const effective = planned.plan;
  const billedPlan = planStopReason(effective.name);
  if (billedPlan) return billedPlan;

  const windows: RateLimitWindow[] = [];
  for (const name of ["primary", "secondary"] as const) {
    const result = windowOf(snapshot[name], name);
    if ("stop" in result) return result.stop;
    if (result.window) windows.push(result.window);
  }
  if (windows.length === 0) return missing("primary/secondary");
  const full = windows.filter((w) => w.usedPercent >= 100);
  const reset = formatReset(full.map((w) => w.resetsAt ?? NaN).filter(Number.isFinite).sort((a, b) => b - a)[0]);

  const reached = snapshot.rateLimitReachedType;
  if (reached === undefined || (reached !== null && typeof reached !== "string")) return missing("rateLimitReachedType");
  if (typeof reached === "string") return billing(`사용 한도에 도달해서 중단했어요 (${reached})${reset}.`);

  const spend = snapshot.spendControlReached;
  if (spend !== null && typeof spend !== "boolean") return missing("spendControlReached");
  if (spend === true) return billing(`지출 한도에 도달해서 중단했어요${reset}.`);

  if (full.length > 0) return billing(`사용 한도에 도달해서 중단했어요${reset}.`);

  const credits = snapshot.credits;
  if (credits === undefined) return missing("credits");
  if (credits !== null) {
    if (!isObject(credits) || typeof credits.hasCredits !== "boolean" || typeof credits.unlimited !== "boolean") {
      return missing("credits");
    }
    if (credits.hasCredits || credits.unlimited) return billing(CREDITS_MESSAGE);
    // hasCredits false with a balance above zero still means credits are held
    const balance = balanceOf(credits.balance);
    if (balance === undefined) return missing("credits.balance");
    if (balance > 0) return billing(CREDITS_MESSAGE);
  }

  if (effective.class === "workspace") {
    if (credits === null) return workspaceUnconfirmed(effective, "credits");
    if (spend === null) return workspaceUnconfirmed(effective, "spendControlReached");
  }
  return null;
}

/** The stricter of `plan` and every snapshot's plan in an `account/rateLimits/read` result. */
function responsePlan(snapshots: unknown[], plan: Plan): Plan {
  let result = plan;
  for (const snapshot of snapshots) {
    if (isObject(snapshot) && typeof snapshot.planType === "string" && snapshot.planType !== "") {
      result = stricterPlan(result, planOf(snapshot.planType));
    }
  }
  return result;
}

/**
 * Checks the `account/rateLimits/read` result (or the bot's merged copy of it): `ordinaryUsageAllowed`,
 * the main snapshot and every per-limit snapshot, under the stricter of `plan` and the snapshots' plans.
 */
export function rateLimitsStopReason(response: unknown, plan: Plan): StopReason | null {
  if (!isObject(response)) return missing("rateLimits");
  // required by the protocol; null (no per-limit view) is allowed, an absent key is not
  const byId = response.rateLimitsByLimitId;
  if (byId !== null && !isObject(byId)) return missing("rateLimitsByLimitId");
  const snapshots = [response.rateLimits, ...(isObject(byId) ? Object.values(byId) : [])];
  const effective = responsePlan(snapshots, plan);
  for (const snapshot of snapshots) {
    const reason = snapshotStopReason(snapshot, effective);
    if (reason) return reason;
  }
  const ordinary = response.ordinaryUsageAllowed;
  if (ordinary !== null && typeof ordinary !== "boolean") return missing("ordinaryUsageAllowed");
  if (ordinary === false) return billing("포함된 사용량으로 실행하는 것이 허용되지 않은 상태라서 중단했어요 (ordinaryUsageAllowed: false).");
  if (ordinary === null && effective.class === "workspace") return workspaceUnconfirmed(effective, "ordinaryUsageAllowed");
  return null;
}

/**
 * Merges a sparse `account/rateLimits/updated` snapshot into the last known one: a null or absent
 * field in the update keeps the earlier value (the server documents nulls there as "not sent").
 */
export function mergeSnapshot(previous: RateLimitSnapshot, update: unknown): RateLimitSnapshot {
  if (!isObject(update)) return previous;
  const merged: Record<string, unknown> = { ...previous };
  for (const [key, value] of Object.entries(update)) {
    if (value !== null && value !== undefined) merged[key] = value;
  }
  return merged as unknown as RateLimitSnapshot;
}

/**
 * Applies one `account/rateLimits/updated` snapshot: to the `rateLimitsByLimitId` bucket whose key is
 * its `limitId`, and to the main snapshot when its `limitId` is the main one's, null, or matches no
 * bucket. A main snapshot or bucket that is not an object stays as it is (and stops the job).
 */
export function mergeLimitUpdate(limits: GetAccountRateLimitsResponse, update: unknown): GetAccountRateLimitsResponse {
  if (!isObject(update)) return limits;
  const limitId = typeof update.limitId === "string" ? update.limitId : null;
  const byId: Record<string, unknown> | null = isObject(limits.rateLimitsByLimitId) ? limits.rateLimitsByLimitId : null;
  const inBucket = limitId !== null && byId !== null && Object.hasOwn(byId, limitId);
  const main: unknown = limits.rateLimits;
  const toMain = limitId === null || !inBucket || (isObject(main) && main.limitId === limitId);
  let result = limits;
  if (inBucket && isObject(byId![limitId!])) {
    const bucket = byId![limitId!] as unknown as RateLimitSnapshot;
    result = { ...result, rateLimitsByLimitId: { ...limits.rateLimitsByLimitId, [limitId!]: mergeSnapshot(bucket, update) } };
  }
  if (toMain && isObject(main)) result = { ...result, rateLimits: mergeSnapshot(limits.rateLimits, update) };
  return result;
}

/** Checks the `config/read` result: `openai_base_url` must be present and null. */
export function configStopReason(response: unknown): StopReason | null {
  if (!isObject(response) || !isObject(response.config)) return billing("Codex 설정을 확인할 수 없어 중단했어요 (config/read).");
  const config = response.config;
  if (!("openai_base_url" in config)) return billing("Codex 설정을 확인할 수 없어 중단했어요 (openai_base_url).");
  if (config.openai_base_url !== null) {
    return billing(
      "Codex 설정에 openai_base_url이 지정되어 있어 중단했어요. 요청이 OpenAI가 아닌 다른 서버로 가서 과금될 수 있어요. 호스트의 Codex 설정(CODEX_HOME의 config.toml)에서 openai_base_url을 지워 주세요.",
    );
  }
  return null;
}

/** What `describeBillingState` logs; each part is what the bot has read so far. */
export interface BillingState {
  /** The `account/read` result. */
  account?: unknown;
  /** The plan the bot applies (the account's, or a stricter one seen since). */
  plan?: Plan;
  /** The `account/rateLimits/read` result with later updates merged. */
  limits?: unknown;
  /** The `thread/start` or `thread/resume` reply's `modelProvider`; logged only when given. */
  modelProvider?: unknown;
}

/** A value for a log line: plain tokens as they are, other strings quoted and cut, no object contents. */
function logValue(value: unknown): string {
  if (value === undefined) return "absent";
  if (value === null || typeof value === "boolean" || typeof value === "number") return String(value);
  if (typeof value === "string") return /^[\w.:-]{1,64}$/.test(value) ? value : JSON.stringify(value.slice(0, 64));
  return Array.isArray(value) ? "array" : "object";
}

function field(record: unknown, key: string): unknown {
  return isObject(record) ? record[key] : undefined;
}

function windowValue(value: unknown): string {
  if (isObject(value)) return logValue(value.usedPercent);
  return logValue(value);
}

/**
 * One log line with the billing values the bot decided on, and nothing that identifies the account
 * (no email, user, account or workspace name, no token). `[codex] <channel> billing state: ...`.
 */
export function describeBillingState(channelId: string, state: BillingState): string {
  const parts: string[] = [];
  if (state.account === undefined) parts.push("account=unread");
  else {
    const account = field(state.account, "account");
    parts.push(`account=${account === null ? "null" : logValue(field(account, "type"))}`);
    parts.push(`requiresOpenaiAuth=${logValue(field(state.account, "requiresOpenaiAuth"))}`);
    parts.push(`planType=${logValue(field(account, "planType"))}`);
    parts.push(`planClass=${state.plan ? state.plan.class : "absent"}`);
  }
  if (state.limits === undefined) parts.push("limits=unread");
  else {
    const main = field(state.limits, "rateLimits");
    parts.push(`ordinaryUsageAllowed=${logValue(field(state.limits, "ordinaryUsageAllowed"))}`);
    const credits = field(main, "credits");
    parts.push(`credits=${logValue(credits)}`);
    if (isObject(credits)) {
      for (const key of ["hasCredits", "unlimited", "balance"]) parts.push(`${key}=${logValue(credits[key])}`);
    }
    for (const key of ["spendControlReached", "rateLimitReachedType"]) parts.push(`${key}=${logValue(field(main, key))}`);
    parts.push(`snapshotPlanType=${logValue(field(main, "planType"))}`);
    parts.push(`primary=${windowValue(field(main, "primary"))}`, `secondary=${windowValue(field(main, "secondary"))}`);
    const byId = field(state.limits, "rateLimitsByLimitId");
    parts.push(`limitIds=${isObject(byId) ? `[${Object.keys(byId).map(logValue).join(",")}]` : logValue(byId)}`);
  }
  if ("modelProvider" in state) parts.push(`modelProvider=${logValue(state.modelProvider)}`);
  return `[codex] ${channelId} billing state: ${parts.join(" ")}`;
}

/** Checks `account/updated`. Null fields are "not sent" and pass. */
export function accountUpdateStopReason(params: unknown): StopReason | null {
  if (!isObject(params)) return null;
  const { authMode, planType } = params;
  if (authMode !== null && authMode !== undefined && authMode !== "chatgpt") {
    return billing(`ChatGPT 구독 로그인이 아닌 과금 인증(${String(authMode)})으로 바뀌어서 중단했어요.`);
  }
  if (planType !== null && planType !== undefined) return planStopReason(planType);
  return null;
}

/** Checks an `error` notification (or a failed turn's `{ error }`) for a usage or spend limit. */
export function errorStopReason(params: unknown): StopReason | null {
  if (!isObject(params) || !isObject(params.error)) return null;
  const info = params.error.codexErrorInfo;
  const code = typeof info === "string" ? info : isObject(info) ? Object.keys(info).find((k) => LIMIT_ERROR_CODES.includes(k)) : undefined;
  if (code && LIMIT_ERROR_CODES.includes(code)) return billing(`사용 한도에 도달해서 중단했어요 (${code}).`);
  return null;
}

/** The error to throw for a stop reason. */
export function stopError(reason: StopReason): Error {
  return reason.kind === "login" ? new Error(reason.message) : new BillingGuardError(reason.message);
}
