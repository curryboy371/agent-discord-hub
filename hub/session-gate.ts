// hub/session-gate.ts
// Before a job: decides whether to ask about the session, runs the subject judge,
// asks a person the question and turns the choice into how the job treats the session; a bot's job
// (agent, manager) gets the same rules decided without asking. Never loses the message:
// every failure ends in "run the job in the existing session".
import type { BackendRegistry } from "../backends/registry.ts";
import type { AgentBackend } from "../backends/types.ts";
import type { ChannelRegistry } from "../registry/store.ts";
import type { JobOrigin } from "./interactive.ts";
import { directoryExists, type FreshStart } from "./runner.ts";
import {
  personText,
  type SessionCheck,
  type SessionChoice,
  sessionCheck,
  type SessionHygieneSettings,
  type SessionQuestionView,
  type TopicVerdict,
} from "./session-hygiene.ts";
import type { JudgeInput } from "./topic-judge.ts";

/** The reply to a person's message while the channel's question is open. */
export const ANSWER_FIRST_REPLY = "위 질문에 먼저 답해 주세요.";
/** The reply to a person's message while the channel's session is being checked (no question visible yet). */
export const JUDGING_REPLY = "세션을 확인하는 중이에요. 잠시 후 다시 보내 주세요.";
/** Told to the channel when the question could not be posted. */
export const ASK_FAILED_NOTICE = "⚠️ 세션 정리 질문을 올리지 못해 기존 대화로 이어서 진행해요.";

/** What a bot job decided about the session by itself, told to the channel. */
export function autoNotice(view: { kind: "size"; contextTokens: number } | { kind: "topic" }): string {
  return view.kind === "size"
    ? `🧹 세션이 커서(약 ${Math.max(1, Math.round(view.contextTokens / 10_000))}만 토큰) 요약한 뒤 새 대화로 진행해요. (봇 요청)`
    : "🧹 이전 대화와 주제가 달라 새 대화로 진행해요. (봇 요청)";
}

export interface SessionGateDeps {
  settings: SessionHygieneSettings;
  registry: Pick<ChannelRegistry, "get" | "setSizeSnooze">;
  backends: Pick<BackendRegistry, "resolve">;
  /** The subject judge (topic-judge.ts judgeTopic with the bot's options); `signal` aborts when the check is cancelled. */
  judge(backend: AgentBackend, input: JudgeInput, signal: AbortSignal): Promise<TopicVerdict>;
  /**
   * Posts the question and resolves with the choice ("continue" after the wait); rejects when it cannot post.
   * When `signal` aborts (the check was cancelled) it closes the question as cancelled and resolves "cancelled".
   */
  ask(channelId: string, view: SessionQuestionView, signal: AbortSignal): Promise<SessionChoice | "cancelled">;
  notify(channelId: string, text: string): Promise<void>;
  /** Whether the channel's project folder exists; default the runner's own check. */
  pathExists?: (p: string) => boolean;
  now?: () => Date;
  log?: Pick<Console, "log" | "warn">;
}

/** What keeps a channel's check open: the session is being checked (judge), or the question is open. */
export type PendingKind = "judging" | "asking";

/** The reply to a person's message while the channel's check is open. */
export function busyReply(kind: PendingKind): string {
  return kind === "asking" ? ANSWER_FIRST_REPLY : JUDGING_REPLY;
}

/**
 * What the message handler does with the job: add nothing, add a fresh start, or not submit it at all:
 * `busy` because another check of the channel is still open, `cancelled` because `/stop` cancelled this one.
 */
export interface GateResult {
  fresh?: FreshStart;
  busy?: PendingKind;
  cancelled?: true;
}

const CANCELLED: GateResult = { cancelled: true };

/** A channel's open check: what keeps it open, and how `cancel` ends it. */
interface PendingCheck {
  kind: PendingKind;
  controller: AbortController;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class SessionGate {
  /** Channels with a check open, and whether its question is visible yet. */
  private readonly pending = new Map<string, PendingCheck>();

  constructor(private readonly deps: SessionGateDeps) {}

  /** What keeps the channel's check open, if one is. */
  pendingKind(channelId: string): PendingKind | undefined {
    return this.pending.get(channelId)?.kind;
  }

  /**
   * Cancels the channel's open check (`/stop`): the judge is aborted or the question closed, and the
   * pending `check` resolves `cancelled` without choosing anything. True when a check was open and is
   * now cancelled; from then on that check never asks for the job to be submitted.
   */
  cancel(channelId: string): boolean {
    const open = this.pending.get(channelId);
    if (!open || open.controller.signal.aborted) return false;
    open.controller.abort();
    (this.deps.log ?? console).log(`[session] ${channelId} ${open.kind} check cancelled by a stop request`);
    return true;
  }

  /**
   * Runs the checks for a job about to be submitted. Only a person's message (origin "user") is
   * checked. Resolves with what to add to the job, or `busy` when the channel's check is already open
   * (nothing is posted then and the job must not be submitted), or `cancelled` when `cancel` ended this
   * check (the job must not be submitted either); never rejects.
   */
  async check(channelId: string, prompt: string, origin: JobOrigin): Promise<GateResult> {
    if (origin === "agent" || origin === "manager") return await this.autoCheck(channelId, prompt);
    if (origin !== "user") return {};
    // First and synchronous, so two messages can never open two questions in one channel.
    const busy = this.pending.get(channelId)?.kind;
    if (busy) return { busy };
    // Set here and deleted only by this call's finally, on every exit path.
    const open: PendingCheck = { kind: "judging", controller: new AbortController() };
    this.pending.set(channelId, open);
    const signal = open.controller.signal;
    // Settles when cancel() aborts the check, so the check ends at once instead of waiting for the judge or Discord.
    const cancelled = new Promise<typeof CANCELLED>((resolve) => signal.addEventListener("abort", () => resolve(CANCELLED), { once: true }));
    const log = this.deps.log ?? console;
    let kind: SessionCheck = "none";
    try {
      const record = this.deps.registry.get(channelId);
      const backend = record ? this.deps.backends.resolve(record) : undefined;
      if (!record || !backend) return {};
      kind = sessionCheck(record, backend.id, this.now(), this.deps.settings);
      if (kind === "none") return {};
      // The runner refuses a job without its project folder; asking first would ask again on every message.
      if (!(this.deps.pathExists ?? directoryExists)(record.projectPath)) return {};
      if (kind === "topic") {
        // the person's own text: a message of attachments only has nothing to judge
        const message = personText(prompt);
        if (!message) return {};
        const verdict = await Promise.race([
          this.deps.judge(backend, { channelId, recentPrompts: record.recentPrompts, message }, signal),
          cancelled,
        ]);
        if (signal.aborted) return CANCELLED;
        if (verdict !== "different") return {};
      }
      open.kind = "asking";
      const view: SessionQuestionView = kind === "size"
        ? { kind, contextTokens: record.contextTokens ?? 0 }
        : { kind, lastJobAt: record.lastJobAt ?? this.now().toISOString(), lastPrompt: record.recentPrompts.at(-1) ?? null };
      let choice: SessionChoice | "cancelled" | GateResult;
      try {
        choice = await Promise.race([this.deps.ask(channelId, view, signal), cancelled]);
      } catch (err) {
        if (signal.aborted) return CANCELLED;
        log.warn(`[session] ${channelId} could not ask the ${kind} question; running in the existing session:`, errorMessage(err));
        // raced against the cancel like every other wait: a /stop acknowledged meanwhile must not submit the job
        await Promise.race([
          this.deps.notify(channelId, ASK_FAILED_NOTICE)
            .catch((e) => log.warn(`[session] ${channelId} could not report it either:`, errorMessage(e))),
          cancelled,
        ]);
        return signal.aborted ? CANCELLED : {};
      }
      // Checked after every wait: a cancel acknowledged while a click was settling wins over the click.
      if (signal.aborted || typeof choice !== "string" || choice === "cancelled") return CANCELLED;
      switch (choice) {
        case "continue":
          if (kind === "size") {
            this.deps.registry.setSizeSnooze(channelId, new Date(this.now().getTime() + this.deps.settings.snoozeHours * 3_600_000));
          }
          return {};
        case "summarize":
          return { fresh: "summarize" };
        case "clear":
          return { fresh: "clear" };
        default: {
          const unreachable: never = choice;
          return unreachable;
        }
      }
    } catch (err) {
      if (signal.aborted) return CANCELLED;
      log.warn(`[session] ${channelId} ${kind} check failed; running in the existing session:`, errorMessage(err));
      return {};
    } finally {
      if (this.pending.get(channelId) === open) this.pending.delete(channelId);
    }
  }

  /**
   * A bot's job (origin agent or manager): the same rules as the person's question, decided without
   * asking: a large session is summarized, a different subject is cleared. It takes no pending slot and
   * decides nothing while a person's check is open. Never rejects; every failure keeps the session.
   */
  private async autoCheck(channelId: string, prompt: string): Promise<GateResult> {
    if (this.pending.has(channelId)) return {};
    const log = this.deps.log ?? console;
    try {
      const record = this.deps.registry.get(channelId);
      const backend = record ? this.deps.backends.resolve(record) : undefined;
      if (!record || !backend) return {};
      const kind = sessionCheck(record, backend.id, this.now(), this.deps.settings);
      if (kind === "none") return {};
      if (!(this.deps.pathExists ?? directoryExists)(record.projectPath)) return {};
      let result: GateResult;
      let notice: string;
      if (kind === "size") {
        result = { fresh: "summarize" };
        notice = autoNotice({ kind, contextTokens: record.contextTokens ?? 0 });
      } else {
        const message = personText(prompt);
        if (!message) return {};
        const input = { channelId, recentPrompts: record.recentPrompts, message };
        const verdict = await this.deps.judge(backend, input, new AbortController().signal);
        if (verdict !== "different") return {};
        result = { fresh: "clear" };
        notice = autoNotice({ kind });
      }
      log.log(`[session] ${channelId} bot job: ${kind} check chose ${result.fresh}`);
      await this.deps.notify(channelId, notice)
        .catch((err) => log.warn(`[session] ${channelId} could not report the automatic ${result.fresh}:`, errorMessage(err)));
      return result;
    } catch (err) {
      log.warn(`[session] ${channelId} automatic check failed; running in the existing session:`, errorMessage(err));
      return {};
    }
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }
}
