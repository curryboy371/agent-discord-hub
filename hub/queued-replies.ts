// hub/queued-replies.ts
// The bot's replies to messages that have to wait for the running job: their two buttons (cancel the
// waiting job, move it to the todos) and what becomes of each reply when its job leaves the queue.
import { ActionRowBuilder, ButtonBuilder, type ButtonInteraction, ButtonStyle } from "discord.js";
import type { ChannelRunner } from "./runner.ts";
import { MAX_TODOS, type TodoService } from "./todos.ts";

export type QueueAction = "cancel" | "todo";

export function queueButtonId(action: QueueAction, id: string): string {
  return `queue:${action}:${id}`;
}

export function parseQueueButtonId(customId: string): { action: QueueAction; id: string } | null {
  const match = /^queue:(cancel|todo):(.+)$/.exec(customId);
  return match ? { action: match[1] as QueueAction, id: match[2] } : null;
}

/**
 * The buttons under the reply to a queued message, as the reply's `components`.
 * Typed loosely for the reason given at `ui` in interactive.ts (two discord-api-types versions).
 */
// deno-lint-ignore no-explicit-any
export function queueButtons(id: string): any[] {
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(queueButtonId("cancel", id)).setLabel("대기 취소").setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId(queueButtonId("todo", id)).setLabel("할 일로 옮기기").setStyle(ButtonStyle.Secondary),
    ),
  ];
}

/** One reply to a queued message. */
export interface QueuedReply {
  /** Removes the reply's buttons; with `text`, also replaces what it says. */
  settle(text?: string): Promise<void>;
  /** Attachments saved for the waiting job; removed when the job is cancelled and never runs. */
  savedFiles: string[];
}

export interface QueuedRepliesDeps {
  runner: Pick<ChannelRunner, "cancelQueued" | "submit">;
  todos: Pick<TodoService, "add">;
  /** Removes attachment files of a job that will not run. */
  discard(files: string[]): Promise<void>;
}

/** What a press did. `settled`: the reply's buttons must go. `late`: the job was no longer waiting. */
export interface PressResult {
  settled: boolean;
  late?: true;
  text: string;
}

export const CANCELLED_TEXT = "대기 작업을 취소했어요.";
const DROPPED_TEXT = "대기 작업이 취소됐어요.";
const LATE_TEXT = "이미 시작했거나 취소된 작업이에요.";

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class QueuedReplies {
  /** Replies whose job still waits, by the job's ID. Gone after a restart: a late press then finds no job. */
  private readonly waiting = new Map<string, QueuedReply>();

  constructor(private readonly deps: QueuedRepliesDeps) {}

  track(id: string, reply: QueuedReply): void {
    this.waiting.set(id, reply);
  }

  /** A press of one of the reply's buttons. */
  async press(channelId: string, id: string, action: QueueAction): Promise<PressResult> {
    const job = this.deps.runner.cancelQueued(channelId, id);
    if (!job || job.kind === "summarize-only") return { settled: true, late: true, text: LATE_TEXT };
    const reply = this.waiting.get(id);
    switch (action) {
      case "cancel":
        this.waiting.delete(id);
        if (reply) await this.discard(reply.savedFiles);
        return { settled: true, text: CANCELLED_TEXT };
      case "todo": {
        const added = await this.deps.todos.add(channelId, job.prompt);
        if (added.ok) {
          // the todo's text names the saved files, so they stay
          this.waiting.delete(id);
          return { settled: true, text: `할 일 ${added.todo.number}번으로 옮겼어요.` };
        }
        // the slot was freed a moment ago, so the job waits again (or starts, when the running job just ended)
        this.deps.runner.submit(job);
        const why = added.reason === "full" ? `할 일이 가득 차서(최대 ${MAX_TODOS}개)` : "내용이 너무 길어 할 일로";
        return { settled: false, text: `${why} 옮기지 못했어요. 대기 작업은 그대로예요.` };
      }
      default: {
        const unreachable: never = action;
        return unreachable;
      }
    }
  }

  /** The runner's report that a waiting job started, or that a stop or a restart dropped it. */
  async left(id: string, reason: "started" | "dropped"): Promise<void> {
    const reply = this.waiting.get(id);
    if (!reply) return;
    this.waiting.delete(id);
    if (reason === "dropped") await this.discard(reply.savedFiles);
    await reply.settle(reason === "dropped" ? DROPPED_TEXT : undefined)
      .catch((err) => console.warn(`[queue] could not update the reply of waiting job ${id}:`, errorMessage(err)));
  }

  /** Cancels the channel's waiting job, whatever it is (`/stop target:대기만`). False when nothing waits. */
  async cancelWaiting(channelId: string): Promise<boolean> {
    const job = this.deps.runner.cancelQueued(channelId);
    if (!job) return false;
    if (job.kind !== "summarize-only" && job.id) await this.left(job.id, "dropped");
    return true;
  }

  private async discard(files: string[]): Promise<void> {
    if (files.length === 0) return;
    await this.deps.discard(files)
      .catch((err) => console.warn("[queue] could not remove the files of a cancelled job:", errorMessage(err)));
  }
}

/** Handles a press of a queued reply's button; false when the button is not one of them. */
export async function handleQueueButton(
  i: ButtonInteraction,
  deps: { allowedUserIds: ReadonlySet<string>; replies: Pick<QueuedReplies, "press"> },
): Promise<boolean> {
  const parsed = parseQueueButtonId(i.customId);
  if (!parsed) return false;
  if (!deps.allowedUserIds.has(i.user.id)) {
    await i.reply({ content: "이 버튼은 허용된 사용자만 누를 수 있어요.", ephemeral: true });
    return true;
  }
  const result = await deps.replies.press(i.channelId, parsed.id, parsed.action);
  if (!result.settled) {
    await i.reply({ content: result.text, ephemeral: true });
  } else if (result.late) {
    await i.update({ components: [] });
    await i.followUp({ content: result.text, ephemeral: true });
  } else {
    await i.update({ content: result.text, components: [] });
  }
  return true;
}
