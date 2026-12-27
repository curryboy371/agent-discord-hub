// hub/todo-commands.ts
// `/todo add`, `/todo schedule` and `/todo list`, and the run and drop menus of a todo list. A project channel sees its
// own todos; a manager channel sees every channel's.
import {
  type ChatInputCommandInteraction,
  SlashCommandBuilder,
  type StringSelectMenuInteraction,
} from "discord.js";
import * as path from "https://deno.land/std@0.208.0/path/mod.ts";
import type { ChannelRecord, ChannelRegistry, TodoRecord } from "../registry/store.ts";
import { busyReply } from "./session-gate.ts";
import { boardMessage, parseTodoMenuId, todoMenuId } from "./todo-board.ts";
import { formatRunAt, parseRunAt } from "./todo-time.ts";
import { type AddTodoResult, boardView, MAX_TODO_TEXT, MAX_TODOS, type RunTodoResult, type TodoService } from "./todos.ts";

export { todoMenuId };

export interface TodoCommandDeps {
  registry: Pick<ChannelRegistry, "get" | "list" | "listTodos" | "getTodo">;
  todos: Pick<TodoService, "add" | "drop" | "run" | "find" | "reschedule">;
  allowedUserIds: ReadonlySet<string>;
}

export function buildTodoCommand() {
  const channelOption = "다른 프로젝트 채널 (매니저 채널에서만)";
  const atOption = "실행할 시각: 2026-12-30 09:00 또는 09:00 (봇이 도는 컴퓨터의 시간)";
  return new SlashCommandBuilder().setName("todo").setDescription("프로젝트 할 일: 쌓아 두고 나중에 실행하거나 지우기")
    .addSubcommand((s) =>
      s.setName("add").setDescription("할 일 추가 (시각을 정하면 그때 자동 실행)")
        .addStringOption((o) => o.setName("text").setDescription("나중에 실행할 내용").setRequired(true).setMaxLength(MAX_TODO_TEXT))
        .addChannelOption((o) => o.setName("channel").setDescription(channelOption))
        .addStringOption((o) => o.setName("at").setDescription(atOption))
    )
    .addSubcommand((s) =>
      s.setName("schedule").setDescription("할 일의 실행 시각 정하기 (시각을 비우면 예약 풀기)")
        .addIntegerOption((o) => o.setName("number").setDescription("할 일 번호").setRequired(true).setMinValue(1))
        .addStringOption((o) => o.setName("at").setDescription(atOption))
        .addChannelOption((o) => o.setName("channel").setDescription(channelOption))
    )
    .addSubcommand((s) =>
      s.setName("list").setDescription("할 일 보기 (매니저 채널에서는 전체)")
        .addChannelOption((o) => o.setName("channel").setDescription(channelOption))
    )
    .toJSON();
}

const NOT_REGISTERED = "이 채널은 등록되어 있지 않아요. `/register`로 먼저 등록해 주세요.";
const MANAGER_ONLY = "다른 채널의 할 일은 매니저 채널에서만 다룰 수 있어요.";
const GONE = "이미 실행했거나 지운 할 일이에요.";
const EMPTY = "할 일이 없어요. `/todo add`로 추가할 수 있어요.";
const PICK_A_CHANNEL = "실행하거나 지우려면 `/todo list channel:`로 프로젝트를 고르세요.";
const PIN_HINT = "(보드를 고정하지 못했어요. 봇에 메시지 고정 권한을 주면 채널의 고정 메시지에서 볼 수 있어요.)";
/** The all-channels list stays under Discord's 2000 characters with room for the closing hint. */
const ALL_LIST_MAX = 1800;
const ALL_LINE_MAX = 80;
const ADDED_TEXT_MAX = 200;
const BAD_TIME = "시각은 `2026-12-30 09:00` 또는 `09:00` 형식으로 적어 주세요 (24시간, 봇이 도는 컴퓨터의 시간).";
const PAST_TIME = "이미 지난 시각이에요. 앞으로의 시각을 적어 주세요.";

/** The `at` option as a time: null when it is empty; a message when it cannot be used. */
function readRunAt(text: string | null): { at: Date | null } | { error: string } {
  if (text === null || text.trim() === "") return { at: null };
  const parsed = parseRunAt(text, new Date());
  if (parsed.ok) return { at: parsed.at };
  return { error: parsed.reason === "past" ? PAST_TIME : BAD_TIME };
}

function folderOf(record: ChannelRecord): string {
  return path.basename(record.projectPath);
}

function cut(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/** The channel a command acts on: the one named (manager channels only), else the one it is typed in. */
function resolveTarget(
  deps: TodoCommandDeps,
  currentChannelId: string,
  namedChannelId: string | null,
): { current: ChannelRecord; target: ChannelRecord } | { error: string } {
  const current = deps.registry.get(currentChannelId);
  if (!current) return { error: NOT_REGISTERED };
  if (!namedChannelId || namedChannelId === currentChannelId) return { current, target: current };
  if (current.role !== "manager") return { error: MANAGER_ONLY };
  const target = deps.registry.get(namedChannelId);
  return target ? { current, target } : { error: "등록되지 않은 채널이에요." };
}

function addReply(result: AddTodoResult, folder: string | null): string {
  if (!result.ok) {
    switch (result.reason) {
      case "empty":
        return "할 일 내용을 적어 주세요.";
      case "too-long":
        return `할 일이 너무 길어요 (최대 ${MAX_TODO_TEXT}자).`;
      case "full":
        return `할 일이 가득 찼어요 (최대 ${MAX_TODOS}개). 실행하거나 지운 뒤 추가해 주세요.`;
      case "not-registered":
        return "등록되지 않은 채널이에요.";
      case "manager-channel":
        return "매니저 채널의 할 일에는 시각을 정할 수 없어요.";
      default: {
        const unreachable: never = result.reason;
        return unreachable;
      }
    }
  }
  const where = folder ? `**${folder}** ` : "";
  const when = result.todo.runAt ? `\n⏰ ${formatRunAt(result.todo.runAt)}에 자동으로 실행해요.` : "";
  const added = `${where}할 일 ${result.todo.number}번으로 추가했어요: ${cut(result.todo.text, ADDED_TEXT_MAX)}${when}`;
  return result.pinned === false ? `${added}\n${PIN_HINT}` : added;
}

function runReply(result: RunTodoResult): string {
  if (result.kind === "not-found") return GONE;
  const which = `할 일 ${result.todo.number}번`;
  switch (result.kind) {
    case "started":
      return `${which}을 시작했어요.`;
    case "queued":
      return `${which}은 지금 작업이 끝나면 이어서 해요.`;
    case "queue-full":
      return `실행 중인 작업과 대기 작업이 이미 있어서 ${which}은 목록에 남겨 뒀어요.`;
    case "shutting-down":
      return `봇이 재시작 중이라 ${which}은 목록에 남겨 뒀어요.`;
    case "unreachable":
      return `채널에 글을 올릴 수 없어 ${which}은 목록에 남겨 뒀어요.`;
    case "session-busy":
      return `${busyReply(result.pending)} ${which}은 목록에 남아 있어요.`;
    case "cancelled":
      return `세션 정리 질문이 취소되어 ${which}은 목록에 남겨 뒀어요.`;
    default: {
      const unreachable: never = result;
      return unreachable;
    }
  }
}

/** Every channel's todos as text, grouped by project folder, cut to fit one message. */
function allTodosText(channels: readonly ChannelRecord[], todos: readonly TodoRecord[]): string {
  const blocks: string[] = [];
  for (const channel of channels) {
    const own = todos.filter((t) => t.channelId === channel.channelId);
    if (own.length === 0) continue;
    blocks.push([`**${folderOf(channel)}** (${own.length})`, ...own.map((t) => `${t.number}. ${cut(t.text, ALL_LINE_MAX)}`)].join("\n"));
  }
  let body = blocks.join("\n\n");
  if (body.length > ALL_LIST_MAX) body = `${body.slice(0, ALL_LIST_MAX - 1)}…`;
  return `${body}\n\n${PICK_A_CHANNEL}`;
}

export async function handleTodoCommand(i: ChatInputCommandInteraction, deps: TodoCommandDeps): Promise<void> {
  if (!deps.allowedUserIds.has(i.user.id)) {
    await i.reply({ content: "허용된 사용자만 쓸 수 있어요.", ephemeral: true });
    return;
  }
  try {
    const resolved = resolveTarget(deps, i.channelId, i.options.getChannel("channel")?.id ?? null);
    if ("error" in resolved) {
      await i.reply({ content: resolved.error, ephemeral: true });
      return;
    }
    const { current, target } = resolved;
    const elsewhere = target.channelId !== current.channelId;
    const sub = i.options.getSubcommand();
    if (sub === "add") {
      const time = readRunAt(i.options.getString("at"));
      if ("error" in time) {
        await i.reply({ content: time.error, ephemeral: true });
        return;
      }
      // the board is posted and pinned before the answer, which can take longer than Discord waits
      await i.deferReply();
      const result = await deps.todos.add(target.channelId, i.options.getString("text", true), time.at);
      await i.editReply(addReply(result, elsewhere ? folderOf(target) : null));
      return;
    }
    if (sub === "schedule") {
      const number = i.options.getInteger("number", true);
      const todo = deps.todos.find(target.channelId, number);
      if (!todo) {
        await i.reply({ content: `${number}번 할 일이 없어요.`, ephemeral: true });
        return;
      }
      const time = readRunAt(i.options.getString("at"));
      if ("error" in time) {
        await i.reply({ content: time.error, ephemeral: true });
        return;
      }
      await i.deferReply();
      const result = await deps.todos.reschedule(todo.id, time.at);
      if (!result.ok) {
        await i.editReply(result.reason === "manager-channel" ? "매니저 채널의 할 일에는 시각을 정할 수 없어요." : GONE);
      } else if (result.todo.runAt) {
        await i.editReply(`할 일 ${number}번을 ⏰ ${formatRunAt(result.todo.runAt)}에 자동으로 실행해요.`);
      } else {
        await i.editReply(`할 일 ${number}번의 예약을 풀었어요. 목록에는 그대로 남아 있어요.`);
      }
      return;
    }
    if (sub === "list") {
      // a manager channel without a named channel: everything, as text
      if (current.role === "manager" && !elsewhere && !i.options.getChannel("channel")) {
        const todos = deps.registry.listTodos();
        await i.reply({ content: todos.length === 0 ? EMPTY : allTodosText(deps.registry.list(), todos), ephemeral: true });
        return;
      }
      const todos = deps.registry.listTodos(target.channelId);
      if (todos.length === 0) {
        await i.reply({ content: EMPTY, ephemeral: true });
        return;
      }
      await i.reply({ ...boardMessage(boardView(folderOf(target), todos)), ephemeral: true });
      return;
    }
    await i.reply({ content: `알 수 없는 명령이에요: /todo ${sub}`, ephemeral: true });
  } catch (err) {
    console.error("[todo]", err);
    const detail = err instanceof Error ? err.message : String(err);
    const content = `명령을 처리하지 못했어요: ${detail}`;
    if (i.deferred) await i.editReply(content).catch(() => {});
    else if (!i.replied) await i.reply({ content, ephemeral: true }).catch(() => {});
  }
}

/** Handles a pick in a todo list's run or drop menu; false when the menu is not one of them. */
export async function handleTodoMenu(i: StringSelectMenuInteraction, deps: TodoCommandDeps): Promise<boolean> {
  const action = parseTodoMenuId(i.customId);
  if (!action) return false;
  if (!deps.allowedUserIds.has(i.user.id)) {
    await i.reply({ content: "이 메뉴는 허용된 사용자만 쓸 수 있어요.", ephemeral: true });
    return true;
  }
  const id = Number(i.values[0]);
  const todo = Number.isInteger(id) ? deps.registry.getTodo(id) : null;
  // The pick names a todo by ID; it must belong to this channel unless this is a manager channel.
  if (todo && todo.channelId !== i.channelId && deps.registry.get(i.channelId)?.role !== "manager") {
    await i.reply({ content: MANAGER_ONLY, ephemeral: true });
    return true;
  }
  // running may wait for a session question, far longer than Discord waits for an answer
  await i.deferReply({ ephemeral: true });
  try {
    if (!todo) {
      await i.editReply(GONE);
    } else if (action === "run") {
      await i.editReply(runReply(await deps.todos.run(todo.id, "user")));
    } else {
      const dropped = await deps.todos.drop(todo.id);
      await i.editReply(dropped ? `할 일 ${dropped.number}번을 지웠어요.` : GONE);
    }
  } catch (err) {
    console.error("[todo]", err);
    await i.editReply(`처리하지 못했어요: ${err instanceof Error ? err.message : String(err)}`).catch(() => {});
  }
  return true;
}
