// tests/hub-session-gate.test.ts
import { assert, assertEquals } from "jsr:@std/assert@1";
import type { AgentBackend, RunRequest } from "../backends/types.ts";
import type { ChannelRecord } from "../registry/store.ts";
import { ASK_FAILED_NOTICE, autoNotice, SessionGate, type SessionGateDeps } from "../hub/session-gate.ts";
import type { SessionChoice, SessionQuestionView, TopicVerdict } from "../hub/session-hygiene.ts";
import { judgeTopic, type JudgeInput } from "../hub/topic-judge.ts";

const YESTERDAY = new Date(2026, 11, 24, 18, 0).toISOString();
const NOW = new Date(2026, 11, 25, 9, 0);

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
    sessionId: "s-1",
    sessionBackend: "fake",
    createdAt: "",
    lastJobAt: YESTERDAY,
    contextTokens: 1000,
    recentPrompts: ["fix the login bug"],
    sizeSnoozeUntil: null,
    carrySummary: null,
    ...overrides,
  };
}

const BIG = { contextTokens: 200_000, lastJobAt: new Date(2026, 11, 25, 8, 0).toISOString() };

const backend: AgentBackend = {
  id: "fake",
  label: "Fake",
  effortLevels: ["low", "high"],
  modelHint: "m-*",
  isValidModel: () => true,
  preflight: () => Promise.resolve([]),
  isResumeFailure: () => false,
  run: () => Promise.resolve({}),
};

interface Options {
  verdict?: TopicVerdict | Error;
  choice?: SessionChoice | Error;
  notifyFails?: boolean;
  settings?: SessionGateDeps["settings"];
  judge?: SessionGateDeps["judge"];
}

function setup(rec: ChannelRecord, opts: Options = {}) {
  const judged: JudgeInput[] = [];
  const asked: SessionQuestionView[] = [];
  const notes: string[] = [];
  const writes: string[] = [];
  const pendingSeen: (string | undefined)[] = [];
  const gate: SessionGate = new SessionGate({
    settings: opts.settings ?? { askTokens: 150_000, snoozeHours: 6, topicCheck: true },
    registry: {
      get: () => rec,
      setSizeSnooze: (id, until) => void writes.push(`snooze ${id} ${until?.toISOString()}`),
    },
    backends: { resolve: () => backend },
    judge: opts.judge ?? ((_b, input) => {
      judged.push(input);
      pendingSeen.push(gate.pendingKind("c1"));
      return opts.verdict instanceof Error ? Promise.reject(opts.verdict) : Promise.resolve(opts.verdict ?? "same");
    }),
    ask: (_id, view) => {
      asked.push(view);
      pendingSeen.push(gate.pendingKind("c1"));
      return opts.choice instanceof Error ? Promise.reject(opts.choice) : Promise.resolve(opts.choice ?? "continue");
    },
    notify: (_id, text) => (opts.notifyFails ? Promise.reject(new Error("offline")) : (notes.push(text), Promise.resolve())),
    now: () => NOW,
    log: { log: () => {}, warn: () => {} },
    pathExists: () => true,
  });
  return { gate, judged, asked, notes, writes, pendingSeen };
}

Deno.test("no check for schedules", async () => {
  const t = setup(record({ ...BIG, lastJobAt: YESTERDAY }), { verdict: "different", choice: "clear" });
  assertEquals(await t.gate.check("c1", "hi", "schedule"), {});
  assertEquals([t.judged.length, t.asked.length, t.notes.length], [0, 0, 0]);
});

Deno.test("bot jobs decide by themselves: a large session is cleared without a summary, with a notice and no question", async () => {
  for (const origin of ["agent", "manager"] as const) {
    const t = setup(record(BIG));
    assertEquals(await t.gate.check("c1", "hi", origin), { fresh: "clear" });
    assertEquals([t.judged.length, t.asked.length, t.writes.length], [0, 0, 0]);
    assertEquals(t.notes, [autoNotice({ kind: "size", contextTokens: 200_000 })]);
  }
});

Deno.test("bot jobs on a stale session: a different subject clears, the same subject continues", async () => {
  const diff = setup(record(), { verdict: "different" });
  assertEquals(await diff.gate.check("c1", "plan the party", "agent"), { fresh: "clear" });
  assertEquals(diff.judged.length, 1);
  assertEquals(diff.asked.length, 0);
  assertEquals(diff.notes, [autoNotice({ kind: "topic" })]);
  const same = setup(record(), { verdict: "same" });
  assertEquals(await same.gate.check("c1", "fix it more", "manager"), {});
  assertEquals([same.asked.length, same.notes.length], [0, 0]);
});

Deno.test("bot jobs: a failing judge keeps the session; a failing notice still applies the decision", async () => {
  const failing = setup(record(), { verdict: new Error("timeout") });
  assertEquals(await failing.gate.check("c1", "plan the party", "agent"), {});
  assertEquals(failing.notes.length, 0);
  const silent = setup(record(BIG), { notifyFails: true });
  assertEquals(await silent.gate.check("c1", "hi", "agent"), { fresh: "clear" });
});

Deno.test("a bot job neither waits for nor blocks a person's open question", async () => {
  let release!: (c: SessionChoice) => void;
  const notes: string[] = [];
  const gate = new SessionGate({
    settings: { askTokens: 150_000, snoozeHours: 6, topicCheck: true },
    registry: { get: () => record(BIG), setSizeSnooze: () => {} },
    backends: { resolve: () => backend },
    judge: () => Promise.resolve("same"),
    ask: () => new Promise((r) => (release = r)),
    notify: (_id, text) => (notes.push(text), Promise.resolve()),
    now: () => NOW,
    log: { log: () => {}, warn: () => {} },
    pathExists: () => true,
  });
  const person = gate.check("c1", "hi", "user");
  await Promise.resolve();
  assertEquals(gate.pendingKind("c1"), "asking");
  assertEquals(await gate.check("c1", "bot work", "agent"), {});
  assertEquals([gate.pendingKind("c1"), notes.length], ["asking", 0]);
  release("clear");
  assertEquals(await person, { fresh: "clear" });
});

Deno.test("a large session asks at once, without the judge", async () => {
  const t = setup(record(BIG), { choice: "clear" });
  assertEquals(await t.gate.check("c1", "hi", "user"), { fresh: "clear" });
  assertEquals(t.judged.length, 0);
  assertEquals(t.asked, [{ kind: "size", contextTokens: 200_000 }]);
});

Deno.test("the three choices: continue snoozes the size question, summarize and clear start fresh", async () => {
  const cont = setup(record(BIG), { choice: "continue" });
  assertEquals(await cont.gate.check("c1", "hi", "user"), {});
  assertEquals(cont.writes, [`snooze c1 ${new Date(NOW.getTime() + 6 * 3_600_000).toISOString()}`]);
  assertEquals(await setup(record(BIG), { choice: "summarize" }).gate.check("c1", "hi", "user"), { fresh: "summarize" });
  assertEquals(await setup(record(BIG), { choice: "clear" }).gate.check("c1", "hi", "user"), { fresh: "clear" });
});

Deno.test("no answer in time comes back as continue: the job runs unchanged and the size question is snoozed", async () => {
  const t = setup(record(BIG), { choice: "continue" });
  assertEquals(await t.gate.check("c1", "hi", "user"), {});
  assertEquals(t.writes.length, 1);
});

Deno.test("a stale session runs the judge and asks only when it answers different", async () => {
  const same = setup(record(), { verdict: "same", choice: "clear" });
  assertEquals(await same.gate.check("c1", "plan the party", "user"), {});
  assertEquals(same.judged, [{ channelId: "c1", recentPrompts: ["fix the login bug"], message: "plan the party" }]);
  assertEquals(same.asked.length, 0);

  const different = setup(record(), { verdict: "different", choice: "summarize" });
  assertEquals(await different.gate.check("c1", "plan the party", "user"), { fresh: "summarize" });
  assertEquals(different.asked, [{ kind: "topic", lastJobAt: YESTERDAY, lastPrompt: "fix the login bug" }]);

  // continue after the subject question sets no snooze: the next date change asks again
  const cont = setup(record(), { verdict: "different", choice: "continue" });
  assertEquals(await cont.gate.check("c1", "plan the party", "user"), {});
  assertEquals(cont.writes, []);
});

Deno.test("the channel is pending while the judge (judging) and the question (asking) are open, and not after", async () => {
  const t = setup(record(), { verdict: "different", choice: "clear" });
  await t.gate.check("c1", "hi", "user");
  assertEquals(t.pendingSeen, ["judging", "asking"]);
  assertEquals(t.gate.pendingKind("c1"), undefined);
  const failing = setup(record(), { verdict: new Error("judge crashed") });
  assertEquals(await failing.gate.check("c1", "hi", "user"), {});
  assertEquals(failing.gate.pendingKind("c1"), undefined);
});

/** A gate whose judge and question wait until the test settles them. */
function heldGate(rec: ChannelRecord, extra: Partial<SessionGateDeps> = {}) {
  let settleJudge!: (v: TopicVerdict) => void;
  let settleAsk!: (c: SessionChoice) => void;
  const asked: SessionQuestionView[] = [];
  const judged: JudgeInput[] = [];
  const signals: AbortSignal[] = [];
  const writes: string[] = [];
  const gate = new SessionGate({
    settings: { askTokens: 150_000, snoozeHours: 6, topicCheck: true },
    registry: { get: () => rec, setSizeSnooze: (id) => void writes.push(`snooze ${id}`) },
    backends: { resolve: () => backend },
    judge: (_b, input, signal) => (judged.push(input), signals.push(signal), new Promise((r) => (settleJudge = r))),
    ask: (_id, view, signal) => (asked.push(view), signals.push(signal), new Promise((r) => (settleAsk = r))),
    notify: () => Promise.resolve(),
    now: () => NOW,
    log: { log: () => {}, warn: () => {} },
    pathExists: () => true,
    ...extra,
  });
  return {
    gate,
    asked,
    judged,
    signals,
    writes,
    judge: (v: TopicVerdict) => settleJudge(v),
    answer: (c: SessionChoice) => settleAsk(c),
  };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

Deno.test("cancel during the judge: the check resolves cancelled at once, the judge is aborted, a later message is checked", async () => {
  const t = heldGate(record());
  const first = t.gate.check("c1", "plan the party", "user");
  assertEquals(t.gate.cancel("c1"), true);
  assertEquals(await first, { cancelled: true });
  assertEquals([t.signals[0].aborted, t.gate.pendingKind("c1"), t.asked.length], [true, undefined, 0]);
  // the judge's late answer changes nothing
  t.judge("different");
  await tick();
  assertEquals(t.asked.length, 0);
  // the channel takes the next message
  const next = t.gate.check("c1", "plan the party", "user");
  assertEquals([t.judged.length, t.gate.pendingKind("c1")], [2, "judging"]);
  t.judge("same");
  assertEquals(await next, {});
});

Deno.test("cancel while the question is open: the question is closed, no snooze, nothing chosen", async () => {
  const t = heldGate(record(BIG));
  const first = t.gate.check("c1", "hi", "user");
  await tick();
  assertEquals(t.gate.pendingKind("c1"), "asking");
  assertEquals(t.gate.cancel("c1"), true);
  assertEquals(await first, { cancelled: true });
  assertEquals([t.signals[0].aborted, t.gate.pendingKind("c1"), t.writes], [true, undefined, []]);
  // a click that lands afterwards is ignored
  t.answer("continue");
  await tick();
  assertEquals(t.writes, []);
});

Deno.test("cancel with nothing pending returns false; a second cancel of the same check too", async () => {
  const t = heldGate(record(BIG));
  assertEquals(t.gate.cancel("c1"), false);
  const first = t.gate.check("c1", "hi", "user");
  assertEquals([t.gate.cancel("c2"), t.gate.cancel("c1"), t.gate.cancel("c1")], [false, true, false]);
  assertEquals(await first, { cancelled: true });
  // after a choice the check is over and there is nothing left to cancel
  const second = t.gate.check("c1", "hi", "user");
  await tick();
  t.answer("clear");
  assertEquals(await second, { fresh: "clear" });
  assertEquals(t.gate.cancel("c1"), false);
});

Deno.test("a click that races with the cancel: once the cancel is acknowledged the choice is not used", async () => {
  const t = heldGate(record(BIG));
  const first = t.gate.check("c1", "hi", "user");
  await tick();
  // the click's answer is settled, but the check has not resumed yet when /stop arrives
  t.answer("clear");
  assertEquals(t.gate.cancel("c1"), true);
  assertEquals(await first, { cancelled: true });
  assertEquals(t.writes, []);
});

Deno.test("a question that reports itself cancelled counts as cancelled", async () => {
  const t = heldGate(record(BIG), { ask: () => Promise.resolve("cancelled") });
  assertEquals(await t.gate.check("c1", "hi", "user"), { cancelled: true });
});

Deno.test("a channel whose project folder is missing is not checked: the runner reports the folder", async () => {
  const seen: string[] = [];
  const t = heldGate(record(BIG), { pathExists: (p) => (seen.push(p), false) });
  assertEquals(await t.gate.check("c1", "hi", "user"), {});
  assertEquals([seen, t.asked.length, t.judged.length], [["/srv/projects/app-a"], 0, 0]);
  const stale = heldGate(record(), { pathExists: () => false });
  assertEquals(await stale.gate.check("c1", "plan the party", "user"), {});
  assertEquals(stale.judged.length, 0);
});

Deno.test("two concurrent checks post one question; the second is refused as busy without posting anything", async () => {
  const t = heldGate(record(BIG));
  const first = t.gate.check("c1", "one", "user");
  assertEquals(await t.gate.check("c1", "two", "user"), { busy: "asking" });
  assertEquals(t.asked.length, 1);
  t.answer("clear");
  assertEquals(await first, { fresh: "clear" });
  assertEquals(t.gate.pendingKind("c1"), undefined);
  // after the first resolves, the channel is checked again
  const third = t.gate.check("c1", "three", "user");
  assertEquals(t.asked.length, 2);
  t.answer("continue");
  assertEquals(await third, {});
});

Deno.test("a check during the judge is refused as judging; the first call's mark stays until it ends", async () => {
  const t = heldGate(record());
  const first = t.gate.check("c1", "plan the party", "user");
  assertEquals(await t.gate.check("c1", "two", "user"), { busy: "judging" });
  assertEquals([t.judged.length, t.gate.pendingKind("c1")], [1, "judging"]);
  t.judge("different");
  await new Promise((r) => setTimeout(r, 0));
  assertEquals(await t.gate.check("c1", "three", "user"), { busy: "asking" });
  assertEquals(t.gate.pendingKind("c1"), "asking");
  t.answer("summarize");
  assertEquals(await first, { fresh: "summarize" });
  assertEquals(t.gate.pendingKind("c1"), undefined);
  // another channel is never refused
  const other = heldGate(record(BIG));
  void other.gate.check("c1", "x", "user");
  assertEquals(other.gate.pendingKind("c2"), undefined);
});

Deno.test("a registry or backend lookup that throws is logged and the job runs in the existing session", async () => {
  const warnings: string[] = [];
  const failing = (where: "registry" | "backends") =>
    new SessionGate({
      settings: { askTokens: 150_000, snoozeHours: 6, topicCheck: true },
      registry: {
        get: () => {
          if (where === "registry") throw new Error("database is locked");
          return record(BIG);
        },
        setSizeSnooze: () => {},
      },
      backends: {
        resolve: () => {
          if (where === "backends") throw new Error("no backends");
          return backend;
        },
      },
      judge: () => Promise.resolve("different"),
      ask: () => Promise.resolve("clear"),
      notify: () => Promise.resolve(),
      now: () => NOW,
      log: { log: () => {}, warn: (...args: unknown[]) => void warnings.push(args.join(" ")) },
      pathExists: () => true,
    });
  for (const where of ["registry", "backends"] as const) {
    const gate = failing(where);
    assertEquals(await gate.check("c1", "hi", "user"), {});
    assertEquals(gate.pendingKind("c1"), undefined);
  }
  assertEquals(warnings.length, 2);
  assert(warnings[0].includes("database is locked"));
});

Deno.test("the judge gets the person's own text, without the attachment block; attachments alone are not judged", async () => {
  const t = setup(record(), { verdict: "different", choice: "clear" });
  await t.gate.check("c1", "plan the party\n\n[첨부 파일]\n- /srv/projects/app-a/.agent-uploads/1-0-a.png", "user");
  assertEquals(t.judged.map((j) => j.message), ["plan the party"]);
  const only = setup(record(), { verdict: "different", choice: "clear" });
  assertEquals(await only.gate.check("c1", "\n\n[첨부 파일]\n- /a/1.png", "user"), {});
  assertEquals([only.judged.length, only.asked.length], [0, 0]);
  // the size question needs no judge and still asks
  const big = setup(record(BIG), { choice: "clear" });
  assertEquals(await big.gate.check("c1", "\n\n[첨부 파일]\n- /a/1.png", "user"), { fresh: "clear" });
});

Deno.test("a question that cannot be posted lets the job run in the existing session and tells the channel", async () => {
  const t = setup(record(BIG), { choice: new Error("Missing Permissions") });
  assertEquals(await t.gate.check("c1", "hi", "user"), {});
  assertEquals(t.notes, [ASK_FAILED_NOTICE]);
  const silent = setup(record(BIG), { choice: new Error("Missing Permissions"), notifyFails: true });
  assertEquals(await silent.gate.check("c1", "hi", "user"), {});
});

Deno.test("a failing judge means no question and no notice", async () => {
  const t = setup(record(), { verdict: new Error("judge crashed") });
  assertEquals(await t.gate.check("c1", "hi", "user"), {});
  assertEquals([t.asked.length, t.notes.length], [0, 0]);
});

Deno.test("with both checks off nothing runs: no judge, no question", async () => {
  const t = setup(record({ ...BIG, lastJobAt: YESTERDAY }), { settings: { askTokens: 0, snoozeHours: 6, topicCheck: false }, verdict: "different" });
  assertEquals(await t.gate.check("c1", "hi", "user"), {});
  assertEquals([t.judged.length, t.asked.length], [0, 0]);
});

Deno.test("the real judge with a fake backend runs without a session and writes nothing to the registry", async () => {
  const requests: RunRequest[] = [];
  const judgeBackend: AgentBackend = {
    ...backend,
    run: (request) => {
      requests.push(request);
      request.onSessionId("judge-session");
      request.onMessages([{ type: "text", content: "DIFFERENT" }]);
      return Promise.resolve({ sessionId: "judge-session" });
    },
  };
  const workDir = `${await Deno.makeTempDir({ prefix: "gate-judge-" })}/judge`;
  const quiet = { log: () => {}, warn: () => {} };
  const t = setup(record(), { choice: "clear", judge: (_b, input) => judgeTopic(judgeBackend, input, { workDir, log: quiet }) });
  assertEquals(await t.gate.check("c1", "plan the party", "user"), { fresh: "clear" });
  assertEquals([requests.length, requests[0].sessionId, t.writes], [1, undefined, []]);
  assert(t.asked.length === 1);
});

Deno.test("cancel while the could-not-ask notice is being posted: the check is cancelled, the job is not submitted", async () => {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const notes: string[] = [];
  const t = heldGate(record(BIG), {
    ask: () => Promise.reject(new Error("Missing Permissions")),
    notify: (_id, text) => (notes.push(text), held),
  });
  const first = t.gate.check("c1", "hi", "user");
  await tick();
  assertEquals(notes, [ASK_FAILED_NOTICE]);
  assertEquals(t.gate.cancel("c1"), true);
  release();
  assertEquals(await first, { cancelled: true });
  assertEquals([t.gate.pendingKind("c1"), t.writes], [undefined, []]);
});
