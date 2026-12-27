import { assert, assertEquals } from "jsr:@std/assert@1";
import type { Message } from "discord.js";
import { classifyAttachment, createMessageHandler, safeUploadName } from "../hub/message-handler.ts";
import { PendingAnswers } from "../hub/pending-answers.ts";
import type { RunJob, SubmitResult } from "../hub/runner.ts";
import type { AgentBackend } from "../backends/types.ts";
import {
  ANSWER_FIRST_REPLY,
  type GateResult,
  JUDGING_REPLY,
  type PendingKind,
  SessionGate,
} from "../hub/session-gate.ts";
import type { SessionChoice, TopicVerdict } from "../hub/session-hygiene.ts";
import type { ChannelRecord } from "../registry/store.ts";

Deno.test("classifyAttachment blocks executables and oversized files", () => {
  assertEquals(classifyAttachment({ name: "shot.png", size: 1000, url: "" }), "ok");
  assertEquals(classifyAttachment({ name: "SETUP.EXE", size: 10, url: "" }), "blocked");
  assertEquals(classifyAttachment({ name: "run.bat", size: 10, url: "" }), "blocked");
  assertEquals(classifyAttachment({ name: "big.zip", size: 26 * 1024 * 1024, url: "" }), "too-large");
});

Deno.test("safeUploadName strips directories and odd characters", () => {
  assertEquals(safeUploadName("../../etc/passwd"), "passwd");
  assertEquals(safeUploadName("my file (1).txt"), "my_file__1_.txt");
  assertEquals(safeUploadName("스크린샷.png"), "스크린샷.png");
  assertEquals(safeUploadName(""), "file");
});

const BOT = "999";

function fakeMessage(content: string, authorId = "u1", attachments: { name: string; size: number; url: string }[] = []) {
  const replies: string[] = [];
  const reactions: string[] = [];
  const message = {
    author: { id: authorId },
    content,
    channelId: "c1",
    channel: { isThread: () => false, parentId: null },
    attachments: new Map(attachments.map((a, i) => [String(i), a])),
    reply: (p: { content: string }) => (replies.push(p.content), Promise.resolve()),
    react: (emoji: string) => (reactions.push(emoji), Promise.resolve()),
  } as unknown as Message;
  return { message, replies, reactions };
}

function handlerSetup(
  opts: {
    state?: "idle" | "running";
    pending?: PendingKind;
    result?: GateResult;
    submitResult?: SubmitResult;
    gate?: Pick<SessionGate, "pendingKind" | "check">;
    projectPath?: string;
  } = {},
) {
  const submitted: RunJob[] = [];
  const checked: [string, string][] = [];
  const pendingAnswers = new PendingAnswers();
  let release!: () => void;
  const hold = new Promise<void>((r) => (release = r));
  let pending: PendingKind | undefined = opts.pending;
  const handle = createMessageHandler({
    config: { allowedUserIds: new Set(["u1"]), agentBotIds: new Set(["bot2"]) },
    registry: { get: () => ({ channelId: "c1", projectPath: opts.projectPath ?? "/srv/projects/app-a" }) as ChannelRecord },
    runner: {
      status: () => ({ state: opts.state ?? "idle", queued: false }),
      submit: (job): SubmitResult => (submitted.push(job), opts.submitResult ?? "started"),
    },
    pendingAnswers,
    botUserId: () => BOT,
    sessionGate: opts.gate ?? {
      pendingKind: () => pending,
      check: async (_channelId, prompt, origin) => {
        checked.push([prompt, origin]);
        // a bot's check decides by itself and never holds the channel (session-gate.ts autoCheck)
        if (origin !== "user") return opts.result ?? {};
        pending = "asking";
        await hold;
        pending = undefined;
        return opts.result ?? {};
      },
    },
  });
  return { handle, submitted, checked, pendingAnswers, release };
}

Deno.test("a person's message goes through the session gate and the choice reaches the job", async () => {
  const t = handlerSetup({ result: { fresh: "summarize" } });
  const m = fakeMessage(`<@${BOT}> plan the party`);
  const done = t.handle(m.message);
  t.release();
  await done;
  assertEquals(t.checked, [["plan the party", "user"]]);
  assertEquals(t.submitted, [{ channelId: "c1", prompt: "plan the party", origin: "user", fresh: "summarize" }]);
  assertEquals(m.reactions, ["👀"]);
});

Deno.test("an agent's message goes through the automatic check and its decision reaches the job", async () => {
  const t = handlerSetup({ result: { fresh: "clear" } });
  await t.handle(fakeMessage(`<@${BOT}> run the tests`, "bot2").message);
  assertEquals(t.checked, [["run the tests", "agent"]]);
  assertEquals(t.submitted, [{ channelId: "c1", prompt: "run the tests", origin: "agent", fresh: "clear" }]);
});

Deno.test("an agent's message to a busy channel is not checked: it queues after the current work", async () => {
  const t = handlerSetup({ state: "running", result: { fresh: "clear" } });
  await t.handle(fakeMessage(`<@${BOT}> run the tests`, "bot2").message);
  assertEquals(t.checked, []);
  assertEquals(t.submitted, [{ channelId: "c1", prompt: "run the tests", origin: "agent" }]);
});

Deno.test("a second message while the question is open is answered and not queued; an agent's still runs", async () => {
  const t = handlerSetup();
  const first = t.handle(fakeMessage(`<@${BOT}> first`).message);
  await new Promise((r) => setTimeout(r, 0));
  const second = fakeMessage(`<@${BOT}> second`);
  await t.handle(second.message);
  assertEquals(second.replies, [ANSWER_FIRST_REPLY]);
  await t.handle(fakeMessage(`<@${BOT}> from a bot`, "bot2").message);
  t.release();
  await first;
  assertEquals(t.submitted.map((j) => ("prompt" in j ? j.prompt : null)), ["from a bot", "first"]);
});

Deno.test("an @mention that answers a running job's question still works while a session question is open", async () => {
  const t = handlerSetup({ state: "running", pending: "asking" });
  const waiting = t.pendingAnswers.wait("c1");
  const m = fakeMessage(`<@${BOT}> option B`);
  await t.handle(m.message);
  assertEquals(await waiting.promise, "option B");
  assertEquals([m.reactions, m.replies, t.submitted.length], [["✅"], [], 0]);
});

Deno.test("a message for a busy channel is queued without a check", async () => {
  const t = handlerSetup({ state: "running" });
  await t.handle(fakeMessage(`<@${BOT}> next`).message);
  assertEquals(t.checked, []);
  assertEquals(t.submitted.length, 1);
});

const fakeBackend: AgentBackend = {
  id: "fake",
  label: "Fake",
  effortLevels: ["low"],
  modelHint: "m-*",
  isValidModel: () => true,
  preflight: () => Promise.resolve([]),
  isResumeFailure: () => false,
  run: () => Promise.resolve({}),
};

/** A real session gate whose judge and question wait until the test settles them. */
function realGate(rec: Partial<ChannelRecord>) {
  let settleJudge!: (v: TopicVerdict) => void;
  let settleAsk!: (c: SessionChoice) => void;
  let asked = 0;
  const gate = new SessionGate({
    settings: { askTokens: 150_000, snoozeHours: 6, topicCheck: true },
    registry: {
      get: () => ({ sessionId: "s-1", sessionBackend: "fake", lastJobAt: null, contextTokens: null, recentPrompts: [], sizeSnoozeUntil: null, ...rec }) as ChannelRecord,
      setSizeSnooze: () => {},
    },
    backends: { resolve: () => fakeBackend },
    judge: () => new Promise((r) => (settleJudge = r)),
    ask: () => (asked++, new Promise((r) => (settleAsk = r))),
    notify: () => Promise.resolve(),
    now: () => new Date(2026, 11, 25, 9, 0),
    log: { log: () => {}, warn: () => {} },
    pathExists: () => true,
  });
  return { gate, asked: () => asked, judge: (v: TopicVerdict) => settleJudge(v), answer: (c: SessionChoice) => settleAsk(c) };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

Deno.test("a second message while the question is open gets the answer-first reply; once answered the channel takes messages again", async () => {
  const g = realGate({ contextTokens: 200_000 });
  const t = handlerSetup({ gate: g.gate });
  const first = t.handle(fakeMessage(`<@${BOT}> first`).message);
  await tick();
  const second = fakeMessage(`<@${BOT}> second`);
  await t.handle(second.message);
  assertEquals([second.replies, g.asked(), t.submitted.length], [[ANSWER_FIRST_REPLY], 1, 0]);
  g.answer("continue");
  await first;
  const third = t.handle(fakeMessage(`<@${BOT}> third`).message);
  await tick();
  g.answer("continue");
  await third;
  assertEquals(t.submitted.map((j) => ("prompt" in j ? j.prompt : null)), ["first", "third"]);
});

Deno.test("a second message while the session is being judged gets the checking reply and is not submitted", async () => {
  const g = realGate({ lastJobAt: new Date(2026, 11, 24, 18, 0).toISOString(), recentPrompts: ["fix the login bug"] });
  const t = handlerSetup({ gate: g.gate });
  const first = t.handle(fakeMessage(`<@${BOT}> plan the party`).message);
  await tick();
  const second = fakeMessage(`<@${BOT}> second`);
  await t.handle(second.message);
  assertEquals([second.replies, t.submitted.length], [[JUDGING_REPLY], 0]);
  g.judge("same");
  await first;
  assertEquals(t.submitted.map((j) => ("prompt" in j ? j.prompt : null)), ["plan the party"]);
});

Deno.test("a check refused as busy (another message got past the early check) is answered and not submitted", async () => {
  for (const [busy, reply] of [["judging", JUDGING_REPLY], ["asking", ANSWER_FIRST_REPLY]] as const) {
    const t = handlerSetup({ gate: { pendingKind: () => undefined, check: () => Promise.resolve({ busy }) } });
    const m = fakeMessage(`<@${BOT}> hi`);
    await t.handle(m.message);
    assertEquals([m.replies, m.reactions, t.submitted.length], [[reply], [], 0]);
  }
});

Deno.test("a chosen clear that the runner refuses says the choice was not applied", async () => {
  for (const [submitResult, head] of [
    ["queue-full", "실행 중인 작업과 대기 작업이 이미 있어요."],
    ["shutting-down", "봇이 재시작 중이에요."],
  ] as const) {
    for (const [fresh, label] of [["clear", "그냥 비우기"], ["summarize", "요약하고 비우기"]] as const) {
      const t = handlerSetup({ result: { fresh }, submitResult });
      const m = fakeMessage(`<@${BOT}> hi`);
      const done = t.handle(m.message);
      t.release();
      await done;
      assertEquals(m.replies.length, 1);
      assert(m.replies[0].startsWith(head), m.replies[0]);
      assert(m.replies[0].endsWith(`고른 \`${label}\`는 적용되지 않았어요.`), m.replies[0]);
    }
    // without a choice the reply is as before
    const plain = handlerSetup({ submitResult });
    const m = fakeMessage(`<@${BOT}> hi`);
    const done = plain.handle(m.message);
    plain.release();
    await done;
    assert(!m.replies[0].includes("적용되지 않았어요"));
  }
});

Deno.test("a request cancelled by /stop while its check is open is not submitted and gets no reply", async () => {
  const t = handlerSetup({ gate: { pendingKind: () => undefined, check: () => Promise.resolve({ cancelled: true }) } });
  const m = fakeMessage(`<@${BOT}> hi`);
  await t.handle(m.message);
  assertEquals([m.replies, m.reactions, t.submitted.length], [[], [], 0]);
});

Deno.test("a click that races with /stop: once the cancel is acknowledged no job is submitted", async () => {
  const g = realGate({ contextTokens: 200_000 });
  const t = handlerSetup({ gate: g.gate });
  const first = t.handle(fakeMessage(`<@${BOT}> first`).message);
  await tick();
  g.answer("clear");
  assertEquals(g.gate.cancel("c1"), true);
  await first;
  assertEquals(t.submitted, []);
  // the channel takes the next message
  const next = t.handle(fakeMessage(`<@${BOT}> next`).message);
  await tick();
  g.answer("continue");
  await next;
  assertEquals(t.submitted.map((j) => ("prompt" in j ? j.prompt : null)), ["next"]);
});

async function uploadsOf(projectPath: string): Promise<string[]> {
  const names: string[] = [];
  try {
    for await (const e of Deno.readDir(`${projectPath}/.agent-uploads`)) names.push(e.name);
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) throw err;
  }
  return names;
}

Deno.test("the files a message saved are removed when its job is not submitted or refused, and kept when it runs", async () => {
  const attachment = { name: "notes.txt", size: 5, url: "data:text/plain,hello" };
  const cases: [string, GateResult, SubmitResult, number][] = [
    ["busy", { busy: "asking" }, "started", 0],
    ["cancelled", { cancelled: true }, "started", 0],
    ["queue-full", {}, "queue-full", 0],
    ["shutting-down", { fresh: "clear" }, "shutting-down", 0],
    ["started", {}, "started", 1],
    ["queued", {}, "queued", 1],
  ];
  for (const [name, result, submitResult, kept] of cases) {
    const projectPath = await Deno.makeTempDir({ prefix: "uploads-" });
    const t = handlerSetup({
      projectPath,
      submitResult,
      gate: { pendingKind: () => undefined, check: () => Promise.resolve(result) },
    });
    await t.handle(fakeMessage(`<@${BOT}> read this`, "u1", [attachment]).message);
    assertEquals((await uploadsOf(projectPath)).length, kept, name);
  }
});

Deno.test("a queued message gets cancel buttons that name its job, and its reply is tracked with its files", async () => {
  const projectPath = await Deno.makeTempDir({ prefix: "uploads-" });
  const submitted: RunJob[] = [];
  const tracked: { id: string; savedFiles: string[]; settle: (text?: string) => Promise<void> }[] = [];
  const edits: unknown[] = [];
  const sent: { content: string; components?: { toJSON(): unknown }[] }[] = [];
  const handle = createMessageHandler({
    config: { allowedUserIds: new Set(["u1"]), agentBotIds: new Set() },
    registry: { get: () => ({ channelId: "c1", projectPath }) as ChannelRecord },
    runner: {
      status: () => ({ state: "running", queued: false }),
      submit: (job): SubmitResult => (submitted.push(job), "queued"),
    },
    pendingAnswers: new PendingAnswers(),
    botUserId: () => BOT,
    queuedReplies: { track: (id, reply) => void tracked.push({ id, ...reply }) },
    newJobId: () => "q-7",
  });
  const message = {
    author: { id: "u1" },
    content: `<@${BOT}> wrong one`,
    channelId: "c1",
    channel: { isThread: () => false, parentId: null },
    attachments: new Map([["0", { name: "notes.txt", size: 5, url: "data:text/plain,hello" }]]),
    reply: (p: { content: string; components?: { toJSON(): unknown }[] }) => {
      sent.push(p);
      return Promise.resolve({ edit: (e: unknown) => (edits.push(e), Promise.resolve()) });
    },
    react: () => Promise.resolve(),
  } as unknown as Message;
  await handle(message);

  assertEquals(submitted.map((j) => (j.kind === "summarize-only" ? null : j.id)), ["q-7"]);
  assertEquals(sent.length, 1);
  assertEquals(sent[0].content, "지금 작업이 끝나면 이어서 할게요.");
  const buttons = (sent[0].components![0].toJSON() as { components: { custom_id: string; label: string }[] }).components;
  assertEquals(buttons.map((b) => [b.custom_id, b.label]), [["queue:cancel:q-7", "대기 취소"], ["queue:todo:q-7", "할 일로 옮기기"]]);
  assertEquals(tracked.map((t) => t.id), ["q-7"]);
  assertEquals(tracked[0].savedFiles.length, 1);
  assert(tracked[0].savedFiles[0].startsWith(`${projectPath}/.agent-uploads/`));

  // settling removes the buttons; with a text it also replaces the reply's content
  await tracked[0].settle();
  await tracked[0].settle("대기 작업이 취소됐어요.");
  assertEquals(edits, [{ components: [] }, { content: "대기 작업이 취소됐어요.", components: [] }]);
});

Deno.test("a message that starts right away tracks no reply", async () => {
  const submitted: RunJob[] = [];
  let trackedCount = 0;
  const handle = createMessageHandler({
    config: { allowedUserIds: new Set(["u1"]), agentBotIds: new Set() },
    registry: { get: () => ({ channelId: "c1", projectPath: "/srv/projects/app-a" }) as ChannelRecord },
    runner: { status: () => ({ state: "idle", queued: false }), submit: (job): SubmitResult => (submitted.push(job), "started") },
    pendingAnswers: new PendingAnswers(),
    botUserId: () => BOT,
    queuedReplies: { track: () => void trackedCount++ },
    newJobId: () => "q-1",
  });
  const m = fakeMessage(`<@${BOT}> go`);
  await handle(m.message);
  assertEquals([trackedCount, m.reactions], [0, ["👀"]]);
  assertEquals(submitted, [{ channelId: "c1", prompt: "go", origin: "user", id: "q-1" }]);
});
