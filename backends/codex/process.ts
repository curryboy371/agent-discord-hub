// backends/codex/process.ts
// Starts and stops one `codex app-server` process and exposes its streams.

/** Env vars that would let Codex bill per use. They never reach a Codex process (preflight names them). */
export const CODEX_BILLING_ENV_KEYS = ["OPENAI_API_KEY", "CODEX_API_KEY"] as const;

/** Variables with these prefixes never reach a Codex process (API keys, endpoints, provider settings). */
export const CHILD_ENV_DROPPED_PREFIXES = ["OPENAI_", "AZURE_OPENAI_", "ANTHROPIC_", "CODEX_"] as const;
/** Dropped by name. */
export const CHILD_ENV_DROPPED_KEYS = ["DISCORD_TOKEN"] as const;
/** Kept although it matches a dropped prefix: where Codex keeps its login and settings. */
export const CHILD_ENV_KEPT_KEYS = ["CODEX_HOME"] as const;

export interface AppServerExit {
  code: number;
  signal: string | null;
}

export interface AppServerProcess {
  /** The app-server's stdin. */
  readonly stdin: WritableStream<Uint8Array>;
  /** The app-server's stdout. */
  readonly stdout: ReadableStream<Uint8Array>;
  /** Resolves once the process has ended. */
  readonly exited: Promise<AppServerExit>;
  /** The last lines of stderr, without ANSI colour codes. */
  stderrTail(): string;
  /**
   * Waits up to graceMs for the process to end by itself, then sends SIGTERM, and SIGKILL when it is
   * still alive KILL_AFTER_TERM_MS later; resolves once it has ended and stderr is read (or cut off
   * STDERR_WAIT_MS after the exit, when another process still holds the pipe).
   */
  stop(graceMs: number): Promise<void>;
}

export interface SpawnOptions {
  codexPath: string;
  /** The bot's environment. Keys that could bill or leak are removed before the child sees it (childEnv). */
  baseEnv: Record<string, string>;
  /** Added to the child's environment (e.g. the manager MCP token). */
  extraEnv?: Record<string, string>;
}

/** SIGKILL this long after an ignored SIGTERM. */
export const KILL_AFTER_TERM_MS = 3000;
/** How long stop() reads stderr after the exit (a grandchild may hold the pipe open). */
export const STDERR_WAIT_MS = 500;
const STDERR_TAIL_LINES = 20;
const STDERR_TAIL_CHARS = 1500;
// deno-lint-ignore no-control-regex
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;

function droppedFromChild(key: string): boolean {
  if ((CHILD_ENV_KEPT_KEYS as readonly string[]).includes(key)) return false;
  return (CHILD_ENV_DROPPED_KEYS as readonly string[]).includes(key) || CHILD_ENV_DROPPED_PREFIXES.some((p) => key.startsWith(p));
}

/**
 * The child's environment: the bot's plus `extra`, without the Discord token and without any OpenAI,
 * Azure OpenAI, Anthropic or Codex variable except CODEX_HOME. Everything else (PATH, HOME, SSH, git)
 * stays, since the agent's tools need it.
 */
export function childEnv(base: Record<string, string>, extra: Record<string, string> = {}): Record<string, string> {
  const env = { ...base, ...extra };
  for (const key of Object.keys(env)) if (droppedFromChild(key)) delete env[key];
  return env;
}

/** Starts `codex app-server --forced-login-method chatgpt`. Throws when the executable cannot be started. */
export function spawnAppServer(opts: SpawnOptions): AppServerProcess {
  let child: Deno.ChildProcess;
  try {
    child = new Deno.Command(opts.codexPath, {
      args: ["app-server", "--forced-login-method", "chatgpt"],
      env: childEnv(opts.baseEnv, opts.extraEnv),
      clearEnv: true,
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) throw new Error(`Codex CLI not found: ${opts.codexPath} (set CODEX_PATH)`);
    throw err;
  }

  const tail: string[] = [];
  const stderrReader = child.stderr.pipeThrough(new TextDecoderStream()).getReader();
  const stderrDone = (async () => {
    let partial = "";
    for (;;) {
      const { value, done } = await stderrReader.read();
      if (done) break;
      const parts = (partial + value).split("\n");
      partial = parts.pop() ?? "";
      for (const line of parts) pushLine(line);
    }
    if (partial) pushLine(partial);
  })().catch(() => {});
  function pushLine(line: string): void {
    const clean = line.replace(ANSI, "").trimEnd();
    if (!clean) return;
    tail.push(clean);
    if (tail.length > STDERR_TAIL_LINES) tail.shift();
  }

  const exited = child.status.then((s) => ({ code: s.code, signal: s.signal ?? null }));
  let ended = false;
  void exited.then(() => (ended = true));

  return {
    stdin: child.stdin,
    stdout: child.stdout,
    exited,
    stderrTail: () => {
      const text = tail.join("\n");
      return text.length <= STDERR_TAIL_CHARS ? text : `…${text.slice(-STDERR_TAIL_CHARS)}`;
    },
    stop: async (graceMs) => {
      const kill = (signal: Deno.Signal) => {
        try {
          child.kill(signal);
        } catch {
          // already gone
        }
      };
      let termTimer: ReturnType<typeof setTimeout> | undefined;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      if (!ended) {
        termTimer = setTimeout(() => {
          kill("SIGTERM");
          killTimer = setTimeout(() => kill("SIGKILL"), KILL_AFTER_TERM_MS);
        }, graceMs);
      }
      await exited;
      clearTimeout(termTimer);
      clearTimeout(killTimer);
      let stderrTimer: ReturnType<typeof setTimeout> | undefined;
      const cutOff = new Promise<"cut">((resolve) => (stderrTimer = setTimeout(() => resolve("cut"), STDERR_WAIT_MS)));
      const outcome = await Promise.race([stderrDone, cutOff]);
      clearTimeout(stderrTimer);
      if (outcome === "cut") {
        // another process still holds the pipe: stop reading it so no read stays pending
        await stderrReader.cancel().catch(() => {});
        await stderrDone;
      }
    },
  };
}
