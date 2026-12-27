// hub/runner.ts
// Runs agent jobs per channel: one running job + one queued job per channel, the channel's
// backend and settings from the registry, session continuity, and one retry on a broken session.
// A job can clear the session first (with or without a summary carried into the new one).
import { BillingGuardError } from "../backends/errors.ts";
import type { BackendRegistry } from "../backends/registry.ts";
import type {
  AgentBackend,
  AgentMessage,
  QuestionCallback,
  PermissionRequestCallback,
  RunRequest,
} from "../backends/types.ts";
import type { ManagerContext } from "../manager/actions.ts";
import { activityOf, type ProgressTracker } from "./progress.ts";
import type { ChannelRecord, ChannelRegistry } from "../registry/store.ts";
import type { JobOrigin } from "./interactive.ts";
import { personText, SUMMARY_PROMPT, withCarriedSummary } from "./session-hygiene.ts";

/** Clear the session at the start of the job: after a summary carried into the new session, or plainly. */
export type FreshStart = "summarize" | "clear";

/** The first line of a manager channel's prompt: who sent it (read by the agent only). */
const SENDER_LINES: Record<JobOrigin, string> = {
  user: "[sender: person]",
  agent: "[sender: agent bot]",
  manager: "[sender: manager]",
  schedule: "[sender: scheduled task]",
};

export type RunJob =
  /** `id` names the job while it waits, so a cancel can say which waiting job it means. */
  | { kind?: "prompt"; channelId: string; prompt: string; origin: JobOrigin; fresh?: FreshStart; id?: string }
  /** `/clear mode:summarize`: summarize the session, keep the summary for the next job, clear the session. */
  | { kind: "summarize-only"; channelId: string; origin: JobOrigin };

export type SubmitResult = "started" | "queued" | "queue-full" | "shutting-down";

export interface ChannelStatus {
  state: "idle" | "running";
  queued: boolean;
}

export interface ChannelIO {
  sendMessages(messages: AgentMessage[]): Promise<void>;
  notify(text: string): Promise<void>;
  /**
   * When given, a job shows one live status message and only its final answer instead of every message.
   * `onStatusMessage` gets the status message's ID once it is posted.
   */
  startProgress?(onStatusMessage: (messageId: string) => void): ProgressTracker;
  questionPrompter(origin: JobOrigin, signal: AbortSignal): QuestionCallback;
  /** `label` is the backend's label, shown in the prompt ("<label> wants to ..."). */
  permissionPrompter(origin: JobOrigin, signal: AbortSignal, label: string): PermissionRequestCallback;
}

export interface RunnerDeps {
  registry: Pick<
    ChannelRegistry,
    | "get"
    | "setSessionId"
    | "jobStarted"
    | "setJobStatusMessage"
    | "jobEnded"
    | "recordJobStart"
    | "setContextTokens"
    | "clearSession"
    | "setCarrySummary"
  >;
  backends: Pick<BackendRegistry, "resolve">;
  openChannel(channelId: string): Promise<ChannelIO | null>;
  /** The manager tools for a channel, when it is a manager channel. */
  managerTools?: (record: ChannelRecord) => ManagerContext | undefined;
  timeoutMs?: number | null;
  pathExists?: (p: string) => boolean;
  /** Called when a channel's job ends, so no prompt waiter outlives it. */
  onJobEnd?: (channelId: string) => void;
  /**
   * Called when a waiting job leaves the queue because it starts, or because a stop or a restart drops it.
   * Not called for a job that cancelQueued hands back to its caller.
   */
  onQueueLeave?: (job: RunJob, reason: "started" | "dropped") => void;
  /** How many todos the channel has; after a person's job the channel is reminded of them. */
  remainingTodos?: (channelId: string) => number;
  /** The clock (tests pass a fixed one). */
  now?: () => Date;
}

const allowAll: PermissionRequestCallback = () => Promise.resolve(true);
const denyAll: PermissionRequestCallback = () => Promise.resolve(false);
const noAnswers: QuestionCallback = () => Promise.resolve({});

/** The progress message's activity while the summary turn runs. */
/** Told to the channel when the registry write that clears the session fails; the job goes on in the old one. */
export const CLEAR_FAILED_NOTICE = "⚠️ 세션을 비우지 못해 기존 대화로 이어서 진행해요.";
export const SUMMARY_ACTIVITY = "이전 대화를 요약하는 중";
/** Told to the channel after a summarize-and-clear inside a job; the summary text itself is not posted. */
export const SUMMARY_CLEARED_NOTICE = "🧹 이전 대화를 요약하고 세션을 비웠어요.";

type SummaryOutcome = { kind: "done"; summary: string } | { kind: "failed"; reason: string } | { kind: "stopped" };

/** The settings the summary turn runs with: the job's, in the old session. */
interface SummaryTurn {
  backend: AgentBackend;
  channelId: string;
  workDir: string;
  sessionId: string;
  model?: string;
  effort?: string;
  timeoutMs?: number | null;
  controller: AbortController;
  progress?: ProgressTracker;
}

/** Whether `p` is an existing folder: the runner's check for a channel's project folder. */
export function directoryExists(p: string): boolean {
  try {
    return Deno.statSync(p).isDirectory;
  } catch {
    return false;
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const MAX_ERROR_NOTICE = 1800;

/** The line a channel gets after a person's job while todos remain. */
export function todoReminder(count: number): string {
  return `📌 남은 할 일 ${count}건 (고정 메시지에서 실행하거나 지울 수 있어요)`;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

export class ChannelRunner {
  private readonly running = new Map<string, AbortController>();
  /** Channels whose running job was stopped on user request (per-channel; cleared when the job ends). */
  private readonly stopRequested = new Set<string>();
  private readonly queue = new Map<string, RunJob>();
  private readonly tasks = new Map<string, Promise<void>>();
  /** Set once by shutdown(); global, refuses new jobs in every channel. */
  private shuttingDown = false;
  /** Channels whose queued job was dropped by shutdown(), so their stop notice can say so. */
  private readonly droppedOnShutdown = new Set<string>();

  constructor(private readonly deps: RunnerDeps) {}

  submit(job: RunJob): SubmitResult {
    if (this.shuttingDown) return "shutting-down";
    if (this.running.has(job.channelId)) {
      if (this.queue.has(job.channelId)) return "queue-full";
      this.queue.set(job.channelId, job);
      return "queued";
    }
    this.start(job);
    return "started";
  }

  /**
   * Takes the waiting job out of the queue and returns it; the running job goes on. With `id`, only the
   * waiting job of that ID (a button of an older reply must not cancel a newer job).
   */
  cancelQueued(channelId: string, id?: string): RunJob | undefined {
    const job = this.queue.get(channelId);
    if (!job) return undefined;
    if (id !== undefined && (job.kind === "summarize-only" || job.id !== id)) return undefined;
    this.queue.delete(channelId);
    return job;
  }

  private dropQueued(channelId: string): void {
    const job = this.queue.get(channelId);
    if (!job) return;
    this.queue.delete(channelId);
    this.leftQueue(job, "dropped");
  }

  private leftQueue(job: RunJob, reason: "started" | "dropped"): void {
    try {
      this.deps.onQueueLeave?.(job, reason);
    } catch (err) {
      console.warn(`[runner] ${job.channelId} queue-leave callback failed:`, errorMessage(err));
    }
  }

  stop(channelId: string): boolean {
    this.dropQueued(channelId);
    const controller = this.running.get(channelId);
    if (!controller) return false;
    this.stopRequested.add(channelId);
    controller.abort();
    return true;
  }

  stopAll(): void {
    for (const channelId of [...this.running.keys()]) this.stop(channelId);
  }

  /** Refuse new jobs, stop running ones (each channel gets a restart notice), and wait up to graceMs for them to end. */
  async shutdown(graceMs: number): Promise<void> {
    this.shuttingDown = true;
    for (const channelId of [...this.queue.keys()]) {
      this.droppedOnShutdown.add(channelId);
      this.dropQueued(channelId);
    }
    this.stopAll();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled([...this.tasks.values()]),
      new Promise((resolve) => (timer = setTimeout(resolve, graceMs))),
    ]);
    clearTimeout(timer);
  }

  private stoppedNotice(channelId: string): string {
    if (!this.shuttingDown) return "작업을 중단했어요.";
    const dropped = this.droppedOnShutdown.has(channelId) ? " 대기 중이던 작업도 취소됐어요." : "";
    return `🔄 봇이 재시작되어 작업이 중단됐어요. 다시 요청해 주세요.${dropped}`;
  }

  status(channelId: string): ChannelStatus {
    return {
      state: this.running.has(channelId) ? "running" : "idle",
      queued: this.queue.has(channelId),
    };
  }

  /** Resolves once the channel has no running or queued job. */
  async idle(channelId: string): Promise<void> {
    let task: Promise<void> | undefined;
    while ((task = this.tasks.get(channelId))) await task;
  }

  private start(job: RunJob): void {
    const controller = new AbortController();
    this.running.set(job.channelId, controller);
    const task = this.run(job, controller)
      .catch((err) => console.error(`[runner] ${job.channelId} failed:`, err))
      .finally(() => {
        this.running.delete(job.channelId);
        this.stopRequested.delete(job.channelId);
        this.deps.onJobEnd?.(job.channelId);
        const next = this.queue.get(job.channelId);
        if (next) {
          this.queue.delete(job.channelId);
          this.leftQueue(next, "started");
          this.start(next);
        } else {
          this.tasks.delete(job.channelId);
        }
      });
    this.tasks.set(job.channelId, task);
  }

  /**
   * One turn in the old session that asks for a summary: no tools, permissions denied,
   * questions unanswered. Its own controller, so its timeout does not end the job; a stop of the job stops it.
   */
  private async summarize(turn: SummaryTurn): Promise<SummaryOutcome> {
    // a stop that arrived before the listener below would not reach the turn
    if (turn.controller.signal.aborted) return { kind: "stopped" };
    const own = new AbortController();
    const onStop = () => own.abort();
    turn.controller.signal.addEventListener("abort", onStop, { once: true });
    turn.progress?.update(SUMMARY_ACTIVITY);
    let text = "";
    try {
      await turn.backend.run({
        channelId: turn.channelId,
        workDir: turn.workDir,
        prompt: SUMMARY_PROMPT,
        controller: own,
        sessionId: turn.sessionId,
        ...(turn.model && { model: turn.model }),
        ...(turn.effort && { effort: turn.effort }),
        timeoutMs: turn.timeoutMs,
        onSessionId: () => {},
        onMessages: (messages) => {
          for (const m of messages) if (m.type === "text") text = m.content;
        },
        onQuestion: noAnswers,
        onPermissionRequest: denyAll,
      });
    } catch (err) {
      if (turn.controller.signal.aborted) return { kind: "stopped" };
      return { kind: "failed", reason: truncate(errorMessage(err), MAX_ERROR_NOTICE) };
    } finally {
      turn.controller.signal.removeEventListener("abort", onStop);
    }
    if (turn.controller.signal.aborted) return { kind: "stopped" };
    // a backend may return (instead of throwing) after its own timeout aborted the turn
    if (own.signal.aborted) return { kind: "failed", reason: "요약이 시간 안에 끝나지 않았어요" };
    const summary = text.trim();
    return summary ? { kind: "done", summary } : { kind: "failed", reason: "요약 내용이 비어 있어요" };
  }

  /** Best effort: the job is done, so neither the count nor the post may turn it into an error. */
  private async remindOfTodos(channelId: string, io: ChannelIO): Promise<void> {
    try {
      const count = this.deps.remainingTodos?.(channelId) ?? 0;
      if (count > 0) await io.notify(todoReminder(count));
    } catch (err) {
      console.warn(`[runner] ${channelId} could not remind of the todos:`, errorMessage(err));
    }
  }

  private async run(job: RunJob, controller: AbortController): Promise<void> {
    const io = await this.deps.openChannel(job.channelId);
    if (!io) {
      console.warn(`[runner] channel ${job.channelId} is not reachable`);
      return;
    }
    const record = this.deps.registry.get(job.channelId);
    if (!record) {
      await io.notify("이 채널은 등록되어 있지 않아요.");
      return;
    }
    const pathExists = this.deps.pathExists ?? directoryExists;
    if (!pathExists(record.projectPath)) {
      await io.notify(`프로젝트 폴더가 없어요: \`${record.projectPath}\``);
      return;
    }
    const backend = this.deps.backends.resolve(record);
    if (!backend) {
      await io.notify(`이 채널의 백엔드(${record.backend})가 꺼져 있어요. /backend로 바꿔 주세요.`);
      return;
    }
    // stop() may arrive before the backend call starts
    if (this.stopRequested.has(job.channelId)) {
      await io.notify(this.stoppedNotice(job.channelId));
      return;
    }

    // Stored values can belong to another backend when the default backend changed under the channel.
    const ignored: string[] = [];
    let model = backend.defaultModel;
    if (record.model) {
      if (backend.isValidModel(record.model)) model = record.model;
      else ignored.push(`모델 \`${record.model}\``);
    }
    let effort = backend.defaultEffort;
    if (record.effort) {
      if (backend.effortLevels.includes(record.effort)) effort = record.effort;
      else ignored.push(`effort \`${record.effort}\``);
    }
    if (ignored.length > 0) {
      await io.notify(`${backend.label}에서 쓸 수 없는 설정이라 기본값으로 실행해요: ${ignored.join(", ")}`);
    }
    // Only the backend that created a session can resume it.
    let resumable = record.sessionBackend === backend.id ? record.sessionId ?? undefined : undefined;
    // A summary from an earlier clear, put in front of the prompt when this job starts a new session.
    let carry = record.carrySummary;
    const startedAt = this.deps.now?.() ?? new Date();

    const send = (messages: AgentMessage[]) => {
      if (messages.length > 0) io.sendMessages(messages).catch((err) => console.error("[runner] send failed:", err));
    };
    // True while the running attempt carries the summary; the stored summary goes once its session exists.
    let carrying = false;
    // Its own try: the job's outcome must not depend on it (a summary left behind is only put in front again).
    const dropCarry = () => {
      if (!carrying) return;
      carrying = false;
      try {
        this.deps.registry.setCarrySummary(job.channelId, null);
      } catch (err) {
        console.warn(`[runner] ${job.channelId} could not drop the carried summary:`, errorMessage(err));
      }
    };
    // Saved when the run starts, not when it ends: a job that is stopped, times out, fails or dies with
    // the bot must not lose the conversation it just started (a resumed session reports the same ID).
    const saveSessionId = (sessionId: string) => {
      try {
        this.deps.registry.setSessionId(job.channelId, sessionId, backend.id);
      } catch (err) {
        console.warn(`[runner] ${job.channelId} could not save the session ID:`, errorMessage(err));
        return;
      }
      dropCarry();
    };
    // Recorded until the job ends, so the next start can clean up after a job this process did not finish.
    this.deps.registry.jobStarted(job.channelId);
    const progress = io.startProgress?.((messageId) => this.deps.registry.setJobStatusMessage(job.channelId, messageId));
    // with a progress message, only the latest text is kept and posted as the final answer
    let lastText = "";
    // the latest context size the backend reported; stored when the job ends
    let contextTokens: number | undefined;
    const base: Omit<RunRequest, "sessionId" | "prompt"> = {
      channelId: job.channelId,
      workDir: record.projectPath,
      controller,
      ...(model && { model }),
      ...(effort && { effort }),
      timeoutMs: this.deps.timeoutMs,
      onSessionId: saveSessionId,
      onMessages: (messages) => {
        if (!progress) return send(messages);
        for (const m of messages) {
          if (m.type === "text") lastText = m.content;
          const activity = activityOf(m);
          if (activity) progress.update(activity);
        }
        send(messages.filter((m) => m.type === "permission_denied"));
      },
      onUsage: (usage) => {
        contextTokens = usage.contextTokens;
      },
      onQuestion: io.questionPrompter(job.origin, controller.signal),
      onPermissionRequest: record.autoApprove ? allowAll : io.permissionPrompter(job.origin, controller.signal, backend.label),
      managerTools: this.deps.managerTools?.(record),
    };

    try {
      const fresh: FreshStart | undefined = job.kind === "summarize-only" ? "summarize" : job.fresh;
      // Each clear write has its own try: a failed feature must not lose the person's message.
      // The job then runs in the old session (a summary that was not stored is not carried).
      let clearFailed = false;
      const clearOrWarn = (carrySummary: string | null): boolean => {
        try {
          this.deps.registry.clearSession(job.channelId, carrySummary);
          return true;
        } catch (err) {
          console.warn(`[runner] ${job.channelId} could not clear the session; running in the existing one:`, errorMessage(err));
          clearFailed = true;
          return false;
        }
      };
      if (fresh === "clear" && clearOrWarn(null)) {
        resumable = undefined;
        carry = null;
      }
      const summary = fresh === "summarize" && resumable
        ? await this.summarize({
          backend,
          channelId: job.channelId,
          workDir: record.projectPath,
          sessionId: resumable,
          model,
          effort,
          timeoutMs: this.deps.timeoutMs,
          controller,
          progress,
        })
        : undefined;
      if (summary?.kind === "done") {
        if (clearOrWarn(summary.summary)) {
          resumable = undefined;
          carry = summary.summary;
          if (job.kind !== "summarize-only") {
            await io.notify(SUMMARY_CLEARED_NOTICE)
              .catch((err) => console.warn(`[runner] ${job.channelId} could not post the clear notice:`, errorMessage(err)));
          }
        }
      }
      if (summary?.kind === "stopped") {
        await progress?.clear();
        await io.notify(this.stoppedNotice(job.channelId));
        return;
      }
      // After the fresh start (a job stopped during it never ran its request), so the new session's
      // recent prompts start with this one. A person's or a bot's job counts (a bot's work is work in the
      // session, which the subject judge and the idle time must see); a schedule does not: a daily
      // schedule would otherwise hide the date change from the person's first message. The person's own text only (no attachment
      // block); a message of attachments only adds no prompt. Its own try, like dropCarry: a failed
      // write must not turn the person's job into an error.
      if (job.origin !== "schedule") {
        const text = job.kind === "summarize-only" ? "" : personText(job.prompt);
        try {
          this.deps.registry.recordJobStart(job.channelId, startedAt, text || null);
        } catch (err) {
          console.warn(`[runner] ${job.channelId} could not record the job start:`, errorMessage(err));
        }
      }
      if (clearFailed) {
        await io.notify(CLEAR_FAILED_NOTICE)
          .catch((err) => console.warn(`[runner] ${job.channelId} could not report the failed clear:`, errorMessage(err)));
      }
      if (job.kind === "summarize-only") {
        await progress?.clear();
        if (clearFailed) return;
        if (!summary) await io.notify("이어 쓸 세션이 없어 요약할 내용이 없어요.");
        else if (summary.kind === "failed") await io.notify(`요약하지 못해 세션을 그대로 두었어요: ${summary.reason}`);
        else await io.notify("🧹 이전 대화를 요약하고 세션을 비웠어요. 다음 메시지부터 새 대화로 시작해요.");
        return;
      }
      if (summary?.kind === "failed") {
        // the person's job runs either way
        await io.notify(`요약하지 못해 기존 대화로 이어서 진행해요: ${summary.reason}`)
          .catch((err) => console.warn(`[runner] ${job.channelId} could not report the failed summary:`, errorMessage(err)));
      }
      progress?.update("Thinking...");

      // The manager routes work by who sent it (manager/routing-prompt.ts): a bot cannot answer a question.
      const prompt = record.role === "manager" ? `${SENDER_LINES[job.origin]}\n${job.prompt}` : job.prompt;
      const execute = (sessionId?: string) => {
        lastText = "";
        carrying = sessionId === undefined && carry !== null;
        return backend.run({ ...base, prompt: carrying ? withCarriedSummary(carry!, prompt) : prompt, sessionId });
      };
      let result: { sessionId?: string };
      try {
        result = await execute(resumable);
      } catch (err) {
        if (controller.signal.aborted || !resumable || !backend.isResumeFailure(err)) throw err;
        console.warn(`[runner] ${job.channelId} resume failed, starting a new session:`, errorMessage(err));
        await io.notify("이전 세션을 이어 가지 못해 새 세션으로 시작해요.");
        result = await execute(undefined);
      }
      // a backend may return (instead of throwing) when aborted
      if (controller.signal.aborted) {
        await progress?.clear();
        await io.notify(
          this.stopRequested.has(job.channelId) ? this.stoppedNotice(job.channelId) : "시간 초과 등으로 작업이 중단됐어요 (QUERY_TIMEOUT_MINUTES 확인).",
        );
        return;
      }
      if (result.sessionId) {
        this.deps.registry.setSessionId(job.channelId, result.sessionId, backend.id);
        dropCarry();
      }
      if (progress && !(await progress.finish(lastText))) {
        // best effort: whatever blocked the answer may block this notice too
        await io.notify("⚠️ 작업은 끝났지만 답변을 디스코드에 올리지 못했어요. 다시 물어봐 주세요 (대화는 이어져요).")
          .catch((err) => console.warn(`[runner] ${job.channelId} could not report the lost answer:`, errorMessage(err)));
      }
      if (job.origin === "user") await this.remindOfTodos(job.channelId, io);
    } catch (err) {
      await progress?.clear();
      if (this.stopRequested.has(job.channelId)) {
        await io.notify(this.stoppedNotice(job.channelId));
        return;
      }
      if (err instanceof BillingGuardError) {
        await io.notify(`🛑 과금 방지: ${err.message}`);
        return;
      }
      const timedOut = /timed out/i.test(errorMessage(err));
      const prefix = timedOut ? "⏱️ 시간 초과로 작업이 중단됐어요 (QUERY_TIMEOUT_MINUTES): " : "실행 중 오류가 났어요: ";
      await io.notify(`${prefix}${truncate(errorMessage(err), MAX_ERROR_NOTICE)}`);
    } finally {
      if (contextTokens !== undefined) {
        try {
          this.deps.registry.setContextTokens(job.channelId, contextTokens);
        } catch (err) {
          console.warn(`[runner] ${job.channelId} could not save the context size:`, errorMessage(err));
        }
      }
      this.deps.registry.jobEnded(job.channelId);
    }
  }
}
