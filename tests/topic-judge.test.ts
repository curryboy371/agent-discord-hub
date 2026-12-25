// tests/topic-judge.test.ts
import { assert, assertEquals, assertThrows } from "jsr:@std/assert@1";
import { BillingGuardError } from "../backends/errors.ts";
import type { AgentBackend, RunRequest } from "../backends/types.ts";
import { buildJudgePrompt } from "../hub/session-hygiene.ts";
import { botJudge, judgeTopic, judgeWorkDir } from "../hub/topic-judge.ts";

function fakeBackend(run: (request: RunRequest) => Promise<{ sessionId?: string }>, overrides: Partial<AgentBackend> = {}) {
  const calls: RunRequest[] = [];
  const backend: AgentBackend = {
    id: "fake",
    label: "Fake",
    effortLevels: ["minimal", "medium", "high"],
    modelHint: "m-*",
    defaultModel: "m-big",
    cheapModel: "m-cheap",
    isValidModel: () => true,
    preflight: () => Promise.resolve([]),
    isResumeFailure: () => false,
    run: (request) => {
      calls.push(request);
      return run(request);
    },
    ...overrides,
  };
  return { backend, calls };
}

/** A backend whose job answers with these texts. */
function answering(...texts: string[]) {
  return fakeBackend((request) => {
    request.onMessages(texts.map((content) => ({ type: "text", content })));
    return Promise.resolve({ sessionId: "judge-session" });
  });
}

function quiet() {
  const logs: string[] = [];
  const warnings: string[] = [];
  return {
    logs,
    warnings,
    log: { log: (...a: unknown[]) => void logs.push(a.join(" ")), warn: (...a: unknown[]) => void warnings.push(a.join(" ")) },
  };
}

const INPUT = { channelId: "c1", recentPrompts: ["fix the login bug", "add a test for it"], message: "plan the holiday party" };

async function judge(backend: AgentBackend, extra: { timeoutMs?: number } = {}) {
  const q = quiet();
  const workDir = `${await Deno.makeTempDir({ prefix: "judge-test-" })}/judge`;
  const verdict = await judgeTopic(backend, INPUT, { workDir, log: q.log, ...extra });
  return { verdict, workDir, ...q };
}

Deno.test("SAME and DIFFERENT are read from the judge's text; the last one wins, neither is same", async () => {
  assertEquals((await judge(answering("SAME").backend)).verdict, "same");
  assertEquals((await judge(answering("DIFFERENT").backend)).verdict, "different");
  assertEquals((await judge(answering("DIFFERENT", "On second thought: SAME").backend)).verdict, "same");
  assertEquals((await judge(answering("SAME?", "No — DIFFERENT").backend)).verdict, "different");
  assertEquals((await judge(answering("I am not sure.").backend)).verdict, "same");
  assertEquals((await judge(answering().backend)).verdict, "same");
});

Deno.test("the judge runs with the cheapest model, the lowest effort, its own folder and no session", async () => {
  const { backend, calls } = answering("DIFFERENT");
  const { verdict, workDir, logs } = await judge(backend);
  assertEquals(verdict, "different");
  const r = calls[0];
  assertEquals([r.model, r.effort, r.workDir, r.sessionId, r.timeoutMs, r.managerTools], ["m-cheap", "minimal", workDir, undefined, 45_000, undefined]);
  assertEquals(r.prompt, buildJudgePrompt(INPUT.recentPrompts, INPUT.message));
  assert((await Deno.stat(workDir)).isDirectory);
  // the prompt and the verdict are logged
  assert(logs.some((l) => l.includes("[judge] c1") && l.includes("plan the holiday party") && l.includes("verdict=different")));
});

Deno.test("without a cheaper model the backend's default model is used (no model is passed)", async () => {
  const { backend, calls } = fakeBackend(() => Promise.resolve({}), { cheapModel: undefined });
  await judge(backend);
  assertEquals("model" in calls[0], false);
});

Deno.test("every permission request is denied and every question gets no answer", async () => {
  let allowed: boolean | undefined;
  let answers: Record<string, string> | undefined;
  const { backend } = fakeBackend(async (request) => {
    allowed = await request.onPermissionRequest("Bash", { command: "rm -rf /" });
    answers = await request.onQuestion({ questions: [{ question: "Which?", header: "h", options: [] }] });
    // reporting a session changes nothing: the judge keeps no session
    request.onSessionId("judge-session");
    request.onMessages([{ type: "text", content: "DIFFERENT" }]);
    return { sessionId: "judge-session" };
  });
  assertEquals((await judge(backend)).verdict, "different");
  assertEquals([allowed, answers], [false, {}]);
});

Deno.test("an error, a billing stop or a timeout counts as same and is logged", async () => {
  const failing = await judge(fakeBackend(() => Promise.reject(new Error("boom"))).backend);
  assertEquals(failing.verdict, "same");
  assert(failing.warnings.some((w) => w.includes("boom")));

  const billed = await judge(fakeBackend(() => Promise.reject(new BillingGuardError("limit reached"))).backend);
  assertEquals(billed.verdict, "same");
  assert(billed.warnings.some((w) => w.includes("BillingGuardError: limit reached")));

  let aborted = false;
  const { backend } = fakeBackend((request) =>
    new Promise((resolve) => {
      request.onMessages([{ type: "text", content: "DIFFERENT" }]);
      request.controller.signal.addEventListener("abort", () => {
        aborted = true;
        // a late answer after the time limit is ignored
        setTimeout(() => resolve({}), 5);
      });
    })
  );
  const slow = await judge(backend, { timeoutMs: 20 });
  assertEquals([slow.verdict, aborted], ["same", true]);
  assert(slow.warnings.some((w) => w.includes("did not answer within")));
  await new Promise((r) => setTimeout(r, 10));
});

Deno.test("a backend that returns after being aborted counts as same", async () => {
  const { backend } = fakeBackend((request) => {
    request.onMessages([{ type: "text", content: "DIFFERENT" }]);
    request.controller.abort();
    return Promise.resolve({});
  });
  assertEquals((await judge(backend)).verdict, "same");
});

Deno.test("the judge runs under its own channel ID, so nothing a backend keys by channel is overwritten", async () => {
  const { backend, calls } = answering("SAME");
  await judge(backend);
  assertEquals(calls[0].channelId, "c1:judge");
});

Deno.test("the judge's prompt asks for the English word even when other instructions ask for another language", () => {
  const prompt = buildJudgePrompt(["a"], "b");
  assert(prompt.includes("Answer with exactly one of the two English words, SAME or DIFFERENT, even when other instructions ask you to answer in another language."));
});

Deno.test("the judge's folder is under the user's cache folder, outside the bot's checkout", () => {
  assertEquals(judgeWorkDir({ XDG_CACHE_HOME: "/var/cache/me", HOME: "/home/me" }), "/var/cache/me/agent-discord-hub/judge");
  assertEquals(judgeWorkDir({ HOME: "/home/me" }), "/home/me/.cache/agent-discord-hub/judge");
  // an empty or relative XDG_CACHE_HOME is not used (XDG base directory rules)
  assertEquals(judgeWorkDir({ XDG_CACHE_HOME: "", HOME: "/home/me" }), "/home/me/.cache/agent-discord-hub/judge");
  assertEquals(judgeWorkDir({ XDG_CACHE_HOME: "cache", HOME: "/home/me" }), "/home/me/.cache/agent-discord-hub/judge");
  assertThrows(() => judgeWorkDir({}), Error, "HOME");
});

Deno.test("a cancelled check aborts the judge's run and counts as same", async () => {
  const controller = new AbortController();
  let aborted = false;
  const { backend } = fakeBackend((request) =>
    new Promise((resolve) => {
      request.onMessages([{ type: "text", content: "DIFFERENT" }]);
      request.controller.signal.addEventListener("abort", () => {
        aborted = true;
        resolve({});
      });
      controller.abort();
    })
  );
  const q = quiet();
  const workDir = `${await Deno.makeTempDir({ prefix: "judge-test-" })}/judge`;
  assertEquals(await judgeTopic(backend, INPUT, { workDir, log: q.log, signal: controller.signal }), "same");
  assertEquals(aborted, true);
  assert(q.warnings.some((w) => w.includes("cancelled")), q.warnings.join("\n"));

  // cancelled before it starts: the backend is not run at all
  const { backend: unused, calls } = answering("DIFFERENT");
  assertEquals(await judgeTopic(unused, INPUT, { workDir, log: q.log, signal: controller.signal }), "same");
  assertEquals(calls.length, 0);
});

Deno.test("the bot's judge works out its folder on first use: no HOME fails the judge (as same), not the start", async () => {
  const q = quiet();
  // creating it reads nothing, so an install whose subject check is off never needs the folder
  const homeless = botJudge({}, { log: q.log });
  const { backend, calls } = answering("DIFFERENT");
  assertEquals(await homeless(backend, INPUT, new AbortController().signal), "same");
  assertEquals(calls.length, 0);
  assert(q.warnings.some((w) => w.includes("HOME")), q.warnings.join("\n"));

  const cache = await Deno.makeTempDir({ prefix: "judge-cache-" });
  const judgeWith = botJudge({ XDG_CACHE_HOME: cache }, { log: q.log });
  assertEquals(await judgeWith(backend, INPUT, new AbortController().signal), "different");
  assertEquals(calls[0].workDir, `${cache}/agent-discord-hub/judge`);
});

Deno.test("a cancel while the working folder is being created: the backend is never run", async () => {
  const controller = new AbortController();
  const { backend, calls } = answering("DIFFERENT");
  const q = quiet();
  const verdict = await judgeTopic(backend, INPUT, {
    workDir: "/unused/judge",
    log: q.log,
    signal: controller.signal,
    mkdir: () => {
      controller.abort();
      return Promise.resolve();
    },
  });
  assertEquals(verdict, "same");
  assertEquals(calls.length, 0);
  assert(q.warnings.some((w) => w.includes("cancelled")), q.warnings.join("\n"));
});
