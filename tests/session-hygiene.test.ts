// tests/session-hygiene.test.ts
import { assert, assertEquals } from "jsr:@std/assert@1";
import {
  describeSession,
  ANSWER_WAIT_MS,
  appendRecentPrompt,
  attachmentBlock,
  buildJudgePrompt,
  cutText,
  DEFAULT_SESSION_HYGIENE,
  describeSessionQuestion,
  formatTokens,
  JUDGE_TIMEOUT_MS,
  parseJudgeAnswer,
  personText,
  parseRecentPrompts,
  PROMPT_PREVIEW_MAX,
  RECENT_PROMPT_MAX,
  RECENT_PROMPTS_KEPT,
  sessionCheck,
  type SessionCheckInput,
  type SessionHygieneSettings,
  SUMMARY_PROMPT,
  TOPIC_IDLE_MS,
  withCarriedSummary,
} from "../hub/session-hygiene.ts";

/** Local times, like the bot host's clock. */
const DEC24_22H = new Date(2026, 11, 24, 22, 0).toISOString();
const DEC25_01H = new Date(2026, 11, 25, 1, 0);
const DEC25_02H = new Date(2026, 11, 25, 2, 0);
const DEC25_09H = new Date(2026, 11, 25, 9, 0);
const DEC25_23H = new Date(2026, 11, 25, 23, 0);

function state(overrides: Partial<SessionCheckInput> = {}): SessionCheckInput {
  return {
    sessionId: "s-1",
    sessionBackend: "claude",
    lastJobAt: DEC24_22H,
    contextTokens: 1000,
    recentPrompts: ["fix the login bug"],
    sizeSnoozeUntil: null,
    ...overrides,
  };
}

const ON: SessionHygieneSettings = { askTokens: 150_000, snoozeHours: 6, topicCheck: true };
const DEFAULTS: SessionHygieneSettings = { askTokens: 100_000, snoozeHours: 2, topicCheck: true };

Deno.test("the fixed values", () => {
  assertEquals(
    [TOPIC_IDLE_MS, ANSWER_WAIT_MS, JUDGE_TIMEOUT_MS, RECENT_PROMPTS_KEPT, RECENT_PROMPT_MAX, PROMPT_PREVIEW_MAX],
    [4 * 3_600_000, 1_800_000, 45_000, 3, 300, 100],
  );
  assertEquals(DEFAULT_SESSION_HYGIENE, DEFAULTS);
});

Deno.test("sessionCheck: no session, or a session another backend made, asks nothing", () => {
  const big = { contextTokens: 900_000 };
  assertEquals(sessionCheck(state({ ...big, sessionId: null, sessionBackend: null }), "claude", DEC25_09H, ON), "none");
  assertEquals(sessionCheck(state({ ...big, sessionBackend: "codex" }), "claude", DEC25_09H, ON), "none");
});

Deno.test("sessionCheck: size below the threshold asks nothing, at the threshold asks", () => {
  const today = { lastJobAt: DEC25_01H.toISOString() };
  assertEquals(sessionCheck(state({ ...today, contextTokens: 149_999 }), "claude", DEC25_02H, ON), "none");
  assertEquals(sessionCheck(state({ ...today, contextTokens: 150_000 }), "claude", DEC25_02H, ON), "size");
  assertEquals(sessionCheck(state({ ...today, contextTokens: null }), "claude", DEC25_02H, ON), "none");
});

Deno.test("sessionCheck: a snooze in the future silences the size question, an expired one does not", () => {
  const big = { lastJobAt: DEC25_01H.toISOString(), contextTokens: 200_000 };
  const later = new Date(DEC25_02H.getTime() + 60_000).toISOString();
  const earlier = new Date(DEC25_02H.getTime() - 60_000).toISOString();
  assertEquals(sessionCheck(state({ ...big, sizeSnoozeUntil: later }), "claude", DEC25_02H, ON), "none");
  assertEquals(sessionCheck(state({ ...big, sizeSnoozeUntil: earlier }), "claude", DEC25_02H, ON), "size");
});

Deno.test("sessionCheck: threshold 0 turns the size question off", () => {
  const off = { ...ON, askTokens: 0 };
  assertEquals(sessionCheck(state({ lastJobAt: DEC25_01H.toISOString(), contextTokens: 900_000 }), "claude", DEC25_02H, off), "none");
});

Deno.test("sessionCheck: the subject check needs a new local date and 4 hours of idle time", () => {
  // same date, 22 hours later
  assertEquals(sessionCheck(state({ lastJobAt: DEC25_01H.toISOString() }), "claude", DEC25_23H, ON), "none");
  // next date, 3 hours later
  assertEquals(sessionCheck(state(), "claude", DEC25_01H, ON), "none");
  // next date, exactly 4 hours later
  assertEquals(sessionCheck(state(), "claude", DEC25_02H, ON), "topic");
  // next date, 11 hours later
  assertEquals(sessionCheck(state(), "claude", DEC25_09H, ON), "topic");
});

Deno.test("sessionCheck: the subject check off, no last job or no remembered prompt asks nothing", () => {
  assertEquals(sessionCheck(state(), "claude", DEC25_09H, { ...ON, topicCheck: false }), "none");
  assertEquals(sessionCheck(state({ lastJobAt: null }), "claude", DEC25_09H, ON), "none");
  assertEquals(sessionCheck(state({ recentPrompts: [] }), "claude", DEC25_09H, ON), "none");
});

Deno.test("sessionCheck: size comes before topic; a snoozed size falls through to topic", () => {
  assertEquals(sessionCheck(state({ contextTokens: 200_000 }), "claude", DEC25_09H, ON), "size");
  const snoozed = { contextTokens: 200_000, sizeSnoozeUntil: new Date(DEC25_09H.getTime() + 1).toISOString() };
  assertEquals(sessionCheck(state(snoozed), "claude", DEC25_09H, ON), "topic");
});

Deno.test("both checks off: nothing is ever asked", () => {
  const off = { askTokens: 0, snoozeHours: 6, topicCheck: false };
  assertEquals(sessionCheck(state({ contextTokens: 900_000 }), "claude", DEC25_09H, off), "none");
});

Deno.test("recent prompts: 3 kept, each cut to 300 characters, unreadable JSON is an empty list", () => {
  let list: string[] = [];
  for (const p of ["a", "b", "c", "d"]) list = appendRecentPrompt(list, p);
  assertEquals(list, ["b", "c", "d"]);
  assertEquals(appendRecentPrompt([], "x".repeat(500))[0].length, 300);
  assertEquals(parseRecentPrompts(JSON.stringify(["a", 1, "b"])), ["a", "b"]);
  assertEquals([parseRecentPrompts(null), parseRecentPrompts("{"), parseRecentPrompts("{}")], [[], [], []]);
  // a surrogate pair is never cut in half
  assertEquals(cutText("😀😀😀", 2), "😀😀");
});

Deno.test("token counts: 만 units from 10,000 up, digits with separators below", () => {
  assertEquals(formatTokens(230_000), "약 23만 토큰");
  assertEquals(formatTokens(235_000), "약 24만 토큰");
  assertEquals(formatTokens(10_000), "약 1만 토큰");
  assertEquals(formatTokens(8_500), "8,500 토큰");
  assertEquals(formatTokens(0), "0 토큰");
});

Deno.test("the question names the reason and the numbers", () => {
  assertEquals(
    describeSessionQuestion({ kind: "size", contextTokens: 230_000 }),
    "대화가 약 23만 토큰 쌓였어요. 메시지를 보낼 때마다 이만큼을 다시 읽습니다.",
  );
  const topic = describeSessionQuestion({ kind: "topic", lastJobAt: DEC24_22H, lastPrompt: `fix\nthe ${"x".repeat(200)}` });
  const [head, preview] = topic.split("\n");
  assertEquals(head, "마지막 대화(12월 24일) 이후 다른 주제로 보여요.");
  assertEquals(preview, `마지막 요청: fix the ${"x".repeat(92)}`);
  assertEquals(describeSessionQuestion({ kind: "topic", lastJobAt: DEC24_22H, lastPrompt: null }), head);
});

Deno.test("the carried summary is put in front of the request", () => {
  assertEquals(withCarriedSummary("did X", "now do Y"), "[이전 대화 요약]\ndid X\n\n[요청]\nnow do Y");
  assert(SUMMARY_PROMPT.includes("300 words") && SUMMARY_PROMPT.includes("Do not use any tools"));
});

Deno.test("the judge prompt lists the recent prompts and the new message", () => {
  const prompt = buildJudgePrompt(["first", "second"], "new one");
  assert(prompt.includes("1. first\n2. second"));
  assert(prompt.endsWith("New message:\nnew one"));
  assert(prompt.includes("SAME or DIFFERENT") && prompt.includes("unsure, answer SAME"));
});

Deno.test("the judge answer: the last SAME or DIFFERENT decides, neither counts as same", () => {
  assertEquals(parseJudgeAnswer("SAME"), "same");
  assertEquals(parseJudgeAnswer("DIFFERENT"), "different");
  assertEquals(parseJudgeAnswer("Different."), "different");
  assertEquals(parseJudgeAnswer("Not the same thing at all: DIFFERENT"), "different");
  assertEquals(parseJudgeAnswer("DIFFERENT? No, SAME"), "same");
  assertEquals(parseJudgeAnswer("I cannot tell"), "same");
  assertEquals(parseJudgeAnswer("SAMEDIFFERENT"), "same");
  assertEquals(parseJudgeAnswer(""), "same");
});

Deno.test("personText cuts the bot's attachment block off the person's text", () => {
  assertEquals(personText(`look at this${attachmentBlock(["/p/a.png", "/p/b.txt"])}`), "look at this");
  assertEquals(attachmentBlock(["/p/a.png"]), "\n\n[첨부 파일]\n- /p/a.png");
  // a message of attachments only has no text of its own
  assertEquals(personText(attachmentBlock(["/p/a.png"])), "");
  assertEquals(personText("  plain text  "), "plain text");
  // the person's own "[첨부 파일]" that is not the bot's list stays
  assertEquals(personText("notes\n\n[첨부 파일]\nsee above"), "notes\n\n[첨부 파일]\nsee above");
  assertEquals(personText(`a\n\n[첨부 파일]\nmine${attachmentBlock(["/p/a.png"])}`), "a\n\n[첨부 파일]\nmine");
});

Deno.test("describeSession reports size against the ask threshold", () => {
  const rec = (contextTokens: number | null, sessionId: string | null = "s1") => ({ sessionId, sessionBackend: "claude", contextTokens });
  assertEquals(describeSession(rec(null, null), "claude", 100_000).includes("세션이 없어요"), true);
  assertEquals(describeSession(rec(null), "claude", 100_000).includes("알 수 없어요"), true);
  assertEquals(describeSession(rec(50_000), "claude", 100_000).includes("🟢"), true);
  assertEquals(describeSession(rec(75_000), "claude", 100_000).includes("🟡"), true);
  assertEquals(describeSession(rec(120_000), "claude", 100_000).includes("🔴"), true);
  assertEquals(describeSession(rec(120_000), "codex", 100_000).includes("세션이 없어요"), true);
  assertEquals(describeSession(rec(50_000), "claude", 0), "세션 크기: 약 5만 토큰");
});
