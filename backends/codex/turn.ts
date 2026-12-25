// backends/codex/turn.ts
// One job on one app-server process: handshake, account, limit and config checks, thread start or
// resume, one turn, then the process ends. Server requests go to the runner's permission and question
// callbacks; limit updates during the turn stop it.
import { MANAGER_SERVER_NAME } from "../../manager/tool-defs.ts";
import type { ManagerMcpGrant, ManagerMcpHost } from "../../manager/mcp-http.ts";
import { BillingGuardError } from "../errors.ts";
import type { AgentMessage, RunRequest } from "../types.ts";
import {
  accountPlan,
  accountStopReason,
  accountUpdateStopReason,
  configStopReason,
  describeBillingState,
  errorStopReason,
  mergeLimitUpdate,
  OPENAI_MODEL_PROVIDER,
  type Plan,
  planOf,
  rateLimitsStopReason,
  type StopReason,
  stopError,
  stricterPlan,
} from "./billing.ts";
import {
  completedItemMessages,
  contextTokensOf,
  itemOf,
  planServerRequest,
  type ServerRequestPlan,
  startedItemMessages,
  userInputResponse,
} from "./events.ts";
import type { AppServerProcess } from "./process.ts";
import type {
  GetAccountRateLimitsResponse,
  InitializeParams,
  ThreadItem,
  ThreadResponse,
  ThreadSettings,
  TurnStartParams,
  TurnStartResponse,
} from "./protocol.ts";
import { RpcClosedError, RpcConnection, RpcError, within } from "./rpc.ts";

/** Env var of the app-server that holds the manager MCP bearer token. */
export const MANAGER_TOKEN_ENV = "BOT_MANAGER_MCP_TOKEN";
/**
 * Codex's per-server `default_tools_approval_mode` for the manager tools. 0.180.0 accepts
 * auto | prompt | writes | approve; "approve" is the one that names approving without a prompt.
 */
export const MANAGER_TOOL_APPROVAL_MODE = "approve";
/** Grace between closing stdin and SIGTERM. */
export const STOP_GRACE_MS = 2000;
const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const INTERRUPT_WAIT_MS = 2000;
const MANAGER_TOOLS_WAIT_MS = 30_000;
const UNSUPPORTED_REQUEST = -32601;
/** How long closing the app-server's stdin may take before the process is stopped anyway. */
const CLOSE_WAIT_MS = 1000;
/** How long the app-server's output may stay open after the process has ended. */
const OUTPUT_END_WAIT_MS = 500;

export const INITIALIZE_PARAMS: InitializeParams = {
  clientInfo: { name: "agent-discord-hub", title: null, version: "1.0.0" },
  capabilities: { experimentalApi: true, requestAttestation: false },
};

/** `thread/resume` was refused: the stored session cannot be continued. */
export class CodexResumeError extends Error {
  override name = "CodexResumeError";
}

export interface TurnDeps {
  /** Starts an app-server with `extraEnv` added to its environment. */
  start(extraEnv: Record<string, string>): AppServerProcess;
  /** The Discord context text (thread/start `developerInstructions`). */
  developerInstructions: string;
  /** Needed when the request has manager tools. */
  managerHost?: ManagerMcpHost;
  stopGraceMs?: number;
  log?: Pick<Console, "log" | "warn">;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(err: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * Ends an app-server and its connection, bounded at every step: closing stdin (a write may hang on a
 * full pipe), stopping the process (SIGTERM, then SIGKILL) and waiting for its output to end (a
 * grandchild may hold stdout open, so reading is cut off after a short wait).
 */
export async function endAppServer(rpc: RpcConnection, proc: AppServerProcess, graceMs: number): Promise<void> {
  await within(rpc.close(), CLOSE_WAIT_MS);
  await proc.stop(graceMs);
  await within(rpc.closed, OUTPUT_END_WAIT_MS);
  rpc.abortInput();
  await rpc.closed;
}

/** `thread/start` and `thread/resume` settings. `manager` adds the manager MCP server. */
export function threadSettings(workDir: string, developerInstructions: string, manager?: { url: string }): ThreadSettings {
  const config: Record<string, unknown> = { project_doc_fallback_filenames: ["CLAUDE.md"] };
  if (manager) {
    config.mcp_servers = {
      [MANAGER_SERVER_NAME]: {
        url: manager.url,
        bearer_token_env_var: MANAGER_TOKEN_ENV,
        default_tools_approval_mode: MANAGER_TOOL_APPROVAL_MODE,
      },
    };
  }
  return {
    cwd: workDir,
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
    sandbox: "workspace-write",
    developerInstructions,
    // overrides a model_provider in CODEX_HOME's config.toml; the reply's modelProvider is checked too
    modelProvider: OPENAI_MODEL_PROVIDER,
    config,
  };
}

/** Runs one job. Resolves with the thread ID; on a stop it resolves too, on a timeout it throws. */
export async function runCodexTurn(request: RunRequest, deps: TurnDeps): Promise<{ sessionId?: string }> {
  if (request.controller.signal.aborted) return {};
  if (request.managerTools && !deps.managerHost) {
    throw new Error("매니저 도구를 제공할 로컬 MCP 서버가 없어요 (봇 시작 설정을 확인해 주세요).");
  }
  const grant = request.managerTools ? deps.managerHost!.grant(request.managerTools) : undefined;
  let proc: AppServerProcess;
  try {
    proc = deps.start(grant ? { [MANAGER_TOKEN_ENV]: grant.token } : {});
  } catch (err) {
    grant?.release();
    throw err;
  }
  const job = new CodexJob(request, deps, proc, grant);
  try {
    return await job.run();
  } finally {
    // first, so a slow process cleanup never keeps the manager token valid
    grant?.release();
    await job.dispose();
  }
}

class CodexJob {
  private readonly rpc: RpcConnection;
  private readonly outcome = deferred<{ sessionId?: string }>();
  /** Resolves when the job starts to end; waiting prompts then get their "deny" reply. */
  private readonly ending = deferred<void>();
  private readonly log: Pick<Console, "log" | "warn">;
  private readonly items = new Map<string, ThreadItem>();
  private threadId?: string;
  private turnId?: string;
  private turnDone = false;
  private stopping = false;
  /** The `account/read` result (for the billing state log line). */
  private account?: unknown;
  /** The last `account/rateLimits/read` result with every later update merged into its bucket. */
  private limits?: GetAccountRateLimitsResponse;
  /** `account/rateLimits/updated` notifications that came before the read's reply. */
  private readonly earlyLimitUpdates: unknown[] = [];
  /** The account's plan, or a stricter one seen since. */
  private plan?: Plan;
  /** Plans from `account/updated` notifications that came before the account's plan was known. */
  private readonly earlyPlans: Plan[] = [];
  private managerToolsReady = false;
  private managerToolsChanged?: () => void;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly onAbort = () => void this.stop(() => this.outcome.resolve(this.result()));

  constructor(
    private readonly request: RunRequest,
    private readonly deps: TurnDeps,
    private readonly proc: AppServerProcess,
    private readonly grant: ManagerMcpGrant | undefined,
  ) {
    this.log = deps.log ?? console;
    this.rpc = new RpcConnection(proc.stdout, proc.stdin, {
      onNotification: (method, params) => this.onNotification(method, params),
      onRequest: (method, params) => this.onRequest(method, params),
      onInvalidLine: (line) => this.log.warn(`[codex] ${request.channelId} skipped a line that is not JSON-RPC: ${line.slice(0, 200)}`),
      onHandlerError: (err, handler) => this.log.warn(`[codex] ${request.channelId} the ${handler} handler threw: ${String(err)}`),
    });
  }

  run(): Promise<{ sessionId?: string }> {
    this.request.controller.signal.addEventListener("abort", this.onAbort, { once: true });
    const timeoutMs = this.request.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : this.request.timeoutMs;
    if (timeoutMs !== null) {
      this.timer = setTimeout(() => {
        const err = new Error(`Query timed out after ${timeoutMs / 1000}s`);
        void this.stop(() => this.outcome.reject(err));
        // the abort also closes the prompts still waiting in Discord
        this.request.controller.abort();
      }, timeoutMs);
    }
    void this.proc.exited.then(async () => {
      if (this.stopping) return;
      const err = await this.exitError();
      void this.stop(() => this.outcome.reject(err));
    });
    this.drive().catch((err) => void this.stop(() => this.outcome.reject(err)));
    return this.outcome.promise;
  }

  async dispose(): Promise<void> {
    clearTimeout(this.timer);
    this.request.controller.signal.removeEventListener("abort", this.onAbort);
    this.stopping = true;
    this.ending.resolve();
    await endAppServer(this.rpc, this.proc, this.deps.stopGraceMs ?? STOP_GRACE_MS);
  }

  private result(): { sessionId?: string } {
    return this.threadId ? { sessionId: this.threadId } : {};
  }

  /**
   * Ends the job once: answers the requests still waiting, interrupts a running turn, then settles
   * the outcome. Later calls do nothing.
   */
  private async stop(settle: () => void): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    this.ending.resolve();
    // one macrotask: the waiting requests' replies are queued before the interrupt request
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (this.threadId && this.turnId && !this.turnDone) {
      await within(this.rpc.request("turn/interrupt", { threadId: this.threadId, turnId: this.turnId }), INTERRUPT_WAIT_MS);
    }
    settle();
  }

  private async exitError(): Promise<Error> {
    const exit = await this.proc.exited;
    const tail = this.proc.stderrTail();
    return new Error(`Codex app-server가 작업을 마치기 전에 종료됐어요 (exit code ${exit.code})${tail ? `:\n${tail}` : ""}`);
  }

  /** A request whose lost connection is reported as the process exit. */
  private async call<T>(method: string, params?: unknown): Promise<T> {
    try {
      return await this.rpc.request<T>(method, params);
    } catch (err) {
      if (err instanceof RpcClosedError) throw await this.exitError();
      throw err;
    }
  }

  private async drive(): Promise<void> {
    await this.call("initialize", INITIALIZE_PARAMS);
    await this.rpc.notify("initialized");

    // Account, limits and config first, so a login or billing problem is never mistaken for a lost session.
    this.account = await this.call("account/read", { refreshToken: false });
    const accountReason = accountStopReason(this.account);
    if (accountReason) throw this.billingStop(accountReason);
    // plans from account/updated notifications that came before the reply apply too (the stricter wins)
    this.plan = this.earlyPlans.splice(0).reduce(stricterPlan, accountPlan(this.account));
    let limits: GetAccountRateLimitsResponse;
    try {
      limits = await this.call<GetAccountRateLimitsResponse>("account/rateLimits/read");
    } catch (err) {
      if (err instanceof RpcError) throw this.billingStop({ kind: "billing", message: `사용량 한도를 읽지 못해 중단했어요: ${err.message}` });
      throw err;
    }
    // updates that came before the reply are newer than nothing, so they are applied, never dropped
    // (a reply that is not an object stays as it is and stops the job)
    this.limits = limits && typeof limits === "object" ? this.earlyLimitUpdates.splice(0).reduce(mergeLimitUpdate, limits) : limits;
    this.log.log(this.billingState());
    const limitReason = rateLimitsStopReason(this.limits, this.plan);
    if (limitReason) throw stopError(limitReason);
    if (this.stopping) return;

    // an openai_base_url sends the requests (and the login's tokens) to a server whose billing is unknown
    let config: unknown;
    try {
      config = await this.call("config/read", { cwd: this.request.workDir });
    } catch (err) {
      if (err instanceof RpcError) throw new BillingGuardError(`Codex 설정을 읽지 못해 중단했어요: ${err.message}`);
      throw err;
    }
    const configReason = configStopReason(config);
    if (configReason) throw stopError(configReason);
    if (this.stopping) return;

    const settings = threadSettings(this.request.workDir, this.deps.developerInstructions, this.grant);
    let thread: ThreadResponse;
    if (this.request.sessionId) {
      try {
        thread = await this.call<ThreadResponse>("thread/resume", { threadId: this.request.sessionId, ...settings });
      } catch (err) {
        if (err instanceof RpcError) throw new CodexResumeError(err.message);
        throw err;
      }
    } else {
      thread = await this.call<ThreadResponse>("thread/start", settings);
    }
    this.log.log(this.billingState({ modelProvider: thread?.modelProvider }));
    if (thread?.modelProvider !== OPENAI_MODEL_PROVIDER) {
      throw new BillingGuardError(
        `Codex가 ChatGPT 구독이 아닌 다른 모델 제공자(${String(thread?.modelProvider)})로 실행되려 해서 중단했어요. 사용량만큼 과금될 수 있어요. 호스트의 Codex 설정(CODEX_HOME의 config.toml)을 확인해 주세요.`,
      );
    }
    this.threadId = thread.thread.id;
    this.request.onSessionId(this.threadId);
    if (this.grant) await this.waitForManagerTools();
    if (this.stopping) return;

    const params: TurnStartParams = {
      threadId: this.threadId,
      input: [{ type: "text", text: this.request.prompt, text_elements: [] }],
      ...(this.request.model && { model: this.request.model }),
      ...(this.request.effort && { effort: this.request.effort }),
    };
    const started = await this.call<TurnStartResponse>("turn/start", params);
    this.turnId = started.turn.id;
  }

  /** Resolves once the manager MCP server is ready (or the job is ending); throws when it does not get ready. */
  private async waitForManagerTools(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        const check = () => {
          if (this.managerToolsReady || this.stopping) resolve();
        };
        this.managerToolsChanged = check;
        void this.ending.promise.then(resolve);
        timer = setTimeout(
          () => reject(new Error(`매니저 도구(${MANAGER_SERVER_NAME} MCP 서버)가 ${MANAGER_TOOLS_WAIT_MS / 1000}초 안에 준비되지 않았어요.`)),
          MANAGER_TOOLS_WAIT_MS,
        );
        check();
      });
    } finally {
      clearTimeout(timer);
      this.managerToolsChanged = undefined;
    }
  }

  private emit(messages: AgentMessage[]): void {
    if (messages.length > 0) this.request.onMessages(messages);
  }

  private stopFor(err: Error): void {
    void this.stop(() => this.outcome.reject(err));
  }

  /** The billing state log line for what the job has read so far. */
  private billingState(extra: { modelProvider?: unknown } = {}): string {
    return describeBillingState(this.request.channelId, { account: this.account, plan: this.plan, limits: this.limits, ...extra });
  }

  /** Logs the billing state and returns the error for a billing (or login) stop. */
  private billingStop(reason: StopReason): Error {
    this.log.log(this.billingState());
    return stopError(reason);
  }

  private onNotification(method: string, params: unknown): void {
    switch (method) {
      case "item/started": {
        const item = itemOf(params);
        if (!item) return;
        this.items.set(item.id, item);
        this.emit(startedItemMessages(item));
        return;
      }
      case "item/completed": {
        const item = itemOf(params);
        if (!item) return;
        this.items.set(item.id, item);
        this.emit(completedItemMessages(item));
        return;
      }
      case "turn/completed":
        return this.onTurnCompleted(params);
      case "thread/tokenUsage/updated": {
        const contextTokens = contextTokensOf(params);
        if (contextTokens !== undefined) this.request.onUsage?.({ contextTokens });
        return;
      }
      case "error": {
        const reason = errorStopReason(params);
        if (reason) return this.stopFor(this.billingStop(reason));
        return;
      }
      case "account/rateLimits/updated": {
        const update = (params as { rateLimits?: unknown } | null)?.rateLimits;
        if (!this.limits) {
          this.earlyLimitUpdates.push(update);
          return;
        }
        this.limits = mergeLimitUpdate(this.limits, update);
        return this.checkLimits();
      }
      case "account/updated": {
        const reason = accountUpdateStopReason(params);
        if (reason) return this.stopFor(this.billingStop(reason));
        const planType = (params as { planType?: unknown } | null)?.planType;
        if (typeof planType !== "string") return;
        if (!this.plan) {
          // before the account/read reply: applied once the account's plan is known
          this.earlyPlans.push(planOf(planType));
          return;
        }
        // a plan change can make the stricter workspace rules apply to the limits already known
        this.plan = stricterPlan(this.plan, planOf(planType));
        return this.checkLimits();
      }
      case "mcpServer/startupStatus/updated": {
        const p = params as { name?: unknown; status?: unknown; error?: unknown } | null;
        if (!this.grant || p?.name !== MANAGER_SERVER_NAME) return;
        if (p.status === "ready") {
          this.managerToolsReady = true;
          this.managerToolsChanged?.();
        } else if (p.status === "failed" || p.status === "cancelled") {
          this.stopFor(new Error(`매니저 도구(${MANAGER_SERVER_NAME} MCP 서버)를 시작하지 못했어요: ${String(p.error ?? p.status)}`));
        }
        return;
      }
      default:
        return;
    }
  }

  /** Checks the known limits again (after an update); stops the job when they no longer allow it. */
  private checkLimits(): void {
    if (!this.limits || !this.plan) return;
    const reason = rateLimitsStopReason(this.limits, this.plan);
    if (reason) this.stopFor(this.billingStop(reason));
  }

  private onTurnCompleted(params: unknown): void {
    const turn = (params as { turn?: { id?: unknown; status?: unknown; error?: { message?: unknown } | null } } | null)?.turn;
    if (!turn || (this.turnId !== undefined && turn.id !== this.turnId)) return;
    this.turnDone = true;
    switch (turn.status) {
      case "completed":
        return void this.stop(() => this.outcome.resolve(this.result()));
      case "failed": {
        const billingReason = errorStopReason({ error: turn.error });
        if (billingReason) return this.stopFor(this.billingStop(billingReason));
        const message = typeof turn.error?.message === "string" && turn.error.message ? turn.error.message : "Codex 턴이 실패했어요.";
        return this.stopFor(new Error(message));
      }
      default:
        // "interrupted" that the bot did not ask for
        return this.stopFor(new Error("Codex가 턴을 중단했어요."));
    }
  }

  private async onRequest(method: string, params: unknown): Promise<unknown> {
    const plan = planServerRequest(method, params, this.items);
    if (plan.kind === "unsupported") {
      this.log.warn(`[codex] ${this.request.channelId} answered an unsupported server request with an error: ${method}`);
      throw new RpcError(UNSUPPORTED_REQUEST, `unsupported request: ${method}`);
    }
    const onStop = plan.kind === "permission" ? plan.deny : { answers: {} };
    if (this.stopping) return onStop;
    return await Promise.race([this.ask(plan), this.ending.promise.then(() => onStop)]);
  }

  private async ask(plan: Exclude<ServerRequestPlan, { kind: "unsupported" }>): Promise<unknown> {
    if (plan.kind === "permission") {
      const allowed = await this.request.onPermissionRequest(plan.toolName, plan.input).catch(() => false);
      return allowed ? plan.allow : plan.deny;
    }
    const answers = plan.ask ? await this.request.onQuestion(plan.ask).catch(() => ({})) : {};
    return userInputResponse(plan.questions, answers);
  }
}
