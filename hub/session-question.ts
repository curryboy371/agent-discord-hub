// hub/session-question.ts
// The session question in Discord: an embed with the reason and three buttons that only
// allowed people can press. No choice within the wait counts as "continue". Kept apart from
// interactive.ts, which holds the prompts of a running job; this one is asked before a job starts.
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
  EmbedBuilder,
  type MessageComponentInteraction,
} from "discord.js";
import { allowedClickFilter, type InteractiveChannel, ui } from "./interactive.ts";
import {
  ANSWER_WAIT_MS,
  describeSessionQuestion,
  SESSION_CHOICE_LABELS,
  type SessionChoice,
  type SessionQuestionView,
} from "./session-hygiene.ts";

export interface SessionQuestionDeps {
  allowedUserIds: ReadonlySet<string>;
  /** Default ANSWER_WAIT_MS. */
  waitMs?: number;
}

const CHOICES: readonly SessionChoice[] = ["continue", "summarize", "clear"];
const STYLES: Record<SessionChoice, ButtonStyle> = {
  continue: ButtonStyle.Primary,
  summarize: ButtonStyle.Secondary,
  clear: ButtonStyle.Danger,
};
const BUTTON_PREFIX = "session";

export const SESSION_QUESTION_TITLE = "세션을 정리할까요?";
export const SESSION_QUESTION_FOOTER = "30분 안에 고르지 않으면 이어서 진행해요.";
export const SESSION_QUESTION_EXPIRED = "⌛ 30분 동안 선택이 없어 이어서 진행했어요";
export const SESSION_QUESTION_CANCELLED = "🛑 /stop으로 질문을 닫고 요청을 취소했어요";

/** The choice a button ID names, when it belongs to the question with this nonce. */
export function parseSessionButtonId(customId: string, nonce: string): SessionChoice | null {
  const [prefix, id, choice] = customId.split(":");
  if (prefix !== BUTTON_PREFIX || id !== nonce) return null;
  return (CHOICES as readonly string[]).includes(choice) ? choice as SessionChoice : null;
}

/**
 * Posts the question and waits for a choice. Rejects when the question cannot be posted. When `signal`
 * aborts (`/stop` cancelled the request), the question is closed as cancelled, its buttons removed, and
 * the result is "cancelled", also when a click arrived at the same time.
 */
export async function askSessionQuestion(
  channel: InteractiveChannel,
  view: SessionQuestionView,
  deps: SessionQuestionDeps,
  signal?: AbortSignal,
): Promise<SessionChoice | "cancelled"> {
  if (signal?.aborted) return "cancelled";
  const embed = new EmbedBuilder()
    .setColor(0xff9900)
    .setTitle(SESSION_QUESTION_TITLE)
    .setDescription(describeSessionQuestion(view))
    .setFooter({ text: SESSION_QUESTION_FOOTER })
    .setTimestamp();
  const nonce = crypto.randomUUID().slice(0, 8);
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    ...CHOICES.map((choice) =>
      new ButtonBuilder()
        .setCustomId(`${BUTTON_PREFIX}:${nonce}:${choice}`)
        .setLabel(SESSION_CHOICE_LABELS[choice])
        .setStyle(STYLES[choice])
    ),
  );
  const msg = await channel.send(ui(embed, row));
  const closeCancelled = async (interaction: MessageComponentInteraction | null): Promise<"cancelled"> => {
    const closed = ui(embed.setColor(0x808080).setFooter({ text: SESSION_QUESTION_CANCELLED }));
    try {
      await (interaction ? interaction.update(closed) : msg.edit(closed));
    } catch (err) {
      console.warn(`[session] ${channel.id} failed to mark the question cancelled:`, err);
    }
    console.log(`[session] ${channel.id} question (${view.kind}) — cancelled`);
    return "cancelled";
  };
  // cancelled while the question was being posted
  if (signal?.aborted) return await closeCancelled(null);
  const collector = msg.createMessageComponentCollector({
    componentType: ComponentType.Button,
    filter: allowedClickFilter(deps.allowedUserIds),
    max: 1,
    time: deps.waitMs ?? ANSWER_WAIT_MS,
  });
  const onAbort = () => collector.stop("cancelled");
  signal?.addEventListener("abort", onAbort, { once: true });
  const interaction = await new Promise<MessageComponentInteraction | null>((resolve) => {
    collector.on("collect", (i) => resolve(i));
    collector.on("end", () => resolve(null));
  });
  signal?.removeEventListener("abort", onAbort);
  if (signal?.aborted) return await closeCancelled(interaction);
  if (!interaction) {
    try {
      await msg.edit(ui(embed.setColor(0x808080).setFooter({ text: SESSION_QUESTION_EXPIRED })));
    } catch (err) {
      console.warn(`[session] ${channel.id} failed to mark the question expired:`, err);
    }
    // cancelled while the expired mark was being posted: nothing runs, so show the cancel instead
    if (signal?.aborted) return await closeCancelled(null);
    console.log(`[session] ${channel.id} question (${view.kind}) — no choice, continuing`);
    return "continue";
  }
  const choice = parseSessionButtonId(interaction.customId, nonce) ?? "continue";
  embed.setColor(0x00ff00).setFooter({ text: `✅ ${SESSION_CHOICE_LABELS[choice]} — ${interaction.user.username}` });
  try {
    await interaction.update(ui(embed));
  } catch (err) {
    console.warn(`[session] ${channel.id} failed to update the question:`, err);
  }
  // cancelled while the press was being acknowledged: nothing runs, so show the cancel instead
  if (signal?.aborted) return await closeCancelled(null);
  console.log(`[session] ${channel.id} question (${view.kind}) — ${choice}`);
  return choice;
}
