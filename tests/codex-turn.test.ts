// tests/codex-turn.test.ts
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { BillingGuardError } from "../backends/errors.ts";
import { CodexResumeError, runCodexTurn, type TurnDeps } from "../backends/codex/turn.ts";
import type { AgentMessage, RunRequest } from "../backends/types.ts";
import type { ManagerContext } from "../manager/actions.ts";
import type { ManagerMcpHost } from "../manager/mcp-http.ts";
import {
  FakeAppServer,
  FakeRpcError,
  type Handler,
  type Json,
  NO_REPLY,
  configReply,
  okSnapshot,
  orHung,
  strayGrandchildServer,
  threadReply,
  turnCompleted,
} from "./codex-fake-server.ts";

function setup(handlers: Record<string, Handler> = {}, overrides: Partial<RunRequest> = {}, extra: Partial<TurnDeps> = {}) {
  const fake = new FakeAppServer(handlers);
  const messages: AgentMessage[] = [];
  const sessionIds: string[] = [];
  const warnings: string[] = [];
  const logs: string[] = [];
  let started = 0;
  const request: RunRequest = {
    channelId: "c1",
    workDir: "/srv/projects/app-a",
    prompt: "hi",
    controller: new AbortController(),
    timeoutMs: null,
    onSessionId: (id) => sessionIds.push(id),
    onMessages: (batch) => messages.push(...batch),
    onQuestion: () => Promise.resolve({}),
    onPermissionRequest: () => Promise.resolve(false),
    ...overrides,
  };
  const deps: TurnDeps = {
    start: (env) => {
      started++;
      fake.extraEnv = env;
      return fake;
    },
    developerInstructions: "CTX",
    log: { log: (...args: unknown[]) => void logs.push(args.join(" ")), warn: (...args: unknown[]) => void warnings.push(args.join(" ")) },
    ...extra,
  };
  return { fake, request, deps, messages, sessionIds, warnings, logs, started: () => started, run: () => runCodexTurn(request, deps) };
}

/** A `turn/start` handler that replies, then runs `script` (notifications, server requests). */
function turn(script: (s: FakeAppServer) => void | Promise<void>): Record<string, Handler> {
  return {
    "turn/start": (_params, s) => {
      s.later(() => void script(s));
      return { turn: { id: "turn-1", status: "inProgress", error: null } };
    },
  };
}

/** An item notification of the running turn. */
function item(method: "item/started" | "item/completed", value: Json) {
  return { method, params: { item: value, threadId: "thr-new", turnId: "turn-1" } };
}

const COMPLETES = turn((s) => s.send(turnCompleted("completed")));

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !condition(); i++) await new Promise((r) => setTimeout(r, 1));
  assert(condition(), "condition not reached");
}

Deno.test("a new thread: handshake, checks, thread/start with the sandbox settings, one turn", async () => {
  const t = setup(turn((s) => {
    s.send(item("item/started", { type: "commandExecution", id: "cmd-1", command: "ls", cwd: "/srv" }));
    s.send(item("item/completed", { type: "agentMessage", id: "msg-1", text: "the answer", phase: "final_answer" }));
    s.send(turnCompleted("completed"));
  }), { model: "gpt-6.2-sol", effort: "high" });
  assertEquals(await t.run(), { sessionId: "thr-new" });
  assertEquals(t.fake.methods(), [
    "initialize",
    "initialized",
    "account/read",
    "account/rateLimits/read",
    "config/read",
    "thread/start",
    "turn/start",
  ]);
  assertEquals(t.fake.paramsOf("initialize").capabilities, { experimentalApi: true, requestAttestation: false });
  assertEquals(t.fake.paramsOf("thread/start"), {
    cwd: "/srv/projects/app-a",
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
    sandbox: "workspace-write",
    developerInstructions: "CTX",
    modelProvider: "openai",
    config: { project_doc_fallback_filenames: ["CLAUDE.md"] },
  });
  assertEquals(t.fake.paramsOf("turn/start"), {
    threadId: "thr-new",
    input: [{ type: "text", text: "hi", text_elements: [] }],
    model: "gpt-6.2-sol",
    effort: "high",
  });
  assertEquals(t.sessionIds, ["thr-new"]);
  assertEquals(t.messages, [
    { type: "tool_use", content: "", metadata: { id: "cmd-1", name: "Bash", input: { command: "ls" } } },
    { type: "text", content: "the answer" },
  ]);
  assertEquals(t.fake.extraEnv, {});
});

Deno.test("turn/start leaves model and effort out when the request has none", async () => {
  const t = setup(COMPLETES);
  await t.run();
  const params = t.fake.paramsOf("turn/start");
  assertEquals(["model" in params, "effort" in params], [false, false]);
});

Deno.test("a stored session is resumed with the same settings", async () => {
  const t = setup(COMPLETES, { sessionId: "thr-old" });
  assertEquals(await t.run(), { sessionId: "thr-old" });
  // account and limits are checked first, so a login or billing problem is never taken for a lost session
  assertEquals(t.fake.methods(), [
    "initialize",
    "initialized",
    "account/read",
    "account/rateLimits/read",
    "config/read",
    "thread/resume",
    "turn/start",
  ]);
  const params = t.fake.paramsOf("thread/resume");
  assertEquals([params.threadId, params.cwd, params.sandbox, params.approvalPolicy, params.modelProvider], [
    "thr-old",
    "/srv/projects/app-a",
    "workspace-write",
    "on-request",
    "openai",
  ]);
  assertEquals(t.sessionIds, ["thr-old"]);
});

Deno.test("a refused resume throws CodexResumeError and starts no turn", async () => {
  const t = setup({
    "thread/resume": () => {
      throw new FakeRpcError(-32600, "no rollout found for thread id thr-old");
    },
  }, { sessionId: "thr-old" });
  const err = await assertRejects(() => t.run(), CodexResumeError);
  assertEquals(err.message, "no rollout found for thread id thr-old");
  assertEquals(t.fake.methods().includes("turn/start"), false);
});

Deno.test("an allowed approval answers accept, a denied one decline", async () => {
  for (const allowed of [true, false]) {
    let reply: Json;
    const asked: [string, Record<string, unknown>][] = [];
    const t = setup(turn(async (s) => {
      reply = await s.request("item/commandExecution/requestApproval", {
        threadId: "thr-new",
        turnId: "turn-1",
        itemId: "cmd-1",
        command: "curl https://example.com",
        cwd: "/srv/projects/app-a",
        reason: "needs network",
      });
      s.send(turnCompleted("completed"));
    }), {
      onPermissionRequest: (name, input) => {
        asked.push([name, input]);
        return Promise.resolve(allowed);
      },
    });
    await t.run();
    assertEquals(asked, [["Bash", { command: "curl https://example.com", cwd: "/srv/projects/app-a", reason: "needs network" }]]);
    assertEquals(reply.result, { decision: allowed ? "accept" : "decline" });
  }
});

Deno.test("a question with options is asked with its options and answered by question ID", async () => {
  let reply: Json;
  let asked: Json;
  const t = setup(turn(async (s) => {
    reply = await s.request("item/tool/requestUserInput", {
      threadId: "thr-new",
      turnId: "turn-1",
      itemId: "q",
      questions: [{
        id: "pick",
        header: "Pick",
        question: "Which one?",
        isOther: false,
        isSecret: false,
        options: [{ label: "A", description: "first" }, { label: "B", description: "second" }],
      }],
    });
    s.send(turnCompleted("completed"));
  }), {
    onQuestion: (input) => {
      asked = input;
      return Promise.resolve({ "Which one?": "B" });
    },
  });
  await t.run();
  assertEquals(asked, {
    questions: [{
      question: "Which one?",
      header: "Pick",
      options: [{ label: "A", description: "first" }, { label: "B", description: "second" }],
      multiSelect: false,
    }],
  });
  assertEquals(reply.result, { answers: { pick: { answers: ["B"] } } });
});

Deno.test("a question without options is asked with an empty option list", async () => {
  let reply: Json;
  let asked: Json;
  const t = setup(turn(async (s) => {
    reply = await s.request("item/tool/requestUserInput", {
      threadId: "thr-new",
      turnId: "turn-1",
      itemId: "q",
      questions: [{ id: "name", header: "Name", question: "What name?", isOther: true, isSecret: false, options: null }],
    });
    s.send(turnCompleted("completed"));
  }), {
    onQuestion: (input) => {
      asked = input;
      return Promise.resolve({ "What name?": "app-b" });
    },
  });
  await t.run();
  assertEquals(asked.questions[0].options, []);
  assertEquals(reply.result, { answers: { name: { answers: ["app-b"] } } });
});

Deno.test("a secret question is not asked in Discord and gets no answer", async () => {
  const replies: Json[] = [];
  const askedQuestions: string[][] = [];
  const t = setup(turn(async (s) => {
    const secret = { id: "key", header: "Key", question: "API key?", isOther: false, isSecret: true, options: null };
    const plain = { id: "env", header: "Env", question: "Which env?", isOther: false, isSecret: false, options: null };
    replies.push(await s.request("item/tool/requestUserInput", { threadId: "thr-new", turnId: "turn-1", itemId: "q1", questions: [secret, plain] }));
    replies.push(await s.request("item/tool/requestUserInput", { threadId: "thr-new", turnId: "turn-1", itemId: "q2", questions: [secret] }));
    s.send(turnCompleted("completed"));
  }), {
    onQuestion: (input) => {
      askedQuestions.push(input.questions.map((q) => q.question));
      return Promise.resolve({ "Which env?": "prod" });
    },
  });
  await t.run();
  assertEquals(askedQuestions, [["Which env?"]]);
  assertEquals(replies.map((r) => r.result), [
    { answers: { key: { answers: [] }, env: { answers: ["prod"] } } },
    { answers: { key: { answers: [] } } },
  ]);
});

Deno.test("a stop during the turn interrupts it and returns the thread ID", async () => {
  const t = setup({
    ...turn((s) => s.send(item("item/started", { type: "reasoning", id: "r", summary: [], content: [] }))),
    "turn/interrupt": (_params, s) => {
      s.later(() => s.send(turnCompleted("interrupted")));
      return {};
    },
  });
  const result = t.run();
  await until(() => t.fake.methods().includes("turn/start"));
  t.request.controller.abort();
  assertEquals(await result, { sessionId: "thr-new" });
  assertEquals(t.fake.paramsOf("turn/interrupt"), { threadId: "thr-new", turnId: "turn-1" });
});

Deno.test("a stop while an approval waits answers decline before the interrupt", async () => {
  let reply: Json;
  let asking = false;
  const t = setup(turn(async (s) => {
    reply = await s.request("item/fileChange/requestApproval", { threadId: "thr-new", turnId: "turn-1", itemId: "fc-1", reason: null });
  }), {
    onPermissionRequest: () => {
      asking = true;
      return new Promise(() => {}); // nobody clicks
    },
  });
  const result = t.run();
  await until(() => asking);
  t.request.controller.abort();
  assertEquals(await result, { sessionId: "thr-new" });
  assertEquals(reply.result, { decision: "decline" });
  const order = t.fake.received.map((m) => m.method ?? `reply:${m.id}`);
  assert(order.indexOf("reply:srv-1") < order.indexOf("turn/interrupt"), order.join(","));
});

Deno.test("a stop while a question waits answers with no answers", async () => {
  let reply: Json;
  let asking = false;
  const t = setup(turn(async (s) => {
    reply = await s.request("item/tool/requestUserInput", {
      threadId: "thr-new",
      turnId: "turn-1",
      itemId: "q",
      questions: [{ id: "x", header: "X", question: "X?", isOther: false, isSecret: false, options: null }],
    });
  }), {
    onQuestion: () => {
      asking = true;
      return new Promise(() => {});
    },
  });
  const result = t.run();
  await until(() => asking);
  t.request.controller.abort();
  await result;
  assertEquals(reply.result, { answers: {} });
});

Deno.test("a timeout interrupts the turn, aborts the job and throws the runner's timeout wording", async () => {
  const t = setup(turn(() => {}), { timeoutMs: 50 });
  const err = await assertRejects(() => t.run(), Error);
  assertEquals(err.message, "Query timed out after 0.05s");
  assertEquals(t.request.controller.signal.aborted, true);
  assert(t.fake.methods().includes("turn/interrupt"));
});

Deno.test("a failed turn throws the turn's error message", async () => {
  const t = setup(turn((s) => s.send(turnCompleted("failed", "model overloaded"))));
  const err = await assertRejects(() => t.run(), Error);
  assertEquals(err.message, "model overloaded");
});

Deno.test("a process that ends early is reported with its exit code and stderr", async () => {
  const t = setup({
    "account/read": (_params, s) => {
      s.exit(1, "Error: invalid configuration");
      return NO_REPLY;
    },
  });
  const err = await assertRejects(() => t.run(), Error);
  assert(err.message.includes("exit code 1"), err.message);
  assert(err.message.includes("Error: invalid configuration"), err.message);
});

Deno.test("not logged in fails at once with the login message and starts no thread", async () => {
  const t = setup({ "account/read": () => ({ account: null, userId: null, requiresOpenaiAuth: true }) });
  const err = await assertRejects(() => t.run(), Error);
  assertEquals(err instanceof BillingGuardError, false);
  assert(err.message.includes("codex login"), err.message);
  assertEquals(t.fake.methods().includes("account/rateLimits/read"), false);
  assertEquals(t.fake.methods().includes("thread/start"), false);
});

Deno.test("a limit reached before the thread starts stops the job with BillingGuardError", async () => {
  const t = setup({
    "account/rateLimits/read": () => ({
      ordinaryUsageAllowed: false,
      rateLimits: okSnapshot({ primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1_800_000_000 } }),
      rateLimitsByLimitId: null,
    }),
  });
  const err = await assertRejects(() => t.run(), BillingGuardError);
  assert(err.message.includes("초기화"), err.message);
  assertEquals(t.fake.methods().includes("thread/start"), false);
});

Deno.test("limits that cannot be read stop the job with BillingGuardError", async () => {
  const t = setup({
    "account/rateLimits/read": () => {
      throw new FakeRpcError(-32600, "codex account authentication required to read rate limits");
    },
  });
  const err = await assertRejects(() => t.run(), BillingGuardError);
  assert(err.message.includes("authentication required"), err.message);
});

Deno.test("a limit reached during the turn interrupts it and throws BillingGuardError", async () => {
  const t = setup(turn((s) => {
    s.notify("account/rateLimits/updated", {
      rateLimits: {
        limitId: null,
        primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: null },
        secondary: null,
        credits: null,
        spendControlReached: null,
        planType: null,
        rateLimitReachedType: null,
      },
    });
  }));
  await assertRejects(() => t.run(), BillingGuardError);
  assert(t.fake.methods().includes("turn/interrupt"));
});

Deno.test("a sparse limit update with usage left does not stop the turn", async () => {
  const t = setup(turn((s) => {
    s.notify("account/rateLimits/updated", {
      rateLimits: { limitId: null, primary: { usedPercent: 50, windowDurationMins: 300, resetsAt: null }, secondary: null, credits: null, spendControlReached: null, planType: null, rateLimitReachedType: null },
    });
    s.send(turnCompleted("completed"));
  }));
  assertEquals(await t.run(), { sessionId: "thr-new" });
});

Deno.test("a usage limit error during the turn throws BillingGuardError", async () => {
  const t = setup(turn((s) => {
    s.notify("error", {
      error: { message: "You've hit your usage limit.", codexErrorInfo: "usageLimitExceeded", additionalDetails: null },
      willRetry: false,
      threadId: "thr-new",
      turnId: "turn-1",
    });
  }));
  const err = await assertRejects(() => t.run(), BillingGuardError);
  assert(err.message.includes("usageLimitExceeded"), err.message);
});

Deno.test("an unsupported server request gets an error reply and the job goes on", async () => {
  let reply: Json;
  const t = setup(turn(async (s) => {
    reply = await s.request("item/tool/call", { threadId: "thr-new", turnId: "turn-1", callId: "x", namespace: null, tool: "t", arguments: {} });
    s.send(turnCompleted("completed"));
  }));
  assertEquals(await t.run(), { sessionId: "thr-new" });
  assertEquals(reply.error.code, -32601);
  assert(t.warnings.some((w) => w.includes("item/tool/call")));
});

function fakeHost() {
  const released: string[] = [];
  const host: ManagerMcpHost = {
    grant: () => ({ url: "http://127.0.0.1:9/mcp", token: "tok-1", release: () => void released.push("tok-1") }),
    close: () => Promise.resolve(),
  };
  return { host, released };
}

const managerTools = { managerChannelId: "m" } as unknown as ManagerContext;

Deno.test("a manager job gets the MCP server with its token and waits until it is ready", async () => {
  const { host, released } = fakeHost();
  const t = setup({
    ...COMPLETES,
    "thread/start": (_params, s) => {
      s.later(() => s.notify("mcpServer/startupStatus/updated", { threadId: "thr-new", name: "bot-manager", status: "ready", error: null }));
      return threadReply("thr-new");
    },
  }, { managerTools }, { managerHost: host });
  assertEquals(await t.run(), { sessionId: "thr-new" });
  assertEquals(t.fake.extraEnv, { BOT_MANAGER_MCP_TOKEN: "tok-1" });
  assertEquals(t.fake.paramsOf("thread/start").config.mcp_servers, {
    "bot-manager": { url: "http://127.0.0.1:9/mcp", bearer_token_env_var: "BOT_MANAGER_MCP_TOKEN", default_tools_approval_mode: "approve" },
  });
  assertEquals(released, ["tok-1"]);
});

Deno.test("a manager MCP server that fails to start fails the job and starts no turn", async () => {
  const { host, released } = fakeHost();
  const t = setup({
    "thread/start": (_params, s) => {
      s.later(() =>
        s.notify("mcpServer/startupStatus/updated", { threadId: "thr-new", name: "bot-manager", status: "failed", error: "handshake failed" })
      );
      return threadReply("thr-new");
    },
  }, { managerTools }, { managerHost: host });
  const err = await assertRejects(() => t.run(), Error);
  assert(err.message.includes("매니저 도구") && err.message.includes("handshake failed"), err.message);
  assertEquals(t.fake.methods().includes("turn/start"), false);
  assertEquals(released, ["tok-1"]);
});

Deno.test("an already stopped job starts no process", async () => {
  const t = setup();
  t.request.controller.abort();
  assertEquals(await t.run(), {});
  assertEquals(t.started(), 0);
});

Deno.test("a line that is not JSON is skipped and logged", async () => {
  const t = setup(turn((s) => {
    s.sendLine("not json at all");
    s.send(turnCompleted("completed"));
  }));
  assertEquals(await t.run(), { sessionId: "thr-new" });
  assert(t.warnings.some((w) => w.includes("not json at all")));
});

// --- billing: provider, plan, limits (review fixes A1-A5) ---

const BEFORE_THREAD = ["initialize", "initialized", "account/read", "account/rateLimits/read"];

Deno.test("a configured provider that needs no OpenAI auth stops right after account/read", async () => {
  const t = setup({
    "account/read": () => ({
      account: { type: "chatgpt", email: null, planType: "plus", workspaceName: null },
      userId: null,
      requiresOpenaiAuth: false,
    }),
  });
  const err = await assertRejects(() => t.run(), BillingGuardError);
  assert(err.message.includes("모델 제공자"), err.message);
  assertEquals(t.fake.methods(), ["initialize", "initialized", "account/read"]);
  assertEquals(t.fake.stopCalls, 1);
});

Deno.test("thread/start or thread/resume on another model provider stops before turn/start", async () => {
  for (const [sessionId, method] of [[undefined, "thread/start"], ["thr-old", "thread/resume"]] as const) {
    for (const provider of ["billed", undefined, null]) {
      const reply = provider === undefined ? { thread: { id: "thr-x" }, model: "m" } : threadReply("thr-x", provider);
      const t = setup({ [method]: () => reply }, sessionId ? { sessionId } : {});
      const err = await assertRejects(() => t.run(), BillingGuardError, undefined, `${method} ${provider}`);
      assert(err.message.includes("모델 제공자"), err.message);
      assertEquals(t.fake.methods(), [...BEFORE_THREAD, "config/read", method], `${method} ${provider}`);
      assertEquals(t.sessionIds, [], "a refused thread is not stored as the session");
      assertEquals(t.fake.stopCalls, 1);
    }
  }
});

Deno.test("a limit update that arrives before the limits reply is applied: the job stops before thread/start", async () => {
  const t = setup({
    "account/rateLimits/read": (_params, s) => {
      s.notify("account/rateLimits/updated", {
        rateLimits: { ...okSnapshot(), primary: null, secondary: null, credits: null, spendControlReached: null, planType: null, rateLimitReachedType: "rate_limit_reached" },
      });
      return { ordinaryUsageAllowed: true, rateLimits: okSnapshot(), rateLimitsByLimitId: null };
    },
  });
  const err = await assertRejects(() => t.run(), BillingGuardError);
  assert(err.message.includes("rate_limit_reached"), err.message);
  assertEquals(t.fake.methods(), BEFORE_THREAD);
});

Deno.test("a turn that fails with a usage or spend limit code throws BillingGuardError", async () => {
  for (const info of ["usageLimitExceeded", { organizationSpendLimitExceeded: {} }]) {
    const t = setup(turn((s) => s.send(turnCompleted("failed", "You've hit your usage limit.", info))));
    const err = await assertRejects(() => t.run(), BillingGuardError);
    assert(err.message.includes(typeof info === "string" ? info : "organizationSpendLimitExceeded"), err.message);
  }
});

Deno.test("an API key account or a billed plan never reaches thread/start", async () => {
  const accounts: Json[] = [
    { type: "apiKey" },
    { type: "chatgpt", email: null, planType: "enterprise_cbp_automation", workspaceName: null },
    { type: "chatgpt", email: null, planType: "unknown", workspaceName: null },
  ];
  for (const account of accounts) {
    const t = setup({ "account/read": () => ({ account, userId: null, requiresOpenaiAuth: true }) });
    await assertRejects(() => t.run(), BillingGuardError);
    assertEquals(t.fake.methods(), ["initialize", "initialized", "account/read"], JSON.stringify(account));
    assertEquals(t.fake.stopCalls, 1);
  }
});

Deno.test("credits, a reached limit type, spend control or a refused ordinary usage before start stop the job", async () => {
  const responses: Json[] = [
    { ordinaryUsageAllowed: true, rateLimits: okSnapshot({ credits: { hasCredits: true, unlimited: false, balance: "5" } }), rateLimitsByLimitId: null },
    { ordinaryUsageAllowed: true, rateLimits: okSnapshot({ rateLimitReachedType: "rate_limit_reached" }), rateLimitsByLimitId: null },
    { ordinaryUsageAllowed: true, rateLimits: okSnapshot({ spendControlReached: true }), rateLimitsByLimitId: null },
    { ordinaryUsageAllowed: false, rateLimits: okSnapshot(), rateLimitsByLimitId: null },
    { ordinaryUsageAllowed: true, rateLimits: okSnapshot({ planType: "team", credits: null }), rateLimitsByLimitId: null },
  ];
  for (const response of responses) {
    const t = setup({ "account/rateLimits/read": () => response });
    await assertRejects(() => t.run(), BillingGuardError);
    assertEquals(t.fake.methods(), BEFORE_THREAD, JSON.stringify(response));
  }
});

Deno.test("a personal plan runs with null credits, spend control and ordinary usage", async () => {
  const t = setup({
    ...COMPLETES,
    "account/rateLimits/read": () => ({ ordinaryUsageAllowed: null, rateLimits: okSnapshot({ credits: null, spendControlReached: null }), rateLimitsByLimitId: null }),
  });
  assertEquals(await t.run(), { sessionId: "thr-new" });
});

Deno.test("a workspace plan with positive evidence runs", async () => {
  const t = setup({
    ...COMPLETES,
    "account/read": () => ({ account: { type: "chatgpt", email: null, planType: "team", workspaceName: "w" }, userId: null, requiresOpenaiAuth: true }),
    "account/rateLimits/read": () => ({ ordinaryUsageAllowed: true, rateLimits: okSnapshot({ planType: "team" }), rateLimitsByLimitId: null }),
  });
  assertEquals(await t.run(), { sessionId: "thr-new" });
});

Deno.test("a switch to a non-ChatGPT auth mode during the turn interrupts it and throws BillingGuardError", async () => {
  const t = setup(turn((s) => s.notify("account/updated", { authMode: "apikey", planType: null, reason: null })));
  const err = await assertRejects(() => t.run(), BillingGuardError);
  assert(err.message.includes("apikey"), err.message);
  assert(t.fake.methods().includes("turn/interrupt"));
  assertEquals(t.fake.stopCalls, 1);
});

Deno.test("a switch to a workspace plan during the turn applies the workspace rules to the known limits", async () => {
  const t = setup({
    ...turn((s) => s.notify("account/updated", { authMode: "chatgpt", planType: "team", reason: null })),
    "account/rateLimits/read": () => ({ ordinaryUsageAllowed: true, rateLimits: okSnapshot({ credits: null }), rateLimitsByLimitId: null }),
  });
  const err = await assertRejects(() => t.run(), BillingGuardError);
  assert(err.message.includes("워크스페이스"), err.message);
  assert(t.fake.methods().includes("turn/interrupt"));
});

Deno.test("credits that appear during the turn interrupt it and throw BillingGuardError", async () => {
  const t = setup(turn((s) => {
    s.notify("account/rateLimits/updated", {
      rateLimits: { ...okSnapshot(), primary: null, secondary: null, spendControlReached: null, planType: null, credits: { hasCredits: true, unlimited: false, balance: "3" } },
    });
  }));
  const err = await assertRejects(() => t.run(), BillingGuardError);
  assert(err.message.includes("크레딧"), err.message);
  assert(t.fake.methods().includes("turn/interrupt"));
  assertEquals(t.fake.stopCalls, 1);
});

Deno.test("a stop during thread/start resolves without a turn and stops the process", async () => {
  let asked = false;
  const t = setup({
    "thread/start": () => {
      asked = true;
      return NO_REPLY;
    },
  });
  const result = t.run();
  await until(() => asked);
  t.request.controller.abort();
  assertEquals(await result, {});
  assertEquals(t.fake.methods().includes("turn/start"), false);
  assertEquals(t.fake.stopCalls, 1);
});

Deno.test("a timeout during thread/start throws the timeout and starts no turn", async () => {
  const t = setup({ "thread/start": () => NO_REPLY }, { timeoutMs: 50 });
  const err = await assertRejects(() => t.run(), Error);
  assertEquals(err.message, "Query timed out after 0.05s");
  assertEquals(t.fake.methods().includes("turn/start"), false);
  assertEquals(t.fake.stopCalls, 1);
});

Deno.test("a stop while waiting for the manager MCP server starts no turn and releases the token", async () => {
  const { host, released } = fakeHost();
  const t = setup({}, { managerTools }, { managerHost: host });
  const result = t.run();
  await until(() => t.fake.methods().includes("thread/start"));
  await new Promise((r) => setTimeout(r, 5));
  t.request.controller.abort();
  assertEquals(await result, { sessionId: "thr-new" });
  assertEquals(t.fake.methods().includes("turn/start"), false);
  assertEquals(released, ["tok-1"]);
  assertEquals(t.fake.stopCalls, 1);
});

Deno.test("a manager job's token is released after a billing stop", async () => {
  const { host, released } = fakeHost();
  const t = setup({
    "account/rateLimits/read": () => ({ ordinaryUsageAllowed: true, rateLimits: okSnapshot({ spendControlReached: true }), rateLimitsByLimitId: null }),
  }, { managerTools }, { managerHost: host });
  await assertRejects(() => t.run(), BillingGuardError);
  assertEquals(released, ["tok-1"]);
  assertEquals(t.fake.stopCalls, 1);
});

Deno.test("a manager job's token is released after a stop during the turn", async () => {
  const { host, released } = fakeHost();
  const t = setup({
    ...turn(() => {}),
    "turn/interrupt": (_params, s) => {
      s.later(() => s.send(turnCompleted("interrupted")));
      return {};
    },
    "thread/start": (_params, s) => {
      s.later(() => s.notify("mcpServer/startupStatus/updated", { threadId: "thr-new", name: "bot-manager", status: "ready", error: null }));
      return threadReply("thr-new");
    },
  }, { managerTools }, { managerHost: host });
  const result = t.run();
  await until(() => t.fake.methods().includes("turn/start"));
  t.request.controller.abort();
  assertEquals(await result, { sessionId: "thr-new" });
  assertEquals(released, ["tok-1"]);
  assertEquals(t.fake.stopCalls, 1);
});

// --- cleanup is bounded (final review A) ---

Deno.test("a process that leaves a grandchild holding stdout: the job settles within seconds and the token is released", async () => {
  const stray = await strayGrandchildServer();
  const { host, released } = fakeHost();
  try {
    const t = setup({}, { managerTools, timeoutMs: 1000 }, { managerHost: host, start: stray.start, stopGraceMs: 100 });
    const startedAt = Date.now();
    const outcome = await orHung(t.run().then(() => "resolved", () => "rejected"), 8000);
    const took = Date.now() - startedAt;
    assertEquals(outcome, "rejected");
    assert(took < 5000, `took ${took} ms`);
    assertEquals(released, ["tok-1"]);
  } finally {
    await stray.cleanup();
  }
});

// --- final review B, C, D2, D3 ---

Deno.test("config/read is asked with the job's working directory before the thread starts", async () => {
  const t = setup(COMPLETES);
  await t.run();
  assertEquals(t.fake.paramsOf("config/read"), { cwd: "/srv/projects/app-a" });
});

Deno.test("an openai_base_url in the Codex config stops the job before thread/start", async () => {
  for (const sessionId of [undefined, "thr-old"]) {
    const t = setup({ ...COMPLETES, "config/read": () => configReply("http://127.0.0.1:9/v1") }, sessionId ? { sessionId } : {});
    const err = await assertRejects(() => t.run(), BillingGuardError);
    assert(err.message.includes("openai_base_url"), err.message);
    assertEquals(t.fake.methods(), [...BEFORE_THREAD, "config/read"]);
    assertEquals(t.fake.stopCalls, 1);
  }
});

Deno.test("a config/read that fails or has no readable config stops the job before thread/start", async () => {
  const handlers: Handler[] = [
    () => {
      throw new FakeRpcError(-32600, "config unavailable");
    },
    () => ({ origins: {}, layers: null }),
    () => null,
  ];
  for (const handler of handlers) {
    const t = setup({ ...COMPLETES, "config/read": handler });
    await assertRejects(() => t.run(), BillingGuardError);
    assertEquals(t.fake.methods(), [...BEFORE_THREAD, "config/read"]);
  }
});

Deno.test("the billing state is logged at job start, after the thread starts and before a billing stop", async () => {
  const ok = setup(COMPLETES);
  await ok.run();
  const lines = ok.logs.filter((l) => l.startsWith("[codex] c1 billing state: "));
  assertEquals(lines.length, 2, ok.logs.join("\n"));
  assert(lines[0].includes("planType=plus planClass=personal ordinaryUsageAllowed=true credits=object"), lines[0]);
  assert(lines[1].endsWith(" modelProvider=openai"), lines[1]);

  const stopped = setup({
    "account/rateLimits/read": () => ({ ordinaryUsageAllowed: true, rateLimits: okSnapshot({ spendControlReached: true }), rateLimitsByLimitId: null }),
  });
  await assertRejects(() => stopped.run(), BillingGuardError);
  assert(stopped.logs.some((l) => l.includes("billing state:") && l.includes("spendControlReached=true")), stopped.logs.join("\n"));

  const billedPlan = setup({
    "account/read": () => ({ account: { type: "chatgpt", email: "a@b.c", planType: "enterprise_cbp_automation", workspaceName: null }, userId: "u-1", requiresOpenaiAuth: true }),
  });
  await assertRejects(() => billedPlan.run(), BillingGuardError);
  const line = billedPlan.logs.find((l) => l.includes("billing state:")) ?? "";
  assert(line.includes("planType=enterprise_cbp_automation") && line.includes("limits=unread"), billedPlan.logs.join("\n"));
  assertEquals(line.includes("a@b.c") || line.includes("u-1"), false);

  const during = setup(turn((s) => s.notify("account/rateLimits/updated", { rateLimits: { limitId: null, rateLimitReachedType: "rate_limit_reached" } })));
  await assertRejects(() => during.run(), BillingGuardError);
  assert(during.logs.some((l) => l.includes("billing state:") && l.includes("rateLimitReachedType=rate_limit_reached")), during.logs.join("\n"));
});

/** Limits with a main snapshot "codex" and a second bucket "codex_other". */
const TWO_BUCKETS = () => ({
  ordinaryUsageAllowed: true,
  rateLimits: okSnapshot(),
  rateLimitsByLimitId: { codex: okSnapshot(), codex_other: okSnapshot({ limitId: "codex_other" }) },
});

Deno.test("a limit update for another bucket that reaches 100% stops the job; one for the main bucket too", async () => {
  for (const limitId of ["codex_other", "codex"]) {
    const t = setup({
      ...turn((s) => s.notify("account/rateLimits/updated", { rateLimits: { limitId, primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: null } } })),
      "account/rateLimits/read": TWO_BUCKETS,
    });
    await assertRejects(() => t.run(), BillingGuardError, undefined, limitId);
    assert(t.fake.methods().includes("turn/interrupt"), limitId);
  }
});

Deno.test("an account/updated with a workspace plan before the account/read reply applies the workspace rules", async () => {
  const t = setup({
    ...COMPLETES,
    "account/read": (_params, s) => {
      s.notify("account/updated", { authMode: "chatgpt", planType: "team", reason: null });
      return { account: { type: "chatgpt", email: null, planType: "plus", workspaceName: null }, userId: null, requiresOpenaiAuth: true };
    },
    "account/rateLimits/read": () => ({ ordinaryUsageAllowed: true, rateLimits: okSnapshot({ credits: null }), rateLimitsByLimitId: null }),
  });
  const err = await assertRejects(() => t.run(), BillingGuardError);
  assert(err.message.includes("워크스페이스") && err.message.includes("team"), err.message);
  assertEquals(t.fake.methods(), BEFORE_THREAD);
});

Deno.test("token usage notifications report the last model call's total tokens as the context size", async () => {
  const usage: number[] = [];
  const breakdown = (totalTokens: number) => ({
    totalTokens,
    inputTokens: totalTokens - 10,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 10,
    reasoningOutputTokens: 0,
  });
  const t = setup(turn((s) => {
    s.notify("thread/tokenUsage/updated", { threadId: "thr-new", turnId: "turn-1", tokenUsage: { total: breakdown(50_000), last: breakdown(30_000), modelContextWindow: null } });
    s.notify("thread/tokenUsage/updated", { threadId: "thr-new", turnId: "turn-1", tokenUsage: { total: breakdown(90_000), last: breakdown(40_000), modelContextWindow: null } });
    s.notify("thread/tokenUsage/updated", { threadId: "thr-new", turnId: "turn-1", tokenUsage: { broken: true } });
    s.send(turnCompleted("completed"));
  }), { onUsage: (u) => void usage.push(u.contextTokens) });
  await t.run();
  assertEquals(usage, [30_000, 40_000]);
});

Deno.test("a job without a usage callback ignores token usage notifications", async () => {
  const t = setup(turn((s) => {
    s.notify("thread/tokenUsage/updated", { threadId: "thr-new", turnId: "turn-1", tokenUsage: { last: { totalTokens: 5 } } });
    s.send(turnCompleted("completed"));
  }));
  assertEquals(await t.run(), { sessionId: "thr-new" });
});
