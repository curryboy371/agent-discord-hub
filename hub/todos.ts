// hub/todos.ts
// Todos: work parked for a channel, to run or drop later. The rules (limits, what the board shows)
// and the service that adds, drops and runs todos and keeps each channel's pinned board current.
import * as path from "https://deno.land/std@0.208.0/path/mod.ts";
import type { ChannelRegistry, TodoRecord } from "../registry/store.ts";
import type { ChannelRunner } from "./runner.ts";
import type { PendingKind, SessionGate } from "./session-gate.ts";
import { formatRunAt } from "./todo-time.ts";

/** A Discord menu holds 25 entries, and each todo is one entry. */
export const MAX_TODOS = 25;
/** A todo becomes a prompt; a Discord message with its attachment list fits. */
export const MAX_TODO_TEXT = 4000;
/** The announcement of a running todo is cut to this, so it fits one Discord message. */
const ANNOUNCE_MAX = 1800;

const LINE_MAX = 150;
/** Discord's limit for a menu entry's label. */
const OPTION_LABEL_MAX = 100;

/** What a channel's board shows, as plain data (hub/todo-board.ts turns it into a Discord message). */
export interface TodoBoardView {
  title: string;
  /** One line per todo, by number. */
  lines: string[];
  /** One menu entry per todo; `id` is the todo's ID. */
  options: { id: number; label: string }[];
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

export function boardView(folder: string, todos: readonly TodoRecord[]): TodoBoardView {
  return {
    title: `📌 할 일 · ${folder} (${todos.length})`,
    lines: todos.map((t) => {
      const when = t.runAt ? `⏰ ${formatRunAt(t.runAt)} ` : "";
      return `**${t.number}.** ${when}${oneLine(t.text, LINE_MAX)}`;
    }),
    options: todos.map((t) => {
      const prefix = `${t.number}. ${t.runAt ? `⏰${formatRunAt(t.runAt)} ` : ""}`;
      return { id: t.id, label: `${prefix}${oneLine(t.text, OPTION_LABEL_MAX - prefix.length)}` };
    }),
  };
}

/** One channel's board message in Discord. */
export interface TodoBoard {
  /** Posts the board and tries to pin it. */
  post(view: TodoBoardView): Promise<{ messageId: string; pinned: boolean }>;
  /** False when the message no longer exists. */
  edit(messageId: string, view: TodoBoardView): Promise<boolean>;
  remove(messageId: string): Promise<void>;
}

export interface TodoDeps {
  registry: Pick<
    ChannelRegistry,
    | "get"
    | "addTodo"
    | "setTodoRunAt"
    | "getTodo"
    | "findTodo"
    | "listTodos"
    | "countTodos"
    | "removeTodo"
    | "getTodoBoardMessage"
    | "setTodoBoardMessage"
  >;
  runner: Pick<ChannelRunner, "status" | "submit">;
  /** Checks a large or stale session before a todo runs in an idle channel; absent = never checks. */
  sessionGate?: Pick<SessionGate, "pendingKind" | "check">;
  /** The channel's board in Discord; null when the channel cannot be reached. */
  openBoard(channelId: string): Promise<TodoBoard | null>;
  /** Posts a line in the channel; throws when the channel cannot be reached. */
  announce(channelId: string, text: string): Promise<void>;
}

export type AddTodoResult =
  /** `pinned`: whether a newly posted board was pinned; null when no new board was posted. */
  | { ok: true; todo: TodoRecord; pinned: boolean | null }
  | { ok: false; reason: "empty" | "too-long" | "full" | "not-registered" | "manager-channel" };

export type RescheduleResult =
  | { ok: true; todo: TodoRecord }
  | { ok: false; reason: "not-found" | "manager-channel" };

export type RunTodoResult =
  | { kind: "not-found" }
  /** The todo left the list: its job runs, or waits for the running one. */
  | { kind: "started" | "queued"; todo: TodoRecord }
  /** The todo stays: the channel has a running and a waiting job, the bot restarts, or Discord cannot reach the channel. */
  | { kind: "queue-full" | "shutting-down" | "unreachable"; todo: TodoRecord }
  /** The todo stays: the person's session check is open, or its question was cancelled. */
  | { kind: "session-busy"; todo: TodoRecord; pending: PendingKind }
  | { kind: "cancelled"; todo: TodoRecord };

/** Who runs a todo: a person (menu) or the manager's agent (tool). */
export type TodoRunner = "user" | "manager";

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class TodoService {
  /** The last board update of each channel, so two changes at once do not post two boards. */
  private readonly boardUpdates = new Map<string, Promise<boolean | null>>();

  constructor(private readonly deps: TodoDeps) {}

  async add(channelId: string, text: string, runAt: Date | null = null): Promise<AddTodoResult> {
    const trimmed = text.trim();
    if (!trimmed) return { ok: false, reason: "empty" };
    if (trimmed.length > MAX_TODO_TEXT) return { ok: false, reason: "too-long" };
    const record = this.deps.registry.get(channelId);
    if (!record) return { ok: false, reason: "not-registered" };
    if (runAt && record.role === "manager") return { ok: false, reason: "manager-channel" };
    if (this.deps.registry.countTodos(channelId) >= MAX_TODOS) return { ok: false, reason: "full" };
    const todo = this.deps.registry.addTodo(channelId, trimmed, runAt ? runAt.toISOString() : null);
    return { ok: true, todo, pinned: await this.refreshBoard(channelId) };
  }

  /** One channel's todos by number, or every channel's. */
  list(channelId?: string): TodoRecord[] {
    return this.deps.registry.listTodos(channelId);
  }

  /** The channel's todo with that number; null when it has none. */
  find(channelId: string, number: number): TodoRecord | null {
    return this.deps.registry.findTodo(channelId, number);
  }

  /** Removes the todo and returns it; null when it is already gone. */
  async drop(id: number): Promise<TodoRecord | null> {
    const todo = this.deps.registry.getTodo(id);
    if (!todo || !this.deps.registry.removeTodo(id)) return null;
    await this.refreshBoard(todo.channelId);
    return todo;
  }

  /** Sets, changes or (null) clears the time a todo runs by itself, and refreshes the board. */
  async reschedule(id: number, runAt: Date | null): Promise<RescheduleResult> {
    const { registry } = this.deps;
    const todo = registry.getTodo(id);
    if (!todo) return { ok: false, reason: "not-found" };
    if (runAt && registry.get(todo.channelId)?.role === "manager") return { ok: false, reason: "manager-channel" };
    if (!registry.setTodoRunAt(id, runAt ? runAt.toISOString() : null)) return { ok: false, reason: "not-found" };
    await this.refreshBoard(todo.channelId);
    return { ok: true, todo: registry.getTodo(id)! };
  }

  /** Runs the todo's text in its channel, like a message of the person (or a task of the manager). */
  async run(id: number, by: TodoRunner): Promise<RunTodoResult> {
    const { registry, runner, sessionGate } = this.deps;
    const todo = registry.getTodo(id);
    if (!todo) return { kind: "not-found" };
    const channelId = todo.channelId;

    // A person waits for their own open session check, as with a message; a manager task does not.
    const pending = by === "user" ? sessionGate?.pendingKind(channelId) : undefined;
    if (pending) return { kind: "session-busy", todo, pending };
    const status = runner.status(channelId);
    if (status.state === "running" && status.queued) return { kind: "queue-full", todo };

    try {
      const shown = todo.text.length <= ANNOUNCE_MAX ? todo.text : `${todo.text.slice(0, ANNOUNCE_MAX - 1)}…`;
      await this.deps.announce(channelId, `▶ **할 일 실행** (${todo.number}번)\n${shown}`);
    } catch (err) {
      console.warn(`[todos] ${channelId} could not announce todo ${todo.number}:`, errorMessage(err));
      return { kind: "unreachable", todo };
    }
    // Only an idle channel's session is checked; a todo that waits runs right after the current work.
    const checked = sessionGate && runner.status(channelId).state === "idle"
      ? await sessionGate.check(channelId, todo.text, by)
      : {};
    if (checked.busy) return { kind: "session-busy", todo, pending: checked.busy };
    if (checked.cancelled) return { kind: "cancelled", todo };

    const result = runner.submit({ channelId, prompt: todo.text, origin: by, ...(checked.fresh && { fresh: checked.fresh }) });
    switch (result) {
      case "started":
      case "queued":
        registry.removeTodo(todo.id);
        await this.refreshBoard(channelId);
        return { kind: result, todo };
      case "queue-full":
      case "shutting-down":
        await this.deps.announce(channelId, "⚠️ 위 할 일은 실행되지 않아 목록에 남겨 뒀어요.")
          .catch((err) => console.warn(`[todos] ${channelId} could not take the announcement back:`, errorMessage(err)));
        return { kind: result, todo };
      default: {
        const unreachable: never = result;
        return unreachable;
      }
    }
  }

  /**
   * Brings the channel's board in line with its todos: edits it, posts it again when it is gone, removes
   * it when no todo is left. Never throws: the todo itself is already stored.
   * Returns whether a newly posted board was pinned; null when no new board was posted.
   */
  refreshBoard(channelId: string): Promise<boolean | null> {
    const previous = this.boardUpdates.get(channelId) ?? Promise.resolve(null);
    const update = previous.then(() => this.updateBoard(channelId)).catch((err) => {
      console.warn(`[todos] ${channelId} could not update the board:`, errorMessage(err));
      return null;
    });
    this.boardUpdates.set(channelId, update);
    void update.finally(() => {
      if (this.boardUpdates.get(channelId) === update) this.boardUpdates.delete(channelId);
    });
    return update;
  }

  private async updateBoard(channelId: string): Promise<boolean | null> {
    const { registry } = this.deps;
    const record = registry.get(channelId);
    if (!record) return null;
    const board = await this.deps.openBoard(channelId);
    if (!board) return null;
    const todos = registry.listTodos(channelId);
    const messageId = registry.getTodoBoardMessage(channelId);
    if (todos.length === 0) {
      if (messageId) {
        registry.setTodoBoardMessage(channelId, null);
        await board.remove(messageId);
      }
      return null;
    }
    const view = boardView(path.basename(record.projectPath), todos);
    if (messageId && await board.edit(messageId, view)) return null;
    const posted = await board.post(view);
    registry.setTodoBoardMessage(channelId, posted.messageId);
    return posted.pinned;
  }
}
