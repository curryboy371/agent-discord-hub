// tests/codex-real.test.ts
// Runs against a real Codex CLI 0.180.0, without an account. Skipped unless CODEX_TEST_BIN is set:
//   CODEX_TEST_BIN=/path/to/codex deno test --allow-all tests/codex-real.test.ts
// The binary is not a dependency of the repo. Every test gives Codex its own new, empty CODEX_HOME
// (removed afterwards), whatever the caller's environment holds, so a logged-in home is never used.
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { BillingGuardError } from "../backends/errors.ts";
import { createCodexBackend } from "../backends/codex/backend.ts";
import { configStopReason } from "../backends/codex/billing.ts";
import { type AppServerProcess, spawnAppServer } from "../backends/codex/process.ts";
import { RpcConnection } from "../backends/codex/rpc.ts";
import { INITIALIZE_PARAMS, MANAGER_TOKEN_ENV, threadSettings } from "../backends/codex/turn.ts";
import type { RunRequest } from "../backends/types.ts";
import type { ManagerContext } from "../manager/actions.ts";
import { startManagerMcpHost } from "../manager/mcp-http.ts";

const BIN = Deno.env.get("CODEX_TEST_BIN");
const ignore = !BIN;

// deno-lint-ignore no-explicit-any
type Json = any;

/** The caller's environment with CODEX_HOME replaced by `home`. */
function envWith(home: string): Record<string, string> {
  return { ...Deno.env.toObject(), CODEX_HOME: home };
}

/** Runs `fn` with a new, empty CODEX_HOME that is removed afterwards. */
async function withHome(fn: (home: string) => Promise<void>): Promise<void> {
  const home = await Deno.makeTempDir({ prefix: "codex-real-home-" });
  try {
    await fn(home);
  } finally {
    await Deno.remove(home, { recursive: true });
  }
}

/** One app-server on CODEX_HOME `home` with a connection; `notes` collects notifications. */
function open(home: string, extraEnv: Record<string, string> = {}) {
  const proc = spawnAppServer({ codexPath: BIN!, baseEnv: envWith(home), extraEnv });
  const notes: { method: string; params: Json }[] = [];
  const rpc = new RpcConnection(proc.stdout, proc.stdin, {
    onNotification: (method, params) => void notes.push({ method, params }),
    onRequest: (method) => Promise.reject(new Error(`unexpected server request ${method}`)),
  });
  const close = async () => {
    await rpc.close();
    await proc.stop(2000);
    await rpc.closed;
    return await proc.exited;
  };
  return { proc, rpc, notes, close };
}

async function handshake(rpc: RpcConnection): Promise<void> {
  await rpc.request("initialize", INITIALIZE_PARAMS);
  await rpc.notify("initialized");
}

Deno.test({ name: "real codex: handshake, account/read without a login, model/list, clean exit", ignore }, () =>
  withHome(async (home) => {
    const c = open(home);
    try {
      await handshake(c.rpc);
      const account: Json = await c.rpc.request("account/read", { refreshToken: false });
      assertEquals([account.account, account.requiresOpenaiAuth], [null, true]);
      const models: Json = await c.rpc.request("model/list", {});
      assert(models.data.length > 0);
      assert(models.data.every((m: Json) => typeof m.id === "string" && Array.isArray(m.supportedReasoningEfforts)));
    } finally {
      assertEquals(await c.close(), { code: 0, signal: null });
    }
  }));

Deno.test({ name: "real codex: preflight refuses a logged-out CLI", ignore }, () =>
  withHome(async (home) => {
    const backend = createCodexBackend({ codexPath: BIN!, baseEnv: envWith(home), log: { log: () => {}, warn: () => {} } });
    const problems = await backend.preflight({});
    assertEquals(problems.length, 1);
    assert(problems[0].startsWith("not logged in with a ChatGPT account (codex login status: Not logged in)"), problems[0]);
  }));

/** A config.toml that selects a per-use API provider by default. */
const BILLED_PROVIDER_CONFIG = [
  'model_provider = "billed"',
  "",
  "[model_providers.billed]",
  'name = "Billed"',
  'base_url = "http://127.0.0.1:9/v1"',
  'env_key = "BILLED_TEST_API_KEY"',
  'wire_api = "responses"',
  "",
].join("\n");

Deno.test({ name: "real codex: the thread settings override a billed model_provider from config.toml", ignore }, () =>
  withHome(async (home) => {
    await Deno.writeTextFile(`${home}/config.toml`, BILLED_PROVIDER_CONFIG);
    const workDir = await Deno.makeTempDir({ prefix: "codex-real-" });
    const c = open(home);
    try {
      await handshake(c.rpc);
      const account: Json = await c.rpc.request("account/read", { refreshToken: false });
      assertEquals(account.requiresOpenaiAuth, false);
      const { modelProvider: _, ...withoutProvider } = threadSettings(workDir, "x");
      const plain: Json = await c.rpc.request("thread/start", withoutProvider);
      assertEquals(plain.modelProvider, "billed");
      const res: Json = await c.rpc.request("thread/start", threadSettings(workDir, "x"));
      assertEquals(res.modelProvider, "openai");
    } finally {
      await c.close();
      await Deno.remove(workDir, { recursive: true });
    }
  }));

Deno.test({ name: "real codex: a job on a billed model_provider stops with BillingGuardError", ignore }, () =>
  withHome(async (home) => {
    await Deno.writeTextFile(`${home}/config.toml`, BILLED_PROVIDER_CONFIG);
    const backend = createCodexBackend({ codexPath: BIN!, baseEnv: envWith(home), log: { log: () => {}, warn: () => {} } });
    const workDir = await Deno.makeTempDir({ prefix: "codex-real-" });
    try {
      const err = await assertRejects(() => backend.run(jobRequest(workDir)), BillingGuardError);
      assert(err.message.includes("모델 제공자"), err.message);
    } finally {
      await Deno.remove(workDir, { recursive: true });
    }
  }));

function jobRequest(workDir: string): RunRequest {
  return {
    channelId: "c1",
    workDir,
    prompt: "hi",
    controller: new AbortController(),
    timeoutMs: 60_000,
    onSessionId: () => {},
    onMessages: () => {},
    onQuestion: () => Promise.resolve({}),
    onPermissionRequest: () => Promise.resolve(false),
  };
}

Deno.test({ name: "real codex: a job without a login fails at once with the login message", ignore }, () =>
  withHome(async (home) => {
    const backend = createCodexBackend({ codexPath: BIN!, baseEnv: envWith(home), log: { log: () => {}, warn: () => {} } });
    const workDir = await Deno.makeTempDir({ prefix: "codex-real-" });
    try {
      const startedAt = Date.now();
      const err = await assertRejects(() => backend.run(jobRequest(workDir)), Error);
      assert(err.message.includes("codex login"), err.message);
      assert(Date.now() - startedAt < 10_000, "must not wait for the 401 retries");
    } finally {
      await Deno.remove(workDir, { recursive: true });
    }
  }));

Deno.test({ name: "real codex: thread/start with the bot's settings reads CLAUDE.md as the project doc", ignore }, () =>
  withHome(async (home) => {
    const workDir = await Deno.makeTempDir({ prefix: "codex-real-" });
    await Deno.writeTextFile(`${workDir}/CLAUDE.md`, "# test project\n");
    const c = open(home);
    try {
      await handshake(c.rpc);
      const res: Json = await c.rpc.request("thread/start", threadSettings(workDir, "Discord context"));
      assertEquals([res.approvalPolicy, res.approvalsReviewer, res.sandbox.type], ["on-request", "user", "workspaceWrite"]);
      assertEquals(res.instructionSources, [`${workDir}/CLAUDE.md`]);
      assertEquals(res.modelProvider, "openai");
    } finally {
      await c.close();
      await Deno.remove(workDir, { recursive: true });
    }
  }));

Deno.test({ name: "real codex: the manager MCP server is reached with the bearer token", ignore }, () =>
  withHome(async (home) => {
    const host = startManagerMcpHost();
    const ctx = {
      registry: { list: () => [] },
      backends: { list: () => [] },
      runner: { status: () => ({ state: "idle", queued: false }) },
    } as unknown as ManagerContext;
    const grant = host.grant(ctx);
    const workDir = await Deno.makeTempDir({ prefix: "codex-real-" });
    const c = open(home, { [MANAGER_TOKEN_ENV]: grant.token });
    try {
      await handshake(c.rpc);
      const res: Json = await c.rpc.request("thread/start", threadSettings(workDir, "Discord context", grant));
      const threadId = res.thread.id;
      const settled = () =>
        c.notes.find((n) => n.method === "mcpServer/startupStatus/updated" && n.params.name === "bot-manager" && n.params.status !== "starting");
      for (let i = 0; i < 100 && !settled(); i++) await new Promise((r) => setTimeout(r, 100));
      assertEquals(settled()?.params.status, "ready");
      const list: Json = await c.rpc.request("mcpServerStatus/list", { threadId, detail: "toolsAndAuthOnly" });
      const server = list.data.find((s: Json) => s.name === "bot-manager");
      assertEquals([server.authStatus, server.httpUrl], ["bearerToken", grant.url]);
      assertEquals(Object.keys(server.tools).sort(), [
        "add_schedule",
        "dispatch_task",
        "list_channels",
        "list_schedules",
        "register_channel",
        "remove_schedule",
        "set_channel_config",
        "stop_channel",
        "unregister_channel",
      ]);
    } finally {
      await c.close();
      grant.release();
      await host.close();
      await Deno.remove(workDir, { recursive: true });
    }
  }));

Deno.test({ name: "real codex: an invalid per-server approval mode fails thread/start", ignore }, () =>
  withHome(async (home) => {
    const workDir = await Deno.makeTempDir({ prefix: "codex-real-" });
    const c = open(home);
    try {
      await handshake(c.rpc);
      const settings = threadSettings(workDir, "x", { url: "http://127.0.0.1:1/mcp" });
      (settings.config.mcp_servers as Json)["bot-manager"].default_tools_approval_mode = "never";
      const err = await assertRejects(() => c.rpc.request("thread/start", settings), Error);
      assert(err.message.includes("expected one of `auto`, `prompt`, `writes`, `approve`"), err.message);
    } finally {
      await c.close();
      await Deno.remove(workDir, { recursive: true });
    }
  }));

// --- openai_base_url (final review B) ---

const BASE_URL_CONFIG = 'openai_base_url = "http://127.0.0.1:9/v1"\n';

Deno.test({ name: "real codex: config/read reports an openai_base_url from CODEX_HOME's config.toml, and null without one", ignore }, () =>
  withHome(async (home) => {
    const workDir = await Deno.makeTempDir({ prefix: "codex-real-" });
    const c = open(home);
    try {
      await handshake(c.rpc);
      const clean: Json = await c.rpc.request("config/read", { cwd: workDir });
      assertEquals(clean.config.openai_base_url, null);
      assertEquals(configStopReason(clean), null);
    } finally {
      await c.close();
    }
    await Deno.writeTextFile(`${home}/config.toml`, BASE_URL_CONFIG);
    const d = open(home);
    try {
      await handshake(d.rpc);
      const set: Json = await d.rpc.request("config/read", { cwd: workDir });
      assertEquals(set.config.openai_base_url, "http://127.0.0.1:9/v1");
      assertEquals(configStopReason(set)?.kind, "billing");
    } finally {
      await d.close();
      await Deno.remove(workDir, { recursive: true });
    }
  }));

Deno.test({ name: "real codex: a project-level openai_base_url is ignored by Codex and config/read with cwd reports null", ignore }, () =>
  withHome(async (home) => {
    const workDir = await Deno.makeTempDir({ prefix: "codex-real-" });
    await Deno.mkdir(`${workDir}/.codex`);
    await Deno.writeTextFile(`${workDir}/.codex/config.toml`, BASE_URL_CONFIG);
    // trusted, so the project layer is loaded at all
    await Deno.writeTextFile(`${home}/config.toml`, `[projects."${workDir}"]\ntrust_level = "trusted"\n`);
    const c = open(home);
    try {
      await handshake(c.rpc);
      const res: Json = await c.rpc.request("config/read", { cwd: workDir, includeLayers: true });
      const project = res.layers.find((l: Json) => l.name?.type === "project");
      assert(project, JSON.stringify(res.layers));
      assertEquals("openai_base_url" in project.config, false, "the project layer drops the key");
      assertEquals(res.config.openai_base_url, null);
      // Codex says so when it loads the project for a thread
      await c.rpc.request("thread/start", threadSettings(workDir, "x"));
      const warned = () =>
        c.notes.some((n) => n.method === "configWarning" && String(n.params?.summary).includes("unsupported project-local config keys") &&
          String(n.params?.summary).includes("openai_base_url"));
      for (let i = 0; i < 50 && !warned(); i++) await new Promise((r) => setTimeout(r, 100));
      assert(warned(), JSON.stringify(c.notes.map((n) => n.method)));
    } finally {
      await c.close();
      await Deno.remove(workDir, { recursive: true });
    }
  }));

/**
 * The real app-server with `account/read` and `account/rateLimits/read` answered by the test as a
 * logged-in Plus account with usage left (no login is ever used: CODEX_HOME holds only config.toml).
 * Every other message goes to the real server; `methods` lists what reached it.
 */
function withStubbedAccount(proc: AppServerProcess): { proc: AppServerProcess; methods: string[] } {
  const methods: string[] = [];
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const stubs: Record<string, Json> = {
    "account/read": { account: { type: "chatgpt", email: null, planType: "plus", workspaceName: null }, userId: null, requiresOpenaiAuth: true },
    "account/rateLimits/read": {
      ordinaryUsageAllowed: true,
      rateLimits: {
        limitId: "codex",
        primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: null },
        secondary: null,
        credits: { hasCredits: false, unlimited: false, balance: "0" },
        spendControlReached: false,
        planType: "plus",
        rateLimitReachedType: null,
      },
      rateLimitsByLimitId: null,
    },
  };
  let out!: ReadableStreamDefaultController<Uint8Array>;
  const realReader = proc.stdout.getReader();
  const stdout = new ReadableStream<Uint8Array>({
    start: (controller) => {
      out = controller;
      void (async () => {
        // whole lines only, so a stubbed reply never lands inside a line of the real server
        let buffer = "";
        try {
          for (;;) {
            const { value, done } = await realReader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const cut = buffer.lastIndexOf("\n");
            if (cut >= 0) {
              controller.enqueue(encoder.encode(buffer.slice(0, cut + 1)));
              buffer = buffer.slice(cut + 1);
            }
          }
          controller.close();
        } catch {
          // cancelled
        }
      })();
    },
    cancel: () => realReader.cancel(),
  });
  const realWriter = proc.stdin.getWriter();
  let pending = "";
  const stdin = new WritableStream<Uint8Array>({
    write: async (chunk) => {
      pending += decoder.decode(chunk, { stream: true });
      let newline: number;
      while ((newline = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        const message = JSON.parse(line);
        if (typeof message.method === "string" && message.method in stubs) {
          out.enqueue(encoder.encode(`${JSON.stringify({ id: message.id, result: stubs[message.method] })}\n`));
          continue;
        }
        if (typeof message.method === "string") methods.push(message.method);
        await realWriter.write(encoder.encode(`${line}\n`));
      }
    },
    close: () => realWriter.close(),
    abort: (reason) => realWriter.abort(reason),
  });
  return { proc: { ...proc, stdin, stdout, exited: proc.exited, stderrTail: () => proc.stderrTail(), stop: (ms) => proc.stop(ms) }, methods };
}

Deno.test({ name: "real codex: a job with openai_base_url in config.toml stops at the billing check and starts no thread", ignore }, () =>
  withHome(async (home) => {
    await Deno.writeTextFile(`${home}/config.toml`, BASE_URL_CONFIG);
    const workDir = await Deno.makeTempDir({ prefix: "codex-real-" });
    const sent: string[][] = [];
    const backend = createCodexBackend({
      codexPath: BIN!,
      log: { log: () => {}, warn: () => {} },
      start: (extraEnv) => {
        const stubbed = withStubbedAccount(spawnAppServer({ codexPath: BIN!, baseEnv: envWith(home), extraEnv }));
        sent.push(stubbed.methods);
        return stubbed.proc;
      },
    });
    try {
      const err = await assertRejects(() => backend.run(jobRequest(workDir)), BillingGuardError);
      assert(err.message.includes("openai_base_url"), err.message);
      assertEquals(sent, [["initialize", "initialized", "config/read"]]);
    } finally {
      await Deno.remove(workDir, { recursive: true });
    }
  }));
