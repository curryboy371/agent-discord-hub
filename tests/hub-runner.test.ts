// tests/hub-runner.test.ts
import { assert, assertEquals, assertStrictEquals } from "jsr:@std/assert@1";
import { BillingGuardError } from "../backends/errors.ts";
import type { AgentBackend, RunRequest } from "../backends/types.ts";
import type { ManagerContext } from "../manager/actions.ts";
import type { ChannelRecord } from "../registry/store.ts";
import { PendingAnswers } from "../hub/pending-answers.ts";
import { ChannelRunner, CLEAR_FAILED_NOTICE, type RunnerDeps, SUMMARY_ACTIVITY, SUMMARY_CLEARED_NOTICE } from "../hub/runner.ts";
import { appendRecentPrompt, SUMMARY_PROMPT } from "../hub/session-hygiene.ts";

function record(overrides: Partial<ChannelRecord> = {}): ChannelRecord {
  return {
    channelId: "c1",
    guildId: "g",
    projectPath: "/srv/projects/app-a",
    realPath: "/srv/projects/app-a",
    role: "project",
    backend: null,
    model: null,
    effort: null,
    autoApprove: false,
    sessionId: null,
    sessionBackend: null,
    createdAt: "",
    lastJobAt: null,
    contextTokens: null,
    recentPrompts: [],
    sizeSnoozeUntil: null,
    carrySummary: null,
    ...overrides,
  };
}

/** A backend whose models start with "m-" and whose resume failure says "no such session". */
function fakeBackend(run: (request: RunRequest) => Promise<{ sessionId?: string }>): AgentBackend {
  return {
    id: "fake",
    label: "Fake",
    effortLevels: ["low", "medium", "high"],
    modelHint: "m-*",
    defaultModel: "m-default",
    defaultEffort: "medium",
    isValidModel: (value) => value.startsWith("m-"),
    preflight: () => Promise.resolve([]),
    isResumeFailure: (err) => /no such session/.test(err instanceof Error ? err.message : String(err)),
    run,
  };
}

function setup(
  rec: ChannelRecord,
  run: (request: RunRequest) => Promise<{ sessionId?: string }>,
  extra: Partial<RunnerDeps> = {},
  clearFails = false,
) {
  const records = new Map([[rec.channelId, rec]]);
  const notes: string[] = [];
  const calls: RunRequest[] = [];
  let permissionPrompterRequests = 0;
  const permissionLabels: string[] = [];
  /** channelId -> status message ID (null until posted) of jobs recorded as running */
  const journal = new Map<string, string | null>();
  const backend = fakeBackend((request) => {
    calls.push(request);
    return run(request);
  });
  const patch = (id: string, values: Partial<ChannelRecord>) => {
    const r = records.get(id);
    if (r) records.set(id, { ...r, ...values });
  };
  const runner = new ChannelRunner({
    registry: {
      jobStarted: (id) => void journal.set(id, null),
      setJobStatusMessage: (id, messageId) => void journal.set(id, messageId),
      jobEnded: (id) => void journal.delete(id),
      get: (id) => records.get(id) ?? null,
      setSessionId: (id: string, sessionId: string | null, backendId?: string) => {
        patch(id, { sessionId, sessionBackend: sessionId === null ? null : backendId ?? null });
      },
      recordJobStart: (id, startedAt, humanPrompt) => {
        const r = records.get(id);
        if (!r) return;
        const recentPrompts = humanPrompt === null ? r.recentPrompts : appendRecentPrompt(r.recentPrompts, humanPrompt);
        patch(id, { lastJobAt: startedAt.toISOString(), recentPrompts });
      },
      setContextTokens: (id, contextTokens) => patch(id, { contextTokens }),
      clearSession: (id, carrySummary) => {
        if (clearFails) throw new Error("disk full");
        patch(id, { sessionId: null, sessionBackend: null, contextTokens: null, recentPrompts: [], sizeSnoozeUntil: null, carrySummary });
      },
      setCarrySummary: (id, carrySummary) => patch(id, { carrySummary }),
    },
    backends: { resolve: () => backend },
    openChannel: () =>
      Promise.resolve({
        sendMessages: () => Promise.resolve(),
        notify: (text: string) => {
          notes.push(text);
          return Promise.resolve();
        },
        questionPrompter: () => () => Promise.resolve({}),
        permissionPrompter: (_origin: string, _signal: AbortSignal, label: string) => {
          permissionPrompterRequests++;
          permissionLabels.push(label);
          return () => Promise.resolve(false);
        },
      }),
    pathExists: () => true,
    timeoutMs: null,
    ...extra,
  });
  return { runner, records, notes, calls, journal, permissionLabels, permissionRequests: () => permissionPrompterRequests };
}

Deno.test("runs with channel settings and saves the new session with its backend", async () => {
  const t = setup(record({ model: "m-fast" }), () => Promise.resolve({ sessionId: "s-1" }));
  assertEquals(t.runner.submit({ channelId: "c1", prompt: "hi", origin: "user" }), "started");
  await t.runner.idle("c1");
  const call = t.calls[0];
  assertEquals([call.channelId, call.workDir, call.prompt, call.model, call.effort, call.timeoutMs], [
    "c1", "/srv/projects/app-a", "hi", "m-fast", "medium", null,
  ]);
  assertEquals(call.sessionId, undefined);
  assertEquals([t.records.get("c1")?.sessionId, t.records.get("c1")?.sessionBackend], ["s-1", "fake"]);
});

Deno.test("falls back to default model when the channel has none", async () => {
  const t = setup(record(), () => Promise.resolve({}));
  t.runner.submit({ channelId: "c1", prompt: "hi", origin: "user" });
  await t.runner.idle("c1");
  assertEquals([t.calls[0].model, t.calls[0].effort], ["m-default", "medium"]);
  assertEquals(t.notes, []);
});

Deno.test("queues one job per channel and rejects the next", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const t = setup(record(), async () => {
    await gate;
    return {};
  });
  assertEquals(t.runner.submit({ channelId: "c1", prompt: "a", origin: "user" }), "started");
  assertEquals(t.runner.submit({ channelId: "c1", prompt: "b", origin: "agent" }), "queued");
  assertEquals(t.runner.submit({ channelId: "c1", prompt: "c", origin: "user" }), "queue-full");
  assertEquals(t.runner.status("c1"), { state: "running", queued: true });
  release();
  await t.runner.idle("c1");
  assertEquals(t.calls.map((c) => c.prompt), ["a", "b"]);
  assertEquals(t.runner.status("c1"), { state: "idle", queued: false });
});

Deno.test("retries once without the session when resuming fails", async () => {
  const t = setup(record({ sessionId: "old", sessionBackend: "fake" }), (args) =>
    args.sessionId === "old" ? Promise.reject(new Error("no such session: old")) : Promise.resolve({ sessionId: "new" }));
  t.runner.submit({ channelId: "c1", prompt: "hi", origin: "user" });
  await t.runner.idle("c1");
  assertEquals(t.calls.map((c) => c.sessionId), ["old", undefined]);
  assertEquals(t.records.get("c1")?.sessionId, "new");
  assert(t.notes.some((n) => n.includes("새 세션")));
});

Deno.test("reports the error without retry when there was no session", async () => {
  const t = setup(record(), () => Promise.reject(new Error("boom")));
  t.runner.submit({ channelId: "c1", prompt: "hi", origin: "user" });
  await t.runner.idle("c1");
  assertEquals(t.calls.length, 1);
  assert(t.notes.some((n) => n.includes("boom")));
});

Deno.test("auto-approve allows every tool without asking", async () => {
  const t = setup(record({ autoApprove: true }), () => Promise.resolve({}));
  t.runner.submit({ channelId: "c1", prompt: "hi", origin: "agent" });
  await t.runner.idle("c1");
  assertEquals(await t.calls[0].onPermissionRequest("Bash", { command: "ls" }), true);
  assertEquals(t.permissionRequests(), 0);
});

Deno.test("without auto-approve the channel permission handler is used", async () => {
  const t = setup(record(), () => Promise.resolve({}));
  t.runner.submit({ channelId: "c1", prompt: "hi", origin: "agent" });
  await t.runner.idle("c1");
  assertEquals(await t.calls[0].onPermissionRequest("Bash", {}), false);
  assertEquals(t.permissionRequests(), 1);
  assertEquals(t.permissionLabels, ["Fake"]);
});

Deno.test("manager channels get the manager tools, project channels do not", async () => {
  const ctx = { managerChannelId: "c1" } as unknown as ManagerContext;
  const managerTools = (r: ChannelRecord) => (r.role === "manager" ? ctx : undefined);
  const manager = setup(record({ role: "manager" }), () => Promise.resolve({}), { managerTools });
  manager.runner.submit({ channelId: "c1", prompt: "hi", origin: "user" });
  await manager.runner.idle("c1");
  assertStrictEquals(manager.calls[0].managerTools, ctx);

  const project = setup(record(), () => Promise.resolve({}), { managerTools });
  project.runner.submit({ channelId: "c1", prompt: "hi", origin: "user" });
  await project.runner.idle("c1");
  assertEquals(project.calls[0].managerTools, undefined);
});

Deno.test("missing project folder is reported and nothing runs", async () => {
  const t = setup(record(), () => Promise.resolve({}), { pathExists: () => false });
  t.runner.submit({ channelId: "c1", prompt: "hi", origin: "user" });
  await t.runner.idle("c1");
  assertEquals(t.calls.length, 0);
  assert(t.notes.some((n) => n.includes("폴더")));
});

Deno.test("stop aborts the running job and drops the queued one", async () => {
  let markStarted!: () => void;
  const started = new Promise<void>((r) => (markStarted = r));
  const t = setup(record(), (args) =>
    new Promise((_, reject) => {
      markStarted();
      args.controller.signal.addEventListener("abort", () => reject(new Error("aborted")));
    }));
  t.runner.submit({ channelId: "c1", prompt: "a", origin: "user" });
  t.runner.submit({ channelId: "c1", prompt: "b", origin: "user" });
  await started;
  assertEquals(t.runner.stop("c1"), true);
  await t.runner.idle("c1");
  assertEquals(t.calls.map((c) => c.prompt), ["a"]);
  assertEquals(t.runner.stop("c1"), false);
  assert(t.notes.some((n) => n.includes("중단")));
});

Deno.test("stop is announced when the backend returns after abort", async () => {
  let markStarted!: () => void;
  const started = new Promise<void>((r) => (markStarted = r));
  const t = setup(record(), (args) =>
    new Promise((resolve) => {
      markStarted();
      args.controller.signal.addEventListener("abort", () => resolve({ sessionId: "s-x" }));
    }));
  t.runner.submit({ channelId: "c1", prompt: "a", origin: "user" });
  await started;
  t.runner.stop("c1");
  await t.runner.idle("c1");
  assert(t.notes.some((n) => n.includes("중단")));
  assertEquals(t.records.get("c1")?.sessionId, null);
});

Deno.test("a non-resume error keeps the stored session and does not retry", async () => {
  const t = setup(record({ sessionId: "keep", sessionBackend: "fake" }), () => Promise.reject(new Error("rate limited")));
  t.runner.submit({ channelId: "c1", prompt: "hi", origin: "user" });
  await t.runner.idle("c1");
  assertEquals(t.calls.length, 1);
  assertEquals(t.records.get("c1")?.sessionId, "keep");
  assert(t.notes.some((n) => n.includes("rate limited")));
});

Deno.test("a timeout is reported as a timeout, not as a user stop", async () => {
  const t = setup(record(), (args) => {
    args.controller.abort();
    return Promise.reject(new Error("Query timed out after 600s"));
  });
  t.runner.submit({ channelId: "c1", prompt: "hi", origin: "user" });
  await t.runner.idle("c1");
  assert(t.notes.some((n) => n.includes("시간 초과")));
  assert(!t.notes.some((n) => n.includes("작업을 중단했어요")));
});

Deno.test("long error notices stay under the Discord message limit", async () => {
  const t = setup(record(), () => Promise.reject(new Error("x".repeat(5000))));
  t.runner.submit({ channelId: "c1", prompt: "hi", origin: "user" });
  await t.runner.idle("c1");
  assert(t.notes[0].length < 2000 && t.notes[0].endsWith("…"));
});

Deno.test("a pending answer waiter does not outlive a stopped job", async () => {
  const pending = new PendingAnswers();
  let markWaiting!: () => void;
  const waiting = new Promise<void>((r) => (markWaiting = r));
  const t = setup(record(), (args) =>
    new Promise((_, reject) => {
      pending.wait("c1");
      markWaiting();
      args.controller.signal.addEventListener("abort", () => reject(new Error("aborted")));
    }), { onJobEnd: (id) => pending.clear(id) });
  t.runner.submit({ channelId: "c1", prompt: "a", origin: "user" });
  await waiting;
  assertEquals(pending.has("c1"), true);
  t.runner.stop("c1");
  await t.runner.idle("c1");
  assertEquals(pending.has("c1"), false);
});

Deno.test("a new session is saved when it starts, so a stopped job can be continued", async () => {
  let markStarted!: () => void;
  const started = new Promise<void>((r) => (markStarted = r));
  const t = setup(record(), (args) =>
    new Promise((resolve) => {
      args.onSessionId("s-early");
      markStarted();
      // the real client returns no session ID when it is aborted
      args.controller.signal.addEventListener("abort", () => resolve({}));
    }));
  t.runner.submit({ channelId: "c1", prompt: "a", origin: "user" });
  await started;
  assertEquals(t.records.get("c1")?.sessionId, "s-early");
  t.runner.stop("c1");
  await t.runner.idle("c1");
  assertEquals(t.records.get("c1")?.sessionId, "s-early");
});

Deno.test("a new session survives a failed run", async () => {
  const t = setup(record(), (args) => {
    args.onSessionId("s-early");
    return Promise.reject(new Error("Query timed out after 600s"));
  });
  t.runner.submit({ channelId: "c1", prompt: "hi", origin: "user" });
  await t.runner.idle("c1");
  assertEquals(t.records.get("c1")?.sessionId, "s-early");
});

Deno.test("the channel is told when the final answer could not be posted", async () => {
  const notes: string[] = [];
  const runner = new ChannelRunner({
    registry: {
      get: () => record(),
      setSessionId: () => {},
      jobStarted: () => {},
      setJobStatusMessage: () => {},
      jobEnded: () => {},
      recordJobStart: () => {},
      setContextTokens: () => {},
      clearSession: () => {},
      setCarrySummary: () => {},
    },
    backends: { resolve: () => fakeBackend(() => Promise.resolve({})) },
    openChannel: () =>
      Promise.resolve({
        sendMessages: () => Promise.resolve(),
        notify: (text: string) => (notes.push(text), Promise.resolve()),
        startProgress: () => ({ update: () => {}, finish: () => Promise.resolve(false), clear: () => Promise.resolve() }),
        questionPrompter: () => () => Promise.resolve({}),
        permissionPrompter: () => () => Promise.resolve(false),
      }),
    pathExists: () => true,
  });
  runner.submit({ channelId: "c1", prompt: "hi", origin: "user" });
  await runner.idle("c1");
  assert(notes.some((n) => n.includes("답변을 디스코드에 올리지 못했어요")));
});

Deno.test("a job is on record with its status message while it runs, and off it once it ends or fails", async () => {
  const seen: (string | null | undefined)[] = [];
  const startProgress = (onStatusMessage: (id: string) => void) => {
    onStatusMessage("status-1");
    return { update: () => {}, finish: () => Promise.resolve(true), clear: () => Promise.resolve() };
  };
  const openChannel = () =>
    Promise.resolve({
      sendMessages: () => Promise.resolve(),
      notify: () => Promise.resolve(),
      startProgress,
      questionPrompter: () => () => Promise.resolve({}),
      permissionPrompter: () => () => Promise.resolve(false),
    });
  let fail = false;
  const t = setup(record(), () => {
    seen.push(t.journal.get("c1"));
    return fail ? Promise.reject(new Error("boom")) : Promise.resolve({});
  }, { openChannel });
  t.runner.submit({ channelId: "c1", prompt: "hi", origin: "user" });
  await t.runner.idle("c1");
  assertEquals([seen, t.journal.size], [["status-1"], 0]);
  fail = true;
  t.runner.submit({ channelId: "c1", prompt: "hi", origin: "user" });
  await t.runner.idle("c1");
  assertEquals([seen, t.journal.size], [["status-1", "status-1"], 0]);
});

Deno.test("a channel whose backend is not enabled is told so and nothing runs", async () => {
  const t = setup(record({ backend: "codex" }), () => Promise.resolve({}), { backends: { resolve: () => undefined } });
  t.runner.submit({ channelId: "c1", prompt: "hi", origin: "user" });
  await t.runner.idle("c1");
  assertEquals(t.calls.length, 0);
  assertEquals(t.notes, ["이 채널의 백엔드(codex)가 꺼져 있어요. /backend로 바꿔 주세요."]);
  assertEquals(t.journal.size, 0);
});

Deno.test("a session created by another backend is not resumed", async () => {
  const t = setup(record({ sessionId: "old", sessionBackend: "claude" }), () => Promise.resolve({ sessionId: "new" }));
  t.runner.submit({ channelId: "c1", prompt: "hi", origin: "user" });
  await t.runner.idle("c1");
  assertEquals(t.calls.map((c) => c.sessionId), [undefined]);
  assertEquals(t.notes, []);
  assertEquals([t.records.get("c1")?.sessionId, t.records.get("c1")?.sessionBackend], ["new", "fake"]);
});

Deno.test("a failed first run with another backend's session is not retried as a resume failure", async () => {
  const t = setup(record({ sessionId: "old", sessionBackend: "claude" }), () => Promise.reject(new Error("no such session: x")));
  t.runner.submit({ channelId: "c1", prompt: "hi", origin: "user" });
  await t.runner.idle("c1");
  assertEquals(t.calls.length, 1);
});

Deno.test("stored model and effort the backend rejects fall back to its defaults with one notice", async () => {
  const t = setup(record({ model: "opus", effort: "max" }), () => Promise.resolve({}));
  t.runner.submit({ channelId: "c1", prompt: "hi", origin: "user" });
  await t.runner.idle("c1");
  assertEquals([t.calls[0].model, t.calls[0].effort], ["m-default", "medium"]);
  assertEquals(t.notes, ["Fake에서 쓸 수 없는 설정이라 기본값으로 실행해요: 모델 `opus`, effort `max`"]);
});

const NOW = new Date("2026-12-25T09:00:00.000Z");
const OLD_SESSION = { sessionId: "s-old", sessionBackend: "fake", contextTokens: 200_000, recentPrompts: ["earlier"] };

/** A backend that answers the summary turn with `summary` (or `fail`s it) and runs the job normally. */
function summaryRun(summary: string, fail?: Error) {
  return (args: RunRequest): Promise<{ sessionId?: string }> => {
    if (args.prompt === SUMMARY_PROMPT) {
      if (fail) return Promise.reject(fail);
      args.onMessages([{ type: "text", content: summary }]);
      return Promise.resolve({ sessionId: args.sessionId });
    }
    args.onSessionId(args.sessionId ?? "s-new");
    return Promise.resolve({ sessionId: args.sessionId ?? "s-new" });
  };
}

Deno.test("the last reported context size is stored when the job ends, also when it fails", async () => {
  const t = setup(record(), (args) => {
    for (const contextTokens of [10, 20, 30]) args.onUsage?.({ contextTokens });
    return Promise.resolve({});
  });
  t.runner.submit({ channelId: "c1", prompt: "hi", origin: "user" });
  await t.runner.idle("c1");
  assertEquals(t.records.get("c1")?.contextTokens, 30);

  const failing = setup(record(), (args) => {
    args.onUsage?.({ contextTokens: 77 });
    return Promise.reject(new Error("boom"));
  });
  failing.runner.submit({ channelId: "c1", prompt: "hi", origin: "user" });
  await failing.runner.idle("c1");
  assertEquals(failing.records.get("c1")?.contextTokens, 77);

  // a backend that never reports leaves the value as it was
  const silent = setup(record({ contextTokens: 5 }), () => Promise.resolve({}));
  silent.runner.submit({ channelId: "c1", prompt: "hi", origin: "user" });
  await silent.runner.idle("c1");
  assertEquals(silent.records.get("c1")?.contextTokens, 5);
});

Deno.test("people's and bots' jobs record their start time and join the recent prompts (3 kept, cut to 300); schedules record nothing", async () => {
  const t = setup(record(), () => Promise.resolve({}), { now: () => NOW });
  const jobs: [string, "user" | "agent" | "manager" | "schedule"][] = [
    ["one", "user"],
    ["from a bot", "agent"],
    ["from the manager", "manager"],
    ["scheduled", "schedule"],
    ["two", "user"],
    ["three", "user"],
    ["x".repeat(400), "user"],
  ];
  for (const [prompt, origin] of jobs) {
    t.runner.submit({ channelId: "c1", prompt, origin });
    await t.runner.idle("c1");
  }
  assertEquals(t.records.get("c1")?.lastJobAt, NOW.toISOString());
  assertEquals(t.records.get("c1")?.recentPrompts, ["two", "three", "x".repeat(300)]);

  // a bot's work is work in the session: the subject judge and the idle time see it
  for (const origin of ["manager", "agent"] as const) {
    const bot = setup(record({ lastJobAt: "2026-12-24T08:00:00.000Z" }), () => Promise.resolve({}), { now: () => NOW });
    bot.runner.submit({ channelId: "c1", prompt: "bot work", origin });
    await bot.runner.idle("c1");
    assertEquals([bot.records.get("c1")?.lastJobAt, bot.records.get("c1")?.recentPrompts], [NOW.toISOString(), ["bot work"]], origin);
  }
  // a daily schedule must not hide the date change from a person's first message of the day
  const other = setup(record({ lastJobAt: "2026-12-24T08:00:00.000Z" }), () => Promise.resolve({}), { now: () => NOW });
  other.runner.submit({ channelId: "c1", prompt: "scheduled", origin: "schedule" });
  await other.runner.idle("c1");
  assertEquals([other.records.get("c1")?.lastJobAt, other.records.get("c1")?.recentPrompts], ["2026-12-24T08:00:00.000Z", []]);
});

Deno.test("a manager channel's prompt starts with who sent it; other channels get the prompt as it is", async () => {
  const lines: Record<string, string> = {
    user: "[sender: person]",
    agent: "[sender: agent bot]",
    schedule: "[sender: scheduled task]",
  };
  for (const origin of ["user", "agent", "schedule"] as const) {
    const m = setup(record({ role: "manager" }), () => Promise.resolve({}), { now: () => NOW });
    m.runner.submit({ channelId: "c1", prompt: "do X", origin });
    await m.runner.idle("c1");
    assertEquals(m.calls[0].prompt, `${lines[origin]}\ndo X`, origin);
    // the recorded prompt is the sender's own text, without the sender line
    if (origin !== "schedule") assertEquals(m.records.get("c1")?.recentPrompts.at(-1), "do X", origin);
  }
  const p = setup(record(), () => Promise.resolve({}), { now: () => NOW });
  p.runner.submit({ channelId: "c1", prompt: "do X", origin: "agent" });
  await p.runner.idle("c1");
  assertEquals(p.calls[0].prompt, "do X");
});

Deno.test("only the person's own text is recorded, without the attachment block; attachments alone record no prompt", async () => {
  const t = setup(record(), () => Promise.resolve({}), { now: () => NOW });
  t.runner.submit({ channelId: "c1", prompt: "look at this\n\n[첨부 파일]\n- /srv/projects/app-a/.agent-uploads/1-0-a.png", origin: "user" });
  await t.runner.idle("c1");
  assertEquals(t.calls[0].prompt, "look at this\n\n[첨부 파일]\n- /srv/projects/app-a/.agent-uploads/1-0-a.png");
  assertEquals(t.records.get("c1")?.recentPrompts, ["look at this"]);
  t.runner.submit({ channelId: "c1", prompt: "\n\n[첨부 파일]\n- /a/1.png\n- /a/2.png", origin: "user" });
  await t.runner.idle("c1");
  assertEquals([t.records.get("c1")?.recentPrompts, t.records.get("c1")?.lastJobAt], [["look at this"], NOW.toISOString()]);
});

/** Channel IO whose notify fails for texts that start with `failing` and records every text it is given. */
function ioFailingOn(notes: string[], failing: string, extra: { finished?: string[] } = {}) {
  return () =>
    Promise.resolve({
      sendMessages: () => Promise.resolve(),
      notify: (text: string) => {
        notes.push(text);
        return text.startsWith(failing) ? Promise.reject(new Error("Discord said no")) : Promise.resolve();
      },
      ...(extra.finished && {
        startProgress: () => ({
          update: () => {},
          finish: (text: string) => (extra.finished!.push(text), Promise.resolve(true)),
          clear: () => Promise.resolve(),
        }),
      }),
      questionPrompter: () => () => Promise.resolve({}),
      permissionPrompter: () => () => Promise.resolve(false),
    });
}

Deno.test("a failed-summary notice that Discord rejects is logged and the job still runs in the old session", async () => {
  const notes: string[] = [];
  const t = setup(record(OLD_SESSION), summaryRun("", new Error("boom")), { openChannel: ioFailingOn(notes, "요약하지 못해") });
  t.runner.submit({ channelId: "c1", prompt: "next step", origin: "user", fresh: "summarize" });
  await t.runner.idle("c1");
  assertEquals(t.calls.map((c) => [c.sessionId, c.prompt]), [["s-old", SUMMARY_PROMPT], ["s-old", "next step"]]);
  assertEquals(notes, ["요약하지 못해 기존 대화로 이어서 진행해요: boom"]);
});

Deno.test("a job stopped before the summary turn starts does not run the summary turn", async () => {
  // the stop arrives while the job awaits the notice about stored settings the backend rejects
  const t: ReturnType<typeof setup> = setup(record({ ...OLD_SESSION, model: "opus" }), summaryRun("the summary"), {
    openChannel: () =>
      Promise.resolve({
        sendMessages: () => Promise.resolve(),
        notify: (text: string) => {
          t.notes.push(text);
          if (text.includes("기본값으로 실행해요")) t.runner.stop("c1");
          return Promise.resolve();
        },
        questionPrompter: () => () => Promise.resolve({}),
        permissionPrompter: () => () => Promise.resolve(false),
      }),
  });
  t.runner.submit({ channelId: "c1", prompt: "next step", origin: "user", fresh: "summarize" });
  await t.runner.idle("c1");
  assertEquals(t.calls.length, 0);
  assertEquals(t.notes.at(-1), "작업을 중단했어요.");
  assertEquals([t.records.get("c1")?.sessionId, t.records.get("c1")?.carrySummary], ["s-old", null]);
});

Deno.test("a carried summary that cannot be dropped after the session exists does not fail the job", async () => {
  // once through onSessionId, once only through the run's result
  for (const viaCallback of [true, false]) {
    const notes: string[] = [];
    const finished: string[] = [];
    const t = setup(record({ carrySummary: "did X" }), (args) => {
      if (viaCallback) args.onSessionId("s-new");
      args.onMessages([{ type: "text", content: "the answer" }]);
      return Promise.resolve({ sessionId: "s-new" });
    }, { openChannel: ioFailingOn(notes, "never", { finished }) });
    const registry = (t.runner as unknown as { deps: RunnerDeps }).deps.registry;
    registry.setCarrySummary = () => {
      throw new Error("database is locked");
    };
    t.runner.submit({ channelId: "c1", prompt: "do Y", origin: "user" });
    await t.runner.idle("c1");
    assertEquals(finished, ["the answer"], `viaCallback=${viaCallback}`);
    assertEquals(notes, [], `viaCallback=${viaCallback}`);
    assertEquals(t.records.get("c1")?.sessionId, "s-new");
  }
});

Deno.test("a summary that cannot be posted is still stored and the session cleared", async () => {
  const notes: string[] = [];
  const t = setup(record(OLD_SESSION), summaryRun("the summary"), { openChannel: ioFailingOn(notes, "📝") });
  t.runner.submit({ channelId: "c1", prompt: "next step", origin: "user", fresh: "summarize" });
  await t.runner.idle("c1");
  assertEquals(t.calls.map((c) => c.sessionId), ["s-old", undefined]);
  assertEquals(t.calls[1].prompt, "[이전 대화 요약]\nthe summary\n\n[요청]\nnext step");
  assertEquals(t.records.get("c1")?.sessionId, "s-new");
});

Deno.test("a resume-failure retry of a job with a carried summary puts the summary in front of the prompt", async () => {
  const t = setup(record({ ...OLD_SESSION, carrySummary: "did X" }), (args) =>
    args.sessionId === "s-old" ? Promise.reject(new Error("no such session: s-old")) : Promise.resolve({ sessionId: "s-new" }));
  t.runner.submit({ channelId: "c1", prompt: "do Y", origin: "user" });
  await t.runner.idle("c1");
  assertEquals(t.calls.map((c) => [c.sessionId, c.prompt]), [["s-old", "do Y"], [undefined, "[이전 대화 요약]\ndid X\n\n[요청]\ndo Y"]]);
  assertEquals([t.records.get("c1")?.sessionId, t.records.get("c1")?.carrySummary], ["s-new", null]);
});

Deno.test("a summary turn stopped by a billing check is reported, then the job meets the same check in the old session", async () => {
  const t = setup(record(OLD_SESSION), () => Promise.reject(new BillingGuardError("ANTHROPIC_API_KEY is set")));
  t.runner.submit({ channelId: "c1", prompt: "next step", origin: "user", fresh: "summarize" });
  await t.runner.idle("c1");
  assertEquals(t.calls.map((c) => [c.sessionId, c.prompt]), [["s-old", SUMMARY_PROMPT], ["s-old", "next step"]]);
  assertEquals(t.notes, [
    "요약하지 못해 기존 대화로 이어서 진행해요: ANTHROPIC_API_KEY is set",
    "🛑 과금 방지: ANTHROPIC_API_KEY is set",
  ]);
  assertEquals([t.records.get("c1")?.sessionId, t.records.get("c1")?.carrySummary], ["s-old", null]);
});

Deno.test("fresh clear: the session, its recorded values and the carried summary go, and the job starts a new session", async () => {
  const t = setup(record({ ...OLD_SESSION, carrySummary: "stale", sizeSnoozeUntil: NOW.toISOString() }), summaryRun("unused"));
  t.runner.submit({ channelId: "c1", prompt: "new topic", origin: "user", fresh: "clear" });
  await t.runner.idle("c1");
  assertEquals(t.calls.map((c) => [c.sessionId, c.prompt]), [[undefined, "new topic"]]);
  const r = t.records.get("c1")!;
  assertEquals(
    [r.sessionId, r.contextTokens, r.recentPrompts, r.sizeSnoozeUntil, r.carrySummary],
    ["s-new", null, ["new topic"], null, null],
  );
});

Deno.test("fresh summarize: the summary is posted and stored, the prompt is wrapped, the carry goes once the new session exists", async () => {
  const updates: string[] = [];
  const startProgress = () => ({
    update: (activity: string) => void updates.push(activity),
    finish: () => Promise.resolve(true),
    clear: () => Promise.resolve(),
  });
  let seenBeforeSession: [string | null, string | null] | undefined;
  let deniedPermission: boolean | undefined;
  let answers: Record<string, string> | undefined;
  const t = setup(record(OLD_SESSION), async (args) => {
    if (args.prompt === SUMMARY_PROMPT) {
      deniedPermission = await args.onPermissionRequest("Bash", { command: "ls" });
      answers = await args.onQuestion({ questions: [{ question: "q?", header: "h", options: [] }] });
      args.onMessages([{ type: "text", content: "draft" }, { type: "text", content: "  the summary  " }]);
      return { sessionId: "s-old" };
    }
    const r = t.records.get("c1")!;
    seenBeforeSession = [r.sessionId, r.carrySummary];
    args.onSessionId("s-new");
    return { sessionId: "s-new" };
  }, {
    openChannel: () =>
      Promise.resolve({
        sendMessages: () => Promise.resolve(),
        notify: (text: string) => (t.notes.push(text), Promise.resolve()),
        startProgress,
        questionPrompter: () => () => Promise.resolve({ asked: "the person" }),
        permissionPrompter: () => () => Promise.resolve(true),
      }),
  });
  t.runner.submit({ channelId: "c1", prompt: "next step", origin: "user", fresh: "summarize" });
  await t.runner.idle("c1");
  assertEquals(t.calls.map((c) => c.sessionId), ["s-old", undefined]);
  assertEquals(t.calls[1].prompt, "[이전 대화 요약]\nthe summary\n\n[요청]\nnext step");
  assertEquals([deniedPermission, answers], [false, {}]);
  assertEquals(t.notes, [SUMMARY_CLEARED_NOTICE]);
  assertEquals(seenBeforeSession, [null, "the summary"]);
  const r = t.records.get("c1")!;
  assertEquals([r.sessionId, r.carrySummary, r.recentPrompts, r.contextTokens], ["s-new", null, ["next step"], null]);
  assertEquals(updates.slice(0, 2), [SUMMARY_ACTIVITY, "Thinking..."]);
});

Deno.test("a failed or empty summary is reported and the job runs in the old session with nothing cleared", async () => {
  for (const [run, reason] of [
    [summaryRun("", new Error("boom")), "boom"],
    [summaryRun("   "), "요약 내용이 비어 있어요"],
  ] as const) {
    const t = setup(record({ ...OLD_SESSION, carrySummary: "kept" }), run);
    t.runner.submit({ channelId: "c1", prompt: "next step", origin: "user", fresh: "summarize" });
    await t.runner.idle("c1");
    assertEquals(t.calls.map((c) => [c.sessionId, c.prompt]), [["s-old", SUMMARY_PROMPT], ["s-old", "next step"]]);
    assertEquals(t.notes, [`요약하지 못해 기존 대화로 이어서 진행해요: ${reason}`]);
    const r = t.records.get("c1")!;
    assertEquals([r.sessionId, r.carrySummary, r.contextTokens], ["s-old", "kept", 200_000]);
  }
});

Deno.test("a summary turn that times out on its own does not end the job", async () => {
  const t = setup(record(OLD_SESSION), (args) => {
    if (args.prompt === SUMMARY_PROMPT) {
      args.controller.abort();
      return Promise.reject(new Error("Query timed out after 600s"));
    }
    return Promise.resolve({ sessionId: args.sessionId });
  });
  t.runner.submit({ channelId: "c1", prompt: "next step", origin: "user", fresh: "summarize" });
  await t.runner.idle("c1");
  assertEquals(t.calls.map((c) => c.sessionId), ["s-old", "s-old"]);
  assertEquals(t.notes, ["요약하지 못해 기존 대화로 이어서 진행해요: Query timed out after 600s"]);
});

Deno.test("a stop during the summary turn stops the whole job and clears nothing", async () => {
  let markStarted!: () => void;
  const started = new Promise<void>((r) => (markStarted = r));
  const t = setup(record(OLD_SESSION), (args) =>
    new Promise((_, reject) => {
      markStarted();
      args.controller.signal.addEventListener("abort", () => reject(new Error("aborted")));
    }));
  t.runner.submit({ channelId: "c1", prompt: "next step", origin: "user", fresh: "summarize" });
  await started;
  t.runner.stop("c1");
  await t.runner.idle("c1");
  assertEquals(t.calls.map((c) => c.prompt), [SUMMARY_PROMPT]);
  assertEquals(t.notes, ["작업을 중단했어요."]);
  assertEquals([t.records.get("c1")?.sessionId, t.records.get("c1")?.carrySummary], ["s-old", null]);
});

Deno.test("a stop during the summary turn records no job start: recent prompts and last job time stay", async () => {
  let markStarted!: () => void;
  const started = new Promise<void>((r) => (markStarted = r));
  const t = setup(record({ ...OLD_SESSION, lastJobAt: "2026-12-24T08:00:00.000Z" }), (args) =>
    new Promise((_, reject) => {
      markStarted();
      args.controller.signal.addEventListener("abort", () => reject(new Error("aborted")));
    }), { now: () => NOW });
  t.runner.submit({ channelId: "c1", prompt: "next step", origin: "user", fresh: "summarize" });
  await started;
  t.runner.stop("c1");
  await t.runner.idle("c1");
  const r = t.records.get("c1")!;
  assertEquals([r.lastJobAt, r.recentPrompts], ["2026-12-24T08:00:00.000Z", ["earlier"]]);
});

Deno.test("a job start that cannot be recorded is logged and the job runs as usual", async () => {
  const finished: string[] = [];
  const notes: string[] = [];
  const t = setup(record(), (args) => {
    args.onMessages([{ type: "text", content: "the answer" }]);
    return Promise.resolve({ sessionId: "s-new" });
  }, { openChannel: ioFailingOn(notes, "never", { finished }) });
  const registry = (t.runner as unknown as { deps: RunnerDeps }).deps.registry;
  registry.recordJobStart = () => {
    throw new Error("database is locked");
  };
  t.runner.submit({ channelId: "c1", prompt: "do Y", origin: "user" });
  await t.runner.idle("c1");
  assertEquals([finished, notes, t.calls.length], [["the answer"], [], 1]);
  assertEquals(t.records.get("c1")?.sessionId, "s-new");
});

Deno.test("a job that resumes the session ignores and keeps the carried summary", async () => {
  const t = setup(record({ ...OLD_SESSION, carrySummary: "kept" }), summaryRun("unused"));
  t.runner.submit({ channelId: "c1", prompt: "go on", origin: "user" });
  await t.runner.idle("c1");
  assertEquals(t.calls.map((c) => [c.sessionId, c.prompt]), [["s-old", "go on"]]);
  assertEquals(t.records.get("c1")?.carrySummary, "kept");
});

Deno.test("a job that starts a new session carries the summary; it stays when no session came of it", async () => {
  const t = setup(record({ carrySummary: "did X" }), summaryRun("unused"));
  t.runner.submit({ channelId: "c1", prompt: "do Y", origin: "schedule" });
  await t.runner.idle("c1");
  assertEquals(t.calls[0].prompt, "[이전 대화 요약]\ndid X\n\n[요청]\ndo Y");
  assertEquals([t.records.get("c1")?.sessionId, t.records.get("c1")?.carrySummary], ["s-new", null]);

  const failed = setup(record({ carrySummary: "did X" }), () => Promise.reject(new Error("boom")));
  failed.runner.submit({ channelId: "c1", prompt: "do Y", origin: "user" });
  await failed.runner.idle("c1");
  assertEquals(failed.records.get("c1")?.carrySummary, "did X");
});

Deno.test("a summary-only job summarizes, stores the summary and clears the session without a request", async () => {
  const t = setup(record(OLD_SESSION), summaryRun("the summary"), { now: () => NOW });
  assertEquals(t.runner.submit({ kind: "summarize-only", channelId: "c1", origin: "user" }), "started");
  await t.runner.idle("c1");
  assertEquals(t.calls.map((c) => [c.sessionId, c.prompt]), [["s-old", SUMMARY_PROMPT]]);
  assertEquals(t.notes, [
    "🧹 이전 대화를 요약하고 세션을 비웠어요. 다음 메시지부터 새 대화로 시작해요.",
  ]);
  const r = t.records.get("c1")!;
  assertEquals([r.sessionId, r.carrySummary, r.recentPrompts, r.lastJobAt], [null, "the summary", [], NOW.toISOString()]);
});

Deno.test("a summary-only job without a session or with a failed summary leaves the session as it is", async () => {
  const none = setup(record(), summaryRun("unused"));
  none.runner.submit({ kind: "summarize-only", channelId: "c1", origin: "user" });
  await none.runner.idle("c1");
  assertEquals([none.calls.length, none.notes], [0, ["이어 쓸 세션이 없어 요약할 내용이 없어요."]]);

  const failed = setup(record(OLD_SESSION), summaryRun("", new Error("boom")));
  failed.runner.submit({ kind: "summarize-only", channelId: "c1", origin: "user" });
  await failed.runner.idle("c1");
  assertEquals(failed.calls.length, 1);
  assertEquals(failed.notes, ["요약하지 못해 세션을 그대로 두었어요: boom"]);
  assertEquals(failed.records.get("c1")?.sessionId, "s-old");
});

Deno.test("a summary-only job waits for its turn in the channel's queue slot", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const t = setup(record(OLD_SESSION), async (args) => {
    if (args.prompt === "first") await gate;
    return summaryRun("the summary")(args);
  });
  assertEquals(t.runner.submit({ channelId: "c1", prompt: "first", origin: "user" }), "started");
  assertEquals(t.runner.submit({ kind: "summarize-only", channelId: "c1", origin: "user" }), "queued");
  release();
  await t.runner.idle("c1");
  assertEquals(t.calls.map((c) => c.prompt), ["first", SUMMARY_PROMPT]);
  assertEquals(t.records.get("c1")?.carrySummary, "the summary");
});

Deno.test("fresh clear: when the registry write fails the person is told and the job runs in the old session", async () => {
  const t = setup(record(OLD_SESSION), summaryRun("unused"), {}, true);
  t.runner.submit({ channelId: "c1", prompt: "new topic", origin: "user", fresh: "clear" });
  await t.runner.idle("c1");
  assertEquals(t.calls.map((c) => [c.sessionId, c.prompt]), [["s-old", "new topic"]]);
  assertEquals(t.notes, [CLEAR_FAILED_NOTICE]);
  assertEquals(t.records.get("c1")?.sessionId, "s-old");
});

Deno.test("fresh summarize: when storing the summary fails the person is told and the job runs in the old session without it", async () => {
  const t = setup(record(OLD_SESSION), summaryRun("the summary"), {}, true);
  t.runner.submit({ channelId: "c1", prompt: "next step", origin: "user", fresh: "summarize" });
  await t.runner.idle("c1");
  assertEquals(t.calls.map((c) => [c.sessionId, c.prompt]), [["s-old", SUMMARY_PROMPT], ["s-old", "next step"]]);
  assertEquals(t.notes, [CLEAR_FAILED_NOTICE]);
  assertEquals([t.records.get("c1")?.sessionId, t.records.get("c1")?.carrySummary], ["s-old", null]);
});

Deno.test("a summary-only job whose clear fails says so and does not claim the session was cleared", async () => {
  const t = setup(record(OLD_SESSION), summaryRun("the summary"), {}, true);
  t.runner.submit({ kind: "summarize-only", channelId: "c1", origin: "user" });
  await t.runner.idle("c1");
  assertEquals(t.notes, [CLEAR_FAILED_NOTICE]);
  assertEquals(t.records.get("c1")?.sessionId, "s-old");
});

/** A backend run that waits until `release()` is called. */
function held() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  return { release, run: () => gate.then(() => ({})) };
}

Deno.test("cancelQueued removes only the waiting job and returns it; the running job goes on", async () => {
  const h = held();
  const t = setup(record(), h.run);
  t.runner.submit({ channelId: "c1", prompt: "a", origin: "user" });
  assertEquals(t.runner.submit({ channelId: "c1", prompt: "b", origin: "user", id: "q-1" }), "queued");
  const cancelled = t.runner.cancelQueued("c1", "q-1");
  assertEquals(cancelled?.kind === "summarize-only" ? null : cancelled?.prompt, "b");
  assertEquals(t.runner.status("c1"), { state: "running", queued: false });
  // the slot is free again
  assertEquals(t.runner.submit({ channelId: "c1", prompt: "c", origin: "user" }), "queued");
  h.release();
  await t.runner.idle("c1");
  assertEquals(t.calls.map((c) => c.prompt), ["a", "c"]);
  assertEquals(t.notes.includes("작업을 중단했어요."), false);
});

Deno.test("cancelQueued with another job's ID, or with nothing waiting, cancels nothing", async () => {
  const h = held();
  const t = setup(record(), h.run);
  assertEquals(t.runner.cancelQueued("c1"), undefined);
  t.runner.submit({ channelId: "c1", prompt: "a", origin: "user" });
  assertEquals(t.runner.cancelQueued("c1"), undefined);
  t.runner.submit({ channelId: "c1", prompt: "b", origin: "user", id: "q-2" });
  assertEquals(t.runner.cancelQueued("c1", "q-1"), undefined);
  assertEquals(t.runner.status("c1").queued, true);
  // without an ID the waiting job is cancelled, whatever it is
  assertEquals(t.runner.cancelQueued("c1")?.channelId, "c1");
  h.release();
  await t.runner.idle("c1");
  assertEquals(t.calls.map((c) => c.prompt), ["a"]);
});

Deno.test("a waiting job that starts, or that stop drops, is reported; one that cancelQueued takes is not", async () => {
  const left: string[] = [];
  const onQueueLeave: RunnerDeps["onQueueLeave"] = (job, reason) => void left.push(`${job.kind === "summarize-only" ? "summary" : job.id}:${reason}`);
  const first = held();
  const t = setup(record(), first.run, { onQueueLeave });
  t.runner.submit({ channelId: "c1", prompt: "a", origin: "user" });
  t.runner.submit({ channelId: "c1", prompt: "b", origin: "user", id: "q-1" });
  t.runner.cancelQueued("c1", "q-1");
  t.runner.submit({ channelId: "c1", prompt: "c", origin: "user", id: "q-2" });
  first.release();
  await t.runner.idle("c1");
  assertEquals(left, ["q-2:started"]);

  const second = held();
  const u = setup(record(), second.run, { onQueueLeave });
  u.runner.submit({ channelId: "c1", prompt: "a", origin: "user" });
  u.runner.submit({ channelId: "c1", prompt: "b", origin: "user", id: "q-3" });
  u.runner.stop("c1");
  second.release();
  await u.runner.idle("c1");
  assertEquals(left, ["q-2:started", "q-3:dropped"]);
});

Deno.test("a restart reports the waiting job it drops", async () => {
  const left: string[] = [];
  const h = held();
  const t = setup(record(), h.run, { onQueueLeave: (job, reason) => void left.push(`${job.kind === "summarize-only" ? "summary" : job.id}:${reason}`) });
  t.runner.submit({ channelId: "c1", prompt: "a", origin: "user" });
  t.runner.submit({ channelId: "c1", prompt: "b", origin: "user", id: "q-1" });
  const down = t.runner.shutdown(1000);
  h.release();
  await down;
  assertEquals(left, ["q-1:dropped"]);
});

Deno.test("after a person's job the channel is reminded of the todos that remain", async () => {
  let remaining = 2;
  const t = setup(record(), () => Promise.resolve({}), { remainingTodos: () => remaining });
  t.runner.submit({ channelId: "c1", prompt: "a", origin: "user" });
  await t.runner.idle("c1");
  assertEquals(t.notes, ["📌 남은 할 일 2건 (고정 메시지에서 실행하거나 지울 수 있어요)"]);
  // nothing to remind of
  remaining = 0;
  t.runner.submit({ channelId: "c1", prompt: "b", origin: "user" });
  await t.runner.idle("c1");
  assertEquals(t.notes.length, 1);
});

Deno.test("jobs that no person started, and jobs that fail, add no todo reminder", async () => {
  for (const origin of ["agent", "manager", "schedule"] as const) {
    const t = setup(record(), () => Promise.resolve({}), { remainingTodos: () => 3 });
    t.runner.submit({ channelId: "c1", prompt: "a", origin });
    await t.runner.idle("c1");
    assertEquals(t.notes, [], origin);
  }
  const failing = setup(record(), () => Promise.reject(new Error("boom")), { remainingTodos: () => 3 });
  failing.runner.submit({ channelId: "c1", prompt: "a", origin: "user" });
  await failing.runner.idle("c1");
  assertEquals(failing.notes, ["실행 중 오류가 났어요: boom"]);
});

Deno.test("a failing todo count does not fail the job", async () => {
  const t = setup(record(), () => Promise.resolve({ sessionId: "s-1" }), {
    remainingTodos: () => {
      throw new Error("database is locked");
    },
  });
  t.runner.submit({ channelId: "c1", prompt: "a", origin: "user" });
  await t.runner.idle("c1");
  assertEquals(t.notes, []);
  assertEquals(t.records.get("c1")!.sessionId, "s-1");
});
