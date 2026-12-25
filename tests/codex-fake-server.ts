// tests/codex-fake-server.ts
// An in-memory Codex app-server for tests: two streams, scripted replies, no process.
import { type AppServerExit, type AppServerProcess, spawnAppServer } from "../backends/codex/process.ts";
import type { RateLimitSnapshot } from "../backends/codex/protocol.ts";

// deno-lint-ignore no-explicit-any
export type Json = any;

export interface WireMessage {
  id?: string | number;
  method?: string;
  params?: Json;
  result?: Json;
  error?: { code: number; message: string };
}

/** Throw from a handler to send an error reply. */
export class FakeRpcError extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

/** Return from a handler to send no reply at all. */
export const NO_REPLY = Symbol("no reply");

export type Handler = (params: Json, server: FakeAppServer) => unknown;

export function okSnapshot(overrides: Partial<RateLimitSnapshot> = {}): RateLimitSnapshot {
  return {
    limitId: "codex",
    primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1_800_000_000 },
    secondary: { usedPercent: 20, windowDurationMins: 10080, resetsAt: 1_800_500_000 },
    credits: { hasCredits: false, unlimited: false, balance: "0" },
    spendControlReached: false,
    planType: "plus",
    rateLimitReachedType: null,
    ...overrides,
  };
}

/** A `thread/start` or `thread/resume` reply (the part the bot reads). */
export function threadReply(id: string, modelProvider: unknown = "openai"): Json {
  return { thread: { id }, model: "gpt-6.2-sol", modelProvider };
}

/** A `config/read` reply (the part the bot reads) with this `openai_base_url`. */
export function configReply(openaiBaseUrl: unknown): Json {
  return { config: { model_provider: null, openai_base_url: openaiBaseUrl }, origins: {}, layers: null };
}

/** Replies of a logged-in ChatGPT Plus account with usage left, a new thread "thr-new" and turn "turn-1". */
export function defaultHandlers(): Record<string, Handler> {
  return {
    initialize: () => ({ userAgent: "fake/0.180.0", codexHome: "/tmp/fake", platformFamily: "unix", platformOs: "linux" }),
    "account/read": () => ({
      account: { type: "chatgpt", email: null, planType: "plus", workspaceName: null },
      userId: null,
      requiresOpenaiAuth: true,
    }),
    "account/rateLimits/read": () => ({ ordinaryUsageAllowed: true, rateLimits: okSnapshot(), rateLimitsByLimitId: null }),
    "config/read": () => configReply(null),
    "thread/start": () => threadReply("thr-new"),
    "thread/resume": (params) => threadReply(params.threadId),
    "turn/start": () => ({ turn: { id: "turn-1", status: "inProgress", error: null } }),
    "turn/interrupt": () => ({}),
  };
}

export function turnCompleted(
  status: "completed" | "failed" | "interrupted",
  message?: string,
  codexErrorInfo: Json = null,
): WireMessage {
  return {
    method: "turn/completed",
    params: {
      threadId: "thr-new",
      turn: { id: "turn-1", status, error: message ? { message, codexErrorInfo, additionalDetails: null } : null },
    },
  };
}

/**
 * A real child process standing in for the app-server: it leaves a grandchild that holds its stdout
 * open and exits at once, so stdout never ends while the grandchild lives. `cleanup` kills the
 * grandchild and removes the script.
 */
export async function strayGrandchildServer(): Promise<{ start: () => AppServerProcess; cleanup: () => Promise<void> }> {
  const dir = await Deno.makeTempDir({ prefix: "codex-stray-" });
  const script = `${dir}/fake-codex`;
  await Deno.writeTextFile(script, `#!/bin/sh\nsleep 20 </dev/null 2>/dev/null &\necho $! > ${dir}/pid\nexit 0\n`);
  await Deno.chmod(script, 0o755);
  return {
    start: () => spawnAppServer({ codexPath: script, baseEnv: { PATH: Deno.env.get("PATH") ?? "" } }),
    cleanup: async () => {
      const pid = Number((await Deno.readTextFile(`${dir}/pid`).catch(() => "")).trim());
      if (pid > 0) {
        try {
          Deno.kill(pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
      await Deno.remove(dir, { recursive: true });
    },
  };
}

/** `promise`'s value, or "hung" when it has not settled after `ms` (the timer is cleared either way). */
export async function orHung<T>(promise: Promise<T>, ms: number): Promise<T | "hung"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<"hung">((resolve) => (timer = setTimeout(() => resolve("hung"), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

export class FakeAppServer implements AppServerProcess {
  /** Every message the client sent, in order. */
  readonly received: WireMessage[] = [];
  readonly stdin: WritableStream<Uint8Array>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly exited: Promise<AppServerExit>;
  /** The extra environment the fake was started with. */
  extraEnv: Record<string, string> = {};
  stderr = "";
  /** How often the client called stop(). */
  stopCalls = 0;
  private readonly handlers: Record<string, Handler>;
  private output!: ReadableStreamDefaultController<Uint8Array>;
  private resolveExit!: (exit: AppServerExit) => void;
  private ended = false;
  private nextRequestId = 1;
  private readonly waiting = new Map<string | number, (message: WireMessage) => void>();
  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder();
  private buffer = "";

  constructor(overrides: Record<string, Handler> = {}) {
    this.handlers = { ...defaultHandlers(), ...overrides };
    this.exited = new Promise((resolve) => (this.resolveExit = resolve));
    this.stdout = new ReadableStream({ start: (controller) => void (this.output = controller) });
    this.stdin = new WritableStream({
      write: (chunk) => {
        this.buffer += this.decoder.decode(chunk, { stream: true });
        let newline: number;
        while ((newline = this.buffer.indexOf("\n")) >= 0) {
          const line = this.buffer.slice(0, newline);
          this.buffer = this.buffer.slice(newline + 1);
          if (line.trim()) this.receive(JSON.parse(line));
        }
      },
      // like the real app-server: closing stdin ends the process with code 0
      close: () => this.exit(0),
    });
  }

  /** Methods the client called, in order (notifications included, replies excluded). */
  methods(): string[] {
    return this.received.filter((m) => m.method !== undefined).map((m) => m.method!);
  }

  /** The params of the first client message with this method. */
  paramsOf(method: string): Json {
    return this.received.find((m) => m.method === method)?.params;
  }

  sendLine(line: string): void {
    if (!this.ended) this.output.enqueue(this.encoder.encode(`${line}\n`));
  }

  send(message: WireMessage): void {
    this.sendLine(JSON.stringify(message));
  }

  notify(method: string, params: Json): void {
    this.send({ method, params });
  }

  /** Sends a server request; resolves with the client's reply. */
  request(method: string, params: Json): Promise<WireMessage> {
    const id = `srv-${this.nextRequestId++}`;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.send({ id, method, params });
    });
  }

  /** Runs `fn` after the current reply has been written. */
  later(fn: () => void): void {
    setTimeout(fn, 0);
  }

  /** Ends the fake process: stdout closes, `exited` resolves. */
  exit(code: number, stderr = ""): void {
    if (this.ended) return;
    this.ended = true;
    this.stderr += stderr;
    this.output.close();
    this.resolveExit({ code, signal: null });
  }

  stderrTail(): string {
    return this.stderr.trim();
  }

  async stop(_graceMs: number): Promise<void> {
    this.stopCalls++;
    await this.exited;
  }

  private receive(message: WireMessage): void {
    this.received.push(message);
    if (message.method === undefined) {
      const resolve = message.id === undefined ? undefined : this.waiting.get(message.id);
      if (resolve) {
        this.waiting.delete(message.id!);
        resolve(message);
      }
      return;
    }
    if (message.id === undefined) return;
    const handler = this.handlers[message.method];
    if (!handler) {
      this.send({ id: message.id, error: { code: -32600, message: `unknown method ${message.method}` } });
      return;
    }
    try {
      const result = handler(message.params, this);
      if (result !== NO_REPLY) this.send({ id: message.id, result });
    } catch (err) {
      if (!(err instanceof FakeRpcError)) throw err;
      this.send({ id: message.id, error: { code: err.code, message: err.message } });
    }
  }
}
