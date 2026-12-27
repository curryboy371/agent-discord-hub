import { assertEquals } from "jsr:@std/assert@1";
import type { ChatInputCommandInteraction } from "discord.js";
import { createClaudeBackend } from "../backends/claude/backend.ts";
import { BackendRegistry } from "../backends/registry.ts";
import type { AgentBackend } from "../backends/types.ts";
import { type AdminDeps, buildAdminCommands, handleAdminCommand, resolveRegisterPath } from "../hub/admin-commands.ts";
import type { ChannelRunner, RunJob } from "../hub/runner.ts";
import { ChannelRegistry } from "../registry/store.ts";

const other: AgentBackend = {
  id: "other",
  label: "Other",
  effortLevels: ["low", "xhigh"],
  modelHint: "x-*",
  isValidModel: (value) => value.startsWith("x-"),
  preflight: () => Promise.resolve([]),
  isResumeFailure: () => false,
  run: () => Promise.resolve({}),
};

/** The choice values of a command's first option. */
function choices(commands: ReturnType<typeof buildAdminCommands>, name: string): string[] {
  const option = commands.find((c) => c.name === name)?.options?.[0] as unknown as { choices?: { value: string }[] } | undefined;
  return (option?.choices ?? []).map((c) => c.value);
}

Deno.test("resolveRegisterPath accepts absolute or base-relative paths", () => {
  assertEquals(resolveRegisterPath("/srv/projects/app-a/", "/srv/projects"), "/srv/projects/app-a");
  assertEquals(resolveRegisterPath("app-a", "/srv/projects"), "/srv/projects/app-a");
  assertEquals(resolveRegisterPath(".", "/srv/projects"), "/srv/projects");
});

Deno.test("admin command set is exactly the planned one", () => {
  assertEquals(buildAdminCommands([createClaudeBackend()]).map((c) => c.name).sort(), [
    "auto-approve", "backend", "clear", "effort", "model", "register", "session", "status", "stop", "unregister",
  ]);
});

Deno.test("backend and effort choices come from the enabled backends", () => {
  const one = buildAdminCommands([createClaudeBackend()]);
  assertEquals(choices(one, "backend"), ["claude", "default"]);
  assertEquals(choices(one, "effort"), ["low", "medium", "high", "max", "default"]);
  const two = buildAdminCommands([createClaudeBackend(), other]);
  assertEquals(choices(two, "backend"), ["claude", "other", "default"]);
  assertEquals(choices(two, "effort"), ["low", "medium", "high", "max", "xhigh", "default"]);
});

Deno.test("/clear offers the two modes", () => {
  const clear = buildAdminCommands([createClaudeBackend()]).find((c) => c.name === "clear");
  const mode = clear?.options?.[0] as unknown as { name: string; required?: boolean; choices: { name: string; value: string }[] };
  assertEquals([mode.name, mode.required ?? false], ["mode", false]);
  assertEquals(mode.choices.map((c) => [c.name, c.value]), [["그냥 비우기", "clear"], ["요약하고 비우기", "summarize"]]);
});

type Reply = string | { content: string; ephemeral?: boolean };

/** Runs one slash command against a real registry with channel c1 on `other`, a fake runner. */
async function command(
  name: string,
  options: Record<string, string>,
  state: { running?: boolean; session?: string | null; sessionBackend?: string; stopped?: boolean; cancelled?: boolean; waiting?: boolean } = {},
) {
  const root = Deno.makeTempDirSync({ prefix: "admin-test-" });
  Deno.mkdirSync(`${root}/app-a`);
  const registry = new ChannelRegistry(":memory:", root);
  registry.register({ channelId: "c1", guildId: "g", projectPath: `${root}/app-a`, role: "project" });
  registry.setBackend("c1", "other", false);
  if (state.session !== null) registry.setSessionId("c1", state.session ?? "s-1", state.sessionBackend ?? "other");
  registry.recordJobStart("c1", new Date("2026-12-24T09:00:00.000Z"), "fix the bug");
  registry.setContextTokens("c1", 230_000);
  registry.setSizeSnooze("c1", new Date("2026-12-25T09:00:00.000Z"));
  registry.setCarrySummary("c1", "old summary");
  const submitted: RunJob[] = [];
  const runner = {
    status: () => ({ state: state.running ? "running" : "idle", queued: false }),
    submit: (job: RunJob) => (submitted.push(job), "started"),
    stop: () => (stops.push("c1"), state.stopped ?? false),
  } as unknown as ChannelRunner;
  const stops: string[] = [];
  const cancels: string[] = [];
  const waitingCancels: string[] = [];
  const deps: AdminDeps = {
    registry,
    runner,
    backends: new BackendRegistry([createClaudeBackend(), other], "claude"),
    allowedUserIds: new Set(["u1"]),
    baseProjectDir: root,
    sessionGate: { cancel: (id) => (cancels.push(id), state.cancelled ?? false) },
    queuedReplies: { cancelWaiting: (id) => (waitingCancels.push(id), Promise.resolve(state.waiting ?? false)) },
  };
  const replies: Reply[] = [];
  const i = {
    user: { id: "u1" },
    channelId: "c1",
    guildId: "g",
    commandName: name,
    replied: false,
    deferred: false,
    options: { getString: (key: string) => options[key] ?? null },
    reply: (p: Reply) => (replies.push(p), Promise.resolve()),
  } as unknown as ChatInputCommandInteraction;
  await handleAdminCommand(i, deps);
  const record = registry.get("c1")!;
  registry.close();
  return { replies, submitted, record, cancels, stops, waitingCancels };
}

Deno.test("/stop stops the running job and cancels a request whose session check is open; the reply says which", async () => {
  for (const [stopped, cancelled, reply] of [
    [true, false, "작업을 중단하는 중이에요."],
    [false, true, "질문을 닫고 요청을 취소했어요."],
    [true, true, "작업을 중단하는 중이에요. 질문을 닫고 요청을 취소했어요."],
    [false, false, "실행 중인 작업이 없어요."],
  ] as const) {
    const t = await command("stop", {}, { stopped, cancelled });
    assertEquals([t.replies, t.cancels], [[reply], ["c1"]], `stopped=${stopped} cancelled=${cancelled}`);
  }
});

const RUNNING_REFUSAL = { content: "작업이 실행 중이라 세션을 초기화할 수 없어요. `/stop`으로 멈춘 뒤 다시 해 주세요.", ephemeral: true };

Deno.test("/clear without a mode (or 그냥 비우기) clears the session as today, and its recorded values and summary", async () => {
  for (const options of [{}, { mode: "clear" }] as Record<string, string>[]) {
    const t = await command("clear", options);
    assertEquals(t.replies, ["세션을 초기화했어요. 다음 태그부터 새 대화로 시작해요."]);
    const r = t.record;
    assertEquals(
      [r.sessionId, r.sessionBackend, r.contextTokens, r.recentPrompts, r.sizeSnoozeUntil, r.carrySummary],
      [null, null, null, [], null, null],
    );
    assertEquals(t.submitted, []);
  }
});

Deno.test("/clear mode:요약하고 비우기 submits a summary-only job and changes nothing itself", async () => {
  const t = await command("clear", { mode: "summarize" });
  assertEquals(t.submitted, [{ kind: "summarize-only", channelId: "c1", origin: "user" }]);
  assertEquals(t.replies, ["이전 대화를 요약한 뒤 세션을 비울게요."]);
  assertEquals([t.record.sessionId, t.record.carrySummary], ["s-1", "old summary"]);
});

Deno.test("/clear in either mode is refused while a job runs, with today's wording", async () => {
  for (const options of [{}, { mode: "summarize" }] as Record<string, string>[]) {
    const t = await command("clear", options, { running: true });
    assertEquals(t.replies, [RUNNING_REFUSAL]);
    assertEquals([t.submitted.length, t.record.sessionId], [0, "s-1"]);
  }
});

Deno.test("/clear mode:요약하고 비우기 is refused when the channel has no session its backend would resume", async () => {
  for (const state of [{ session: null }, { sessionBackend: "claude" }]) {
    const t = await command("clear", { mode: "summarize" }, state);
    assertEquals(t.replies, [{ content: "요약할 세션이 없어요. 다음 태그부터 이미 새 대화로 시작해요.", ephemeral: true }]);
    assertEquals(t.submitted, []);
  }
});

Deno.test("/status shows the session size, or that it is unknown", async () => {
  const known = await command("status", {});
  const lines = (known.replies[0] as string).split("\n");
  assertEquals(lines[lines.indexOf("세션: 이어 쓰는 중") + 1], "세션 크기: 약 23만 토큰");

  const root = Deno.makeTempDirSync({ prefix: "admin-status-" });
  Deno.mkdirSync(`${root}/app-a`);
  const registry = new ChannelRegistry(":memory:", root);
  registry.register({ channelId: "c1", guildId: "g", projectPath: `${root}/app-a`, role: "project" });
  const replies: Reply[] = [];
  const i = {
    user: { id: "u1" },
    channelId: "c1",
    commandName: "status",
    reply: (p: Reply) => (replies.push(p), Promise.resolve()),
  } as unknown as ChatInputCommandInteraction;
  await handleAdminCommand(i, {
    registry,
    runner: { status: () => ({ state: "idle", queued: false }) } as unknown as ChannelRunner,
    backends: new BackendRegistry([createClaudeBackend()], "claude"),
    allowedUserIds: new Set(["u1"]),
    baseProjectDir: root,
  });
  registry.close();
  assertEquals((replies[0] as string).split("\n").includes("세션 크기: 알 수 없음"), true);
});

Deno.test("/stop offers the whole channel (default) or only the waiting job", () => {
  const stop = buildAdminCommands([createClaudeBackend()]).find((c) => c.name === "stop");
  const target = stop?.options?.[0] as unknown as { name: string; required?: boolean; choices: { name: string; value: string }[] };
  assertEquals([target.name, target.required ?? false], ["target", false]);
  assertEquals(target.choices.map((c) => [c.name, c.value]), [["전체", "all"], ["대기만", "queued"]]);
});

Deno.test("/stop target:대기만 cancels only the waiting job: the running job and an open session check stay", async () => {
  const t = await command("stop", { target: "queued" }, { running: true, waiting: true, stopped: true, cancelled: true });
  assertEquals(t.replies, ["대기 작업을 취소했어요."]);
  assertEquals([t.waitingCancels, t.stops, t.cancels], [["c1"], [], []]);
});

Deno.test("/stop target:대기만 with nothing waiting says so", async () => {
  const t = await command("stop", { target: "queued" }, { running: true });
  assertEquals(t.replies, [{ content: "대기 중인 작업이 없어요.", ephemeral: true }]);
  assertEquals(t.stops, []);
});

Deno.test("/stop without a target, or with 전체, stops everything as before", async () => {
  const cases: Record<string, string>[] = [{}, { target: "all" }];
  for (const options of cases) {
    const t = await command("stop", options, { stopped: true });
    assertEquals([t.replies, t.stops, t.waitingCancels], [["작업을 중단하는 중이에요."], ["c1"], []]);
  }
});
