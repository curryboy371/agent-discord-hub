// backends/codex/backend.ts
// The Codex backend: OpenAI's Codex CLI driven through `codex app-server`, on a ChatGPT login only.
import { withManagerRouting } from "../../manager/routing-prompt.ts";
import type { ManagerMcpHost } from "../../manager/mcp-http.ts";
import {
  CODEX_BACKEND_ID,
  CODEX_FALLBACK_EFFORT_LEVELS,
  CODEX_MODEL_HINT,
  isCodexModelId,
} from "./rules.ts";
import type { AgentBackend } from "../types.ts";
import { type AppServerProcess, CODEX_BILLING_ENV_KEYS, childEnv, spawnAppServer } from "./process.ts";
import type { ModelListResponse } from "./protocol.ts";
import { RpcConnection, RpcError } from "./rpc.ts";
import { CodexResumeError, endAppServer, INITIALIZE_PARAMS, runCodexTurn, STOP_GRACE_MS } from "./turn.ts";

/** The Codex CLI version this backend was written and tested against. */
export const TESTED_CODEX_VERSION = "0.180.0";

/** The line `codex login status` prints for a ChatGPT login (stdout or stderr). */
export const CHATGPT_LOGIN_LINE = "Logged in using ChatGPT";

// What Codex is told about running inside Discord.
export const CODEX_DISCORD_CONTEXT = [
  "You are running inside a Discord bot, not an interactive terminal.",
  "The user reaches you only through Discord messages: they cannot open a terminal, see your terminal UI or type slash commands.",
  "Each Discord message starts a new Codex process that resumes this thread,",
  "so changes to AGENTS.md or other project files take effect from the user's next message with no restart.",
  "Never tell the user to restart Codex, run `codex` or `codex resume`, or type slash commands.",
  "Commands run in a sandbox that can write only inside the project folder and /tmp and has no network access;",
  "when you need more, request approval: the user answers with a button in Discord.",
].join(" ");

const MODEL_LIST_TIMEOUT_MS = 20_000;
const MODEL_LIST_MAX_PAGES = 10;

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface CodexBackendOptions {
  /** CODEX_PATH. */
  codexPath: string;
  defaultModel?: string;
  defaultEffort?: string;
  /** The local MCP server for manager channels. */
  managerHost?: ManagerMcpHost;
  /** Runs `codex <args>` (tests pass a fake). */
  runCli?: (args: string[]) => Promise<CliResult>;
  /** Starts an app-server (tests pass a fake). */
  start?: (extraEnv: Record<string, string>) => AppServerProcess;
  /** The environment the Codex processes start from (before childEnv). Default: the bot's. */
  baseEnv?: Record<string, string>;
  log?: Pick<Console, "log" | "warn">;
}

export interface ModelCatalog {
  models: string[];
  efforts: string[];
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** True when `codex login status` reported a ChatGPT login. */
export function isChatgptLogin(result: CliResult): boolean {
  return result.code === 0 &&
    `${result.stdout}\n${result.stderr}`.split("\n").some((line) => line.trim() === CHATGPT_LOGIN_LINE);
}

/** The last line of CLI output that is not a WARNING line, for messages. */
function lastLine(result: CliResult): string {
  const lines = `${result.stdout}\n${result.stderr}`.split("\n").map((l) => l.trim())
    .filter((l) => l && !l.startsWith("WARNING:"));
  return lines.at(-1) ?? `exit code ${result.code}`;
}

/** Model IDs and the union of their effort levels; null when the list has no usable model. */
export function parseModelList(pages: unknown[]): ModelCatalog | null {
  const models: string[] = [];
  const efforts = new Set<string>();
  for (const page of pages) {
    const data = (page as { data?: unknown } | null)?.data;
    if (!Array.isArray(data)) return null;
    for (const m of data) {
      if (typeof m?.id !== "string" || !isCodexModelId(m.id) || m.hidden === true) continue;
      models.push(m.id);
      for (const e of Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts : []) {
        if (typeof e?.reasoningEffort === "string") efforts.add(e.reasoningEffort);
      }
    }
  }
  return models.length > 0 ? { models, efforts: [...efforts] } : null;
}

async function readModelPages(start: (extraEnv: Record<string, string>) => AppServerProcess): Promise<unknown[]> {
  const proc = start({});
  const rpc = new RpcConnection(proc.stdout, proc.stdin, {
    onNotification: () => {},
    onRequest: (method) => Promise.reject(new RpcError(-32601, `unsupported request: ${method}`)),
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const read = (async () => {
      await rpc.request("initialize", INITIALIZE_PARAMS);
      await rpc.notify("initialized");
      const pages: unknown[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < MODEL_LIST_MAX_PAGES; i++) {
        const page: ModelListResponse = await rpc.request<ModelListResponse>("model/list", cursor ? { cursor } : {});
        pages.push(page);
        cursor = page?.nextCursor ?? null;
        if (!cursor) break;
      }
      return pages;
    })();
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no model list within ${MODEL_LIST_TIMEOUT_MS / 1000}s`)), MODEL_LIST_TIMEOUT_MS);
    });
    // a process that ends before the list is read (its output may stay open: a grandchild can hold it)
    const exited = proc.exited.then((exit): never => {
      throw new Error(`the app-server ended before the model list was read (exit code ${exit.code})`);
    });
    return await Promise.race([read, timeout, exited]);
  } finally {
    clearTimeout(timer);
    await endAppServer(rpc, proc, STOP_GRACE_MS);
  }
}

async function defaultRunCli(codexPath: string, baseEnv: Record<string, string>, args: string[]): Promise<CliResult> {
  try {
    const out = await new Deno.Command(codexPath, {
      args,
      env: childEnv(baseEnv),
      clearEnv: true,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
    const decoder = new TextDecoder();
    return { code: out.code, stdout: decoder.decode(out.stdout), stderr: decoder.decode(out.stderr) };
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) throw new Error(`Codex CLI not found: ${codexPath} (set CODEX_PATH)`);
    throw new Error(`cannot run ${codexPath}: ${errorMessage(err)}`);
  }
}

export function createCodexBackend(opts: CodexBackendOptions): AgentBackend {
  const log = opts.log ?? console;
  const baseEnv = () => opts.baseEnv ?? Deno.env.toObject();
  const runCli = opts.runCli ?? ((args: string[]) => defaultRunCli(opts.codexPath, baseEnv(), args));
  const start = opts.start ??
    ((extraEnv: Record<string, string>) => spawnAppServer({ codexPath: opts.codexPath, baseEnv: baseEnv(), extraEnv }));
  let catalog: ModelCatalog | null = null;

  const loadCatalog = async () => {
    try {
      catalog = parseModelList(await readModelPages(start));
      if (!catalog) log.warn("[codex] the model list is empty; any model ID is accepted and Codex checks it at run time");
    } catch (err) {
      log.warn(`[codex] could not read the model list (${errorMessage(err)}); any model ID is accepted and Codex checks it at run time`);
    }
    if (catalog && opts.defaultModel && !catalog.models.includes(opts.defaultModel)) {
      log.warn(`[codex] CODEX_MODEL ${opts.defaultModel} is not in the model list (${catalog.models.join(", ")})`);
    }
    if (catalog && opts.defaultEffort && !catalog.efforts.includes(opts.defaultEffort)) {
      log.warn(`[codex] CODEX_EFFORT ${opts.defaultEffort} is not offered by any model (${catalog.efforts.join(", ")})`);
    }
  };

  return {
    id: CODEX_BACKEND_ID,
    label: "Codex",
    get effortLevels(): readonly string[] {
      return catalog?.efforts ?? CODEX_FALLBACK_EFFORT_LEVELS;
    },
    get modelHint(): string {
      return catalog ? catalog.models.join(", ") : CODEX_MODEL_HINT;
    },
    ...(opts.defaultModel && { defaultModel: opts.defaultModel }),
    ...(opts.defaultEffort && { defaultEffort: opts.defaultEffort }),
    isValidModel: (value) => (catalog ? catalog.models.includes(value) : isCodexModelId(value)),
    preflight: async (env) => {
      const problems: string[] = [];
      const billed = CODEX_BILLING_ENV_KEYS.filter((key) => env[key]?.trim());
      if (billed.length > 0) {
        problems.push(`per-use billing env is set (${billed.join(", ")}); Codex runs on the ChatGPT subscription login only`);
      }
      let version: CliResult;
      try {
        version = await runCli(["--version"]);
      } catch (err) {
        return [...problems, errorMessage(err)];
      }
      if (version.code !== 0) return [...problems, `${opts.codexPath} --version failed: ${lastLine(version)}`];
      const found = /codex-cli\s+(\S+)/.exec(version.stdout)?.[1];
      if (found !== TESTED_CODEX_VERSION) {
        log.warn(`[codex] Codex CLI ${found ?? "(unknown version)"} found; this bot was tested with ${TESTED_CODEX_VERSION}`);
      }
      let status: CliResult;
      try {
        status = await runCli(["login", "status"]);
      } catch (err) {
        return [...problems, errorMessage(err)];
      }
      if (!isChatgptLogin(status)) {
        problems.push(`not logged in with a ChatGPT account (codex login status: ${lastLine(status)}); run \`codex login\` on the bot host`);
      }
      if (problems.length === 0) await loadCatalog();
      return problems;
    },
    isResumeFailure: (err) => err instanceof CodexResumeError,
    run: (request) =>
      runCodexTurn(request, {
        start,
        developerInstructions: withManagerRouting(CODEX_DISCORD_CONTEXT, request.managerTools !== undefined),
        managerHost: opts.managerHost,
        log,
      }),
  };
}
