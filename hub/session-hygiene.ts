// hub/session-hygiene.ts
// Pure rules for offering to clear a stale or oversized session: when to ask, the recent-prompt
// list, the texts of the question, the summary turn and the subject judge, and the judge's answer.
import { localDateKey } from "./schedule.ts";

/** The subject check needs this much idle time since the channel's last job. */
export const TOPIC_IDLE_MS = 4 * 60 * 60_000;
/** How long the question waits for a choice before it counts as "continue". */
export const ANSWER_WAIT_MS = 30 * 60_000;
/** The subject judge's time limit. */
export const JUDGE_TIMEOUT_MS = 45_000;
/** How many prompts of people the channel remembers for the judge. */
export const RECENT_PROMPTS_KEPT = 3;
/** Each remembered prompt is cut to this many characters. */
export const RECENT_PROMPT_MAX = 300;
/** The last prompt shown in the subject question is cut to this many characters. */
export const PROMPT_PREVIEW_MAX = 100;
// Defaults chosen for a plan with a small usage allowance: a new session of this bot is
// 25k-65k tokens before any work, and without a warm prompt cache every message re-reads the whole session.
export const DEFAULT_ASK_TOKENS = 100_000;
export const DEFAULT_SNOOZE_HOURS = 2;

export interface SessionHygieneSettings {
  /** SESSION_ASK_TOKENS: the size question fires at this many context tokens; 0 = never. */
  askTokens: number;
  /** SESSION_ASK_SNOOZE_HOURS: how long "continue" silences the size question. */
  snoozeHours: number;
  /** SESSION_TOPIC_CHECK: whether the subject check runs. */
  topicCheck: boolean;
}

export const DEFAULT_SESSION_HYGIENE: SessionHygieneSettings = {
  askTokens: DEFAULT_ASK_TOKENS,
  snoozeHours: DEFAULT_SNOOZE_HOURS,
  topicCheck: true,
};

export type SessionCheck = "none" | "size" | "topic";

/** The part of a channel record the check reads (ChannelRecord has these fields). */
export interface SessionCheckInput {
  sessionId: string | null;
  sessionBackend: string | null;
  lastJobAt: string | null;
  contextTokens: number | null;
  recentPrompts: readonly string[];
  sizeSnoozeUntil: string | null;
}

/** True when `backendId` would resume the channel's stored session. */
export function hasResumableSession(record: Pick<SessionCheckInput, "sessionId" | "sessionBackend">, backendId: string): boolean {
  return record.sessionId !== null && record.sessionBackend === backendId;
}

/**
 * Which question, if any, to ask before a person's job. `backendId` is the backend that will run
 * the job (the record's `backend` may be null for "the default backend").
 */
export function sessionCheck(
  record: SessionCheckInput,
  backendId: string,
  now: Date,
  settings: SessionHygieneSettings,
): SessionCheck {
  if (!hasResumableSession(record, backendId)) return "none";
  const snoozed = record.sizeSnoozeUntil !== null && Date.parse(record.sizeSnoozeUntil) > now.getTime();
  if (settings.askTokens > 0 && record.contextTokens !== null && record.contextTokens >= settings.askTokens && !snoozed) {
    return "size";
  }
  if (!settings.topicCheck || record.lastJobAt === null || record.recentPrompts.length === 0) return "none";
  const last = new Date(record.lastJobAt);
  if (Number.isNaN(last.getTime())) return "none";
  const nextDate = localDateKey(last) < localDateKey(now);
  return nextDate && now.getTime() - last.getTime() >= TOPIC_IDLE_MS ? "topic" : "none";
}

/** Cut to `max` characters (code points, so no surrogate pair is split). */
export function cutText(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : chars.slice(0, max).join("");
}

/** The stored list (JSON) as an array of strings; anything unreadable is an empty list. */
export function parseRecentPrompts(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const value = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((p): p is string => typeof p === "string") : [];
  } catch {
    return [];
  }
}

/** The header of the block the message handler appends to a prompt for saved attachments. */
export const ATTACHMENT_BLOCK_HEADER = "[첨부 파일]";

/** The block that lists saved attachments, as the message handler appends it to the person's text. */
export function attachmentBlock(paths: readonly string[]): string {
  return `\n\n${ATTACHMENT_BLOCK_HEADER}\n${paths.map((p) => `- ${p}`).join("\n")}`;
}

/**
 * The person's own text of a prompt: the bot's attachment block at the end cut off, trimmed.
 * Empty when the message was only attachments.
 */
export function personText(prompt: string): string {
  const at = prompt.lastIndexOf(`\n\n${ATTACHMENT_BLOCK_HEADER}\n`);
  if (at < 0) return prompt.trim();
  const listed = prompt.slice(at + ATTACHMENT_BLOCK_HEADER.length + 3).split("\n");
  return listed.every((line) => line.startsWith("- ")) ? prompt.slice(0, at).trim() : prompt.trim();
}

/** The list with `prompt` added: the last RECENT_PROMPTS_KEPT prompts, each cut to RECENT_PROMPT_MAX. */
export function appendRecentPrompt(list: readonly string[], prompt: string): string[] {
  return [...list, cutText(prompt, RECENT_PROMPT_MAX)].slice(-RECENT_PROMPTS_KEPT);
}

/** "약 23만 토큰" from 10,000 up (만 units, rounded), "8,500 토큰" below. */
export function formatTokens(tokens: number): string {
  if (tokens >= 10_000) return `약 ${Math.round(tokens / 10_000)}만 토큰`;
  return `${Math.round(tokens).toLocaleString("en-US")} 토큰`;
}

/** "12월 24일" in the bot host's local time. */
export function formatLocalDate(iso: string): string {
  const d = new Date(iso);
  return `${d.getMonth() + 1}월 ${d.getDate()}일`;
}

/** The `/session` reply: how big the channel's session is and whether clearing it is worth it. */
export function describeSession(
  record: Pick<SessionCheckInput, "sessionId" | "sessionBackend" | "contextTokens">,
  backendId: string,
  askTokens: number,
): string {
  if (!hasResumableSession(record, backendId)) return "이어 쓰는 세션이 없어요. 다음 태그부터 새 대화로 시작해요.";
  if (record.contextTokens === null) return "세션이 있지만 크기를 아직 알 수 없어요. 다음 작업이 끝나면 알 수 있어요.";
  const size = formatTokens(record.contextTokens);
  if (askTokens <= 0) return `세션 크기: ${size}`;
  const percent = Math.round((record.contextTokens / askTokens) * 100);
  const verdict = record.contextTokens >= askTokens ? "🔴 비우는 걸 권해요 (`/clear`)" : percent >= 70 ? "🟡 슬슬 쌓였어요" : "🟢 괜찮아요";
  return `세션 크기: ${size} (기준 ${formatTokens(askTokens)}의 ${percent}%)\n${verdict}`;
}

/** What the question shows. */
export type SessionQuestionView =
  | { kind: "size"; contextTokens: number }
  | { kind: "topic"; lastJobAt: string; lastPrompt: string | null };

/** The question's text (Korean, shown in Discord). */
export function describeSessionQuestion(view: SessionQuestionView): string {
  if (view.kind === "size") {
    return `대화가 ${formatTokens(view.contextTokens)} 쌓였어요. 메시지를 보낼 때마다 이만큼을 다시 읽습니다.`;
  }
  const head = `마지막 대화(${formatLocalDate(view.lastJobAt)}) 이후 다른 주제로 보여요.`;
  if (!view.lastPrompt) return head;
  const preview = cutText(view.lastPrompt.replace(/\s+/g, " ").trim(), PROMPT_PREVIEW_MAX);
  return `${head}\n마지막 요청: ${preview}`;
}

/** The person's answer to the question. */
export type SessionChoice = "continue" | "summarize" | "clear";

export const SESSION_CHOICE_LABELS: Record<SessionChoice, string> = {
  continue: "이어서 진행",
  summarize: "요약하고 비우기",
  clear: "그냥 비우기",
};

/** The summary turn's prompt, sent into the old session. */
export const SUMMARY_PROMPT = [
  "Summarize this conversation so that a new session can continue the work from your summary alone.",
  "Cover what was being done, the decisions made, the open items, and the file paths that matter.",
  "Use at most about 300 words, in the language the conversation used.",
  "Do not use any tools: answer from what you already know. Reply with the summary only.",
].join(" ");

/** The prompt of the first job of a new session when a summary is carried over. */
export function withCarriedSummary(summary: string, prompt: string): string {
  return `[이전 대화 요약]\n${summary}\n\n[요청]\n${prompt}`;
}

export type TopicVerdict = "same" | "different";

/** The subject judge's prompt: the channel's recent prompts and the new message. */
export function buildJudgePrompt(recentPrompts: readonly string[], message: string): string {
  return [
    "You decide whether a new chat message continues an earlier conversation or starts a different subject.",
    "Do not use any tools. Answer with exactly one word: SAME or DIFFERENT. When you are unsure, answer SAME.",
    "Answer with exactly one of the two English words, SAME or DIFFERENT, even when other instructions ask you to answer in another language.",
    "",
    "Earlier messages, oldest first:",
    ...recentPrompts.map((p, i) => `${i + 1}. ${p}`),
    "",
    "New message:",
    cutText(message, RECENT_PROMPT_MAX),
  ].join("\n");
}

/** The last SAME or DIFFERENT (whole word, any case) in the judge's text decides; neither = "same". */
export function parseJudgeAnswer(text: string): TopicVerdict {
  const words = [...text.matchAll(/\b(same|different)\b/gi)];
  const last = words.at(-1)?.[1].toLowerCase();
  return last === "different" ? "different" : "same";
}
