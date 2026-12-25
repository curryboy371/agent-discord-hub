// backends/claude/billing-guard.ts
// Never pay per use: run only on the Claude subscription login, and stop when the subscription
// limit is reached instead of falling through to API-key billing or extra usage (overage).
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

/** Env vars that switch the CLI to per-use billing (API key or cloud provider). */
export const BILLING_ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
] as const;

export { BillingGuardError } from "../errors.ts";

export function findBillingEnv(env: Record<string, string | undefined>): string[] {
  return BILLING_ENV_KEYS.filter((key) => env[key]?.trim());
}

export function stripBillingEnv(env: Record<string, string>): void {
  for (const key of BILLING_ENV_KEYS) delete env[key];
}

function formatReset(epochSeconds: unknown): string {
  if (typeof epochSeconds !== "number") return "";
  const at = new Date(epochSeconds * 1000).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" });
  return ` (초기화: ${at})`;
}

/**
 * Returns why the run must stop to avoid charges, or null.
 * - init: the subscription login reports apiKeySource "none"; anything else is a billed key
 *   (env, apiKeyHelper or project settings). Unknown values also stop: fail closed.
 * - rate_limit_event: status "rejected" means the subscription limit is used up;
 *   isUsingOverage means extra usage (billed) is covering the request.
 */
export function billingStopReason(message: SDKMessage): string | null {
  if (message.type === "system" && message.subtype === "init") {
    const source = (message as { apiKeySource?: unknown }).apiKeySource;
    if (source !== "none") {
      return `구독 로그인이 아닌 과금 인증(${String(source)})으로 실행되려 해서 중단했어요. API 키 설정을 지우고 구독으로 로그인해 주세요.`;
    }
    return null;
  }
  if (message.type === "rate_limit_event") {
    const info = message.rate_limit_info as { status?: string; resetsAt?: unknown; isUsingOverage?: boolean };
    if (info.isUsingOverage) {
      return `구독 한도를 넘어 추가 사용량(과금)이 쓰이기 시작해서 중단했어요${formatReset(info.resetsAt)}. claude.ai 설정에서 추가 사용량을 꺼 두세요.`;
    }
    if (info.status === "rejected") {
      return `구독 사용 한도에 도달해서 중단했어요${formatReset(info.resetsAt)}.`;
    }
  }
  return null;
}
