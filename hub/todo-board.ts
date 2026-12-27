// hub/todo-board.ts
// A channel's todos as a Discord message: the list and two menus (run, drop). Used for the pinned
// board and for the reply to `/todo list`.
import {
  ActionRowBuilder,
  EmbedBuilder,
  type GuildTextBasedChannel,
  StringSelectMenuBuilder,
} from "discord.js";
import type { TodoBoard, TodoBoardView } from "./todos.ts";

export type TodoMenuAction = "run" | "drop";

/** A menu's entries are todo IDs, so the menu itself only names the action. */
export function todoMenuId(action: TodoMenuAction): string {
  return `todo:${action}`;
}

export function parseTodoMenuId(customId: string): TodoMenuAction | null {
  return customId === "todo:run" ? "run" : customId === "todo:drop" ? "drop" : null;
}

const MENU_PLACEHOLDERS: Record<TodoMenuAction, string> = {
  run: "▶ 실행할 할 일",
  drop: "🗑 지울 할 일",
};
/** Discord's limit for an embed's description. */
const DESCRIPTION_MAX = 4096;

function menu(action: TodoMenuAction, view: TodoBoardView): ActionRowBuilder<StringSelectMenuBuilder> {
  return new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(todoMenuId(action))
      .setPlaceholder(MENU_PLACEHOLDERS[action])
      .addOptions(view.options.map((o) => ({ label: o.label, value: String(o.id) }))),
  );
}

/**
 * The view as a message payload. Typed loosely for the reason given at `ui` in interactive.ts
 * (two discord-api-types versions).
 */
// deno-lint-ignore no-explicit-any
export function boardMessage(view: TodoBoardView): { embeds: any[]; components: any[] } {
  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle(view.title)
    .setDescription(view.lines.join("\n").slice(0, DESCRIPTION_MAX))
    .setFooter({ text: "아래 메뉴에서 골라 실행하거나 지울 수 있어요 · 추가: /todo add" });
  return { embeds: [embed], components: [menu("run", view), menu("drop", view)] };
}

/** Discord's error code for a message that does not exist (any more). */
const UNKNOWN_MESSAGE = 10008;

function isUnknownMessage(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === UNKNOWN_MESSAGE;
}

/** The board of one channel. Other Discord errors than a missing message are thrown, so a board is not posted twice. */
export function openTodoBoard(channel: GuildTextBasedChannel): TodoBoard {
  return {
    async post(view) {
      const message = await channel.send({ ...boardMessage(view), allowedMentions: { parse: [] } });
      let pinned = true;
      try {
        await message.pin();
      } catch (err) {
        pinned = false;
        console.warn(`[todos] ${channel.id} could not pin the board:`, err instanceof Error ? err.message : err);
      }
      return { messageId: message.id, pinned };
    },
    async edit(messageId, view) {
      try {
        await channel.messages.edit(messageId, boardMessage(view));
        return true;
      } catch (err) {
        if (isUnknownMessage(err)) return false;
        throw err;
      }
    },
    async remove(messageId) {
      try {
        await channel.messages.delete(messageId);
      } catch (err) {
        if (!isUnknownMessage(err)) throw err;
      }
    },
  };
}
