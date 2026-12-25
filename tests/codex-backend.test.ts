// tests/codex-backend.test.ts
import { assert, assertEquals } from "jsr:@std/assert@1";
import {
  CODEX_DISCORD_CONTEXT,
  type CliResult,
  createCodexBackend,
  isChatgptLogin,
  parseModelList,
} from "../backends/codex/backend.ts";
import { CodexResumeError } from "../backends/codex/turn.ts";
import { CODEX_FALLBACK_EFFORT_LEVELS, CODEX_MODEL_HINT, isCodexModelId } from "../backends/codex/rules.ts";
import type { RunRequest } from "../backends/types.ts";
import { FakeAppServer, type Handler, orHung, strayGrandchildServer, turnCompleted } from "./codex-fake-server.ts";

const LOGGED_IN: CliResult = { code: 0, stdout: "", stderr: "Logged in using ChatGPT\n" };
const MODELS = {
  data: [
    { id: "gpt-6.3-astra", hidden: false, isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "ultra" }] },
    { id: "gpt-5.5", hidden: false, isDefault: false, supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "xhigh" }] },
    { id: "secret-model", hidden: true, isDefault: false, supportedReasoningEfforts: [{ reasoningEffort: "max" }] },
  ],
  nextCursor: null,
};

function cli(login: CliResult = LOGGED_IN, version = "codex-cli 0.180.0\n") {
  const calls: string[][] = [];
  const runCli = (args: string[]): Promise<CliResult> => {
    calls.push(args);
    return Promise.resolve(args[0] === "--version" ? { code: 0, stdout: version, stderr: "" } : login);
  };
  return { calls, runCli };
}

function quietLog() {
  const warnings: string[] = [];
  return { warnings, log: { log: () => {}, warn: (...args: unknown[]) => void warnings.push(args.join(" ")) } };
}

function fakeStart(handlers: Record<string, Handler> = { "model/list": () => MODELS }) {
  const servers: FakeAppServer[] = [];
  const start = () => {
    const fake = new FakeAppServer(handlers);
    servers.push(fake);
    return fake;
  };
  return { servers, start };
}

Deno.test("Codex model rules", () => {
  for (const ok of ["gpt-6.3-astra", "gpt-5.5", "o4_mini", "codex"]) assertEquals(isCodexModelId(ok), true, ok);
  for (const bad of ["", "GPT-5", "gpt 5", "opus[1m]", "a;b"]) assertEquals(isCodexModelId(bad), false, bad);
});

Deno.test("before the model list is read, any well-formed ID and the fallback efforts are accepted", () => {
  const backend = createCodexBackend({ codexPath: "codex", defaultModel: "gpt-5.5", defaultEffort: "high" });
  assertEquals([backend.id, backend.label, backend.defaultModel, backend.defaultEffort], ["codex", "Codex", "gpt-5.5", "high"]);
  assertEquals([backend.isValidModel("gpt-9"), backend.isValidModel("Opus")], [true, false]);
  assertEquals([...backend.effortLevels], [...CODEX_FALLBACK_EFFORT_LEVELS]);
  assertEquals(backend.modelHint, CODEX_MODEL_HINT);
  assertEquals(createCodexBackend({ codexPath: "codex" }).defaultModel, undefined);
  // no cheaper model is named: the subject judge runs on Codex's default model
  assertEquals(backend.cheapModel, undefined);
});

Deno.test("isChatgptLogin accepts only the ChatGPT login line with exit code 0", () => {
  assertEquals(isChatgptLogin(LOGGED_IN), true);
  assertEquals(isChatgptLogin({ code: 0, stdout: "Logged in using ChatGPT\n", stderr: "WARNING: x\n" }), true);
  assertEquals(isChatgptLogin({ code: 1, stdout: "", stderr: "Not logged in\n" }), false);
  assertEquals(isChatgptLogin({ code: 0, stdout: "", stderr: "Logged in using an API key - sk-proj-***\n" }), false);
  assertEquals(isChatgptLogin({ code: 0, stdout: "", stderr: "Logged in using access token\n" }), false);
  assertEquals(isChatgptLogin({ code: 1, stdout: "", stderr: "Logged in using ChatGPT\n" }), false);
});

Deno.test("parseModelList keeps visible models and the union of their effort levels", () => {
  assertEquals(parseModelList([MODELS]), { models: ["gpt-6.3-astra", "gpt-5.5"], efforts: ["low", "ultra", "xhigh"] });
  assertEquals(parseModelList([{ data: [] }]), null);
  assertEquals(parseModelList([{ nope: 1 }]), null);
});

Deno.test("preflight passes on a ChatGPT login and then validates against the model list", async () => {
  const c = cli();
  const s = fakeStart();
  const q = quietLog();
  const backend = createCodexBackend({ codexPath: "codex", runCli: c.runCli, start: s.start, log: q.log });
  assertEquals(await backend.preflight({ HOME: "/home/u" }), []);
  assertEquals(c.calls, [["--version"], ["login", "status"]]);
  assertEquals(s.servers[0].methods(), ["initialize", "initialized", "model/list"]);
  assertEquals([backend.isValidModel("gpt-5.5"), backend.isValidModel("gpt-9"), backend.isValidModel("secret-model")], [true, false, false]);
  assertEquals([...backend.effortLevels], ["low", "ultra", "xhigh"]);
  assertEquals(backend.modelHint, "gpt-6.3-astra, gpt-5.5");
  assertEquals(q.warnings, []);
});

Deno.test("preflight refuses billing env, a missing CLI and any login but ChatGPT", async () => {
  const q = quietLog();
  const billed = await createCodexBackend({ codexPath: "codex", runCli: cli().runCli, start: fakeStart().start, log: q.log })
    .preflight({ OPENAI_API_KEY: "sk-x", CODEX_API_KEY: "y" });
  assertEquals(billed, ["per-use billing env is set (OPENAI_API_KEY, CODEX_API_KEY); Codex runs on the ChatGPT subscription login only"]);

  const missing = await createCodexBackend({
    codexPath: "/nope/codex",
    runCli: () => Promise.reject(new Error("Codex CLI not found: /nope/codex (set CODEX_PATH)")),
    log: q.log,
  }).preflight({});
  assertEquals(missing, ["Codex CLI not found: /nope/codex (set CODEX_PATH)"]);

  const loggedOut = await createCodexBackend({
    codexPath: "codex",
    runCli: cli({ code: 1, stdout: "", stderr: "WARNING: proceeding\nNot logged in\n" }).runCli,
    log: q.log,
  }).preflight({});
  assertEquals(loggedOut, ["not logged in with a ChatGPT account (codex login status: Not logged in); run `codex login` on the bot host"]);

  const apiKey = await createCodexBackend({
    codexPath: "codex",
    runCli: cli({ code: 0, stdout: "", stderr: "Logged in using an API key - sk-proj-***\n" }).runCli,
    log: q.log,
  }).preflight({});
  assertEquals(apiKey.length, 1);
  assert(apiKey[0].startsWith("not logged in with a ChatGPT account"));
});

Deno.test("another CLI version is a warning, not a problem", async () => {
  const q = quietLog();
  const backend = createCodexBackend({ codexPath: "codex", runCli: cli(LOGGED_IN, "codex-cli 0.181.0\n").runCli, start: fakeStart().start, log: q.log });
  assertEquals(await backend.preflight({}), []);
  assert(q.warnings.some((w) => w.includes("0.181.0") && w.includes("0.180.0")));
});

Deno.test("a model list that cannot be read falls back to the ID pattern", async () => {
  const q = quietLog();
  const s = fakeStart({});
  const backend = createCodexBackend({ codexPath: "codex", runCli: cli().runCli, start: s.start, log: q.log });
  assertEquals(await backend.preflight({}), []);
  assert(q.warnings.some((w) => w.includes("could not read the model list")));
  assertEquals([backend.isValidModel("gpt-9"), backend.modelHint], [true, CODEX_MODEL_HINT]);
});

Deno.test("isResumeFailure recognises CodexResumeError only", () => {
  const backend = createCodexBackend({ codexPath: "codex" });
  assertEquals(backend.isResumeFailure(new CodexResumeError("no rollout found for thread id x")), true);
  assertEquals(backend.isResumeFailure(new Error("no rollout found for thread id x")), false);
});

Deno.test("run drives a job with the Codex Discord context", async () => {
  const s = fakeStart({
    "turn/start": (_params, server) => {
      server.later(() => server.send(turnCompleted("completed")));
      return { turn: { id: "turn-1", status: "inProgress", error: null } };
    },
  });
  const backend = createCodexBackend({ codexPath: "codex", start: s.start, log: quietLog().log });
  const request: RunRequest = {
    channelId: "c1",
    workDir: "/srv/projects/app-a",
    prompt: "hi",
    controller: new AbortController(),
    timeoutMs: null,
    onSessionId: () => {},
    onMessages: () => {},
    onQuestion: () => Promise.resolve({}),
    onPermissionRequest: () => Promise.resolve(false),
  };
  assertEquals(await backend.run(request), { sessionId: "thr-new" });
  assertEquals(s.servers[0].paramsOf("thread/start").developerInstructions, CODEX_DISCORD_CONTEXT);
  assert(CODEX_DISCORD_CONTEXT.includes("Discord") && !CODEX_DISCORD_CONTEXT.includes("Claude"));
});

Deno.test("a model list read from a process that leaves a grandchild holding stdout ends within seconds", async () => {
  const stray = await strayGrandchildServer();
  try {
    const q = quietLog();
    const backend = createCodexBackend({ codexPath: "codex", runCli: cli().runCli, start: stray.start, log: q.log });
    const startedAt = Date.now();
    const outcome = await orHung(backend.preflight({}), 25_000);
    const took = Date.now() - startedAt;
    assertEquals(outcome, []);
    assert(took < 8000, `took ${took} ms`);
    assert(q.warnings.some((w) => w.includes("could not read the model list")), q.warnings.join("\n"));
  } finally {
    await stray.cleanup();
  }
});
