// hub/interactive.ts
// Per-channel Discord UI for permission prompts and agent questions.
// Buttons can only be pressed by ALLOWED_USER_IDS; questions also accept an @mention text answer.
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
  EmbedBuilder,
  type GuildTextBasedChannel,
  type Message,
  type MessageComponentInteraction,
} from "discord.js";
import type {
  QuestionCallback,
  AgentQuestions,
  AgentQuestion,
  PermissionRequestCallback,
} from "../backends/types.ts";
import type { PendingAnswers } from "./pending-answers.ts";
import { buildPermissionEmbed } from "./permission-embed.ts";

/** Parses an `pick:<question>:<option>` button ID; null when the ID has another shape. */
function parsePickButton(customId: string): { questionIndex: number; optionIndex: number } | null {
  const match = customId.match(/^pick:(\d+):(\d+)$/);
  if (!match) return null;
  return { questionIndex: Number(match[1]), optionIndex: Number(match[2]) };
}

/** Parses an `pick-done:<question>` button ID; null when the ID has another shape. */
function parseDoneButton(customId: string): { questionIndex: number } | null {
  const match = customId.match(/^pick-done:(\d+)$/);
  if (!match) return null;
  return { questionIndex: Number(match[1]) };
}

export type JobOrigin = "user" | "agent" | "manager" | "schedule";
export type InteractiveChannel = GuildTextBasedChannel;

export interface InteractiveDeps {
  allowedUserIds: ReadonlySet<string>;
  pendingAnswers: PendingAnswers;
}

/** Ping the human users when the job was not started by a human. */
export function mentionPrefix(origin: JobOrigin, allowedUserIds: ReadonlySet<string>): string {
  switch (origin) {
    case "user":
      return "";
    case "agent":
    case "manager":
    case "schedule":
      return [...allowedUserIds].map((id) => `<@${id}>`).join(" ");
    default: {
      const unreachable: never = origin;
      return unreachable;
    }
  }
}

// discord.js 14.14.1 bundles discord-api-types 0.37 while @discordjs/builders pulls 0.38,
// so builder instances do not type-check as message payloads. Behavior is unchanged.
// deno-lint-ignore no-explicit-any
export function ui(embed: EmbedBuilder, row?: ActionRowBuilder<ButtonBuilder>): { embeds: any[]; components: any[] } {
  return { embeds: [embed], components: row ? [row] : [] };
}

export function allowedClickFilter(allowedUserIds: ReadonlySet<string>) {
  return (i: MessageComponentInteraction): boolean => {
    if (allowedUserIds.has(i.user.id)) return true;
    void i.reply({ content: "이 버튼은 허용된 사용자만 누를 수 있어요.", ephemeral: true }).catch(() => {});
    return false;
  };
}

/** Resolves to `true` when the signal aborts; `dispose` removes the listener. */
function abortWatch(signal: AbortSignal): { promise: Promise<true>; dispose: () => void } {
  let dispose = () => {};
  const promise = new Promise<true>((resolve) => {
    if (signal.aborted) return resolve(true);
    const onAbort = () => resolve(true);
    signal.addEventListener("abort", onAbort, { once: true });
    dispose = () => signal.removeEventListener("abort", onAbort);
  });
  return { promise, dispose };
}

/** Mark a prompt message as no longer answerable; failures are only logged. */
async function markExpired(msg: Message, embed: EmbedBuilder, label: string): Promise<void> {
  try {
    await msg.edit(ui(embed.setColor(0x808080).setFooter({ text: label })));
  } catch (err) {
    console.warn("[interactive] failed to mark prompt expired:", err);
  }
}

const EXPIRED_LABEL = "⌛ 작업이 끝나 더 이상 답할 수 없어요";

/** `label` names the backend in the prompt ("<label> wants to ..."). */
export function createPermissionPrompter(
  channel: InteractiveChannel,
  origin: JobOrigin,
  deps: InteractiveDeps,
  signal: AbortSignal,
  label: string,
): PermissionRequestCallback {
  return async (toolName, toolInput) => {
    const data = buildPermissionEmbed(toolName, toolInput, label);
    const embed = new EmbedBuilder()
      .setColor(data.color)
      .setTitle(data.title)
      .setDescription(data.description)
      .setFooter({ text: data.footer.text })
      .setTimestamp();
    for (const field of data.fields) embed.addFields(field);

    const nonce = crypto.randomUUID().slice(0, 8);
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`perm-req:${nonce}:allow`).setLabel("✅ Allow").setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`perm-req:${nonce}:deny`).setLabel("❌ Deny").setStyle(ButtonStyle.Danger),
    );

    const mention = mentionPrefix(origin, deps.allowedUserIds);
    const msg = await channel.send({ ...(mention && { content: mention }), ...ui(embed, row) });
    const collector = msg.createMessageComponentCollector({
      componentType: ComponentType.Button,
      filter: allowedClickFilter(deps.allowedUserIds),
      max: 1,
    });
    const abort = abortWatch(signal);
    void abort.promise.then(() => collector.stop("aborted"));
    const interaction = await new Promise<MessageComponentInteraction | null>((resolve) => {
      collector.on("collect", (i) => resolve(i));
      collector.on("end", () => resolve(null));
    });
    abort.dispose();
    if (!interaction) {
      await markExpired(msg, embed, EXPIRED_LABEL);
      console.log(`[PermissionRequest] ${channel.id} ${toolName} — EXPIRED`);
      return false;
    }

    const allowed = interaction.customId.endsWith(":allow");
    embed
      .setColor(allowed ? 0x00ff00 : 0xff4444)
      .setFooter({ text: `${allowed ? "✅ Allowed" : "❌ Denied"} by ${interaction.user.username}` });
    try {
      await interaction.update(ui(embed));
    } catch (err) {
      console.warn(`[PermissionRequest] ${channel.id} failed to update message:`, err);
    }
    console.log(`[PermissionRequest] ${channel.id} ${toolName} — ${allowed ? "ALLOWED" : "DENIED"}`);
    return allowed;
  };
}

/** Cut text to a Discord length limit; never returns an empty string (Discord rejects empty fields). */
function clip(text: string | undefined, max: number, fallback = "\u200b"): string {
  const value = text?.trim() || fallback;
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

// Discord rejects the whole message when one part is too long or empty, and the question would then be
// denied as if nobody answered. The limits below also keep the embed under its 6000-character total.
const TITLE_MAX = 256;
const QUESTION_MAX = 2000;
const OPTION_NAME_MAX = 256;
const OPTION_VALUE_MAX = 600;
const BUTTON_LABEL_MAX = 80;
const ANSWER_FOOTER_MAX = 300;

function buildQuestionEmbed(q: AgentQuestion): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setColor(0xff9900)
    .setTitle(clip(`질문 — ${q.header ?? ""}`, TITLE_MAX))
    .setDescription(clip(q.question, QUESTION_MAX, "(질문 내용 없음)"))
    .setFooter({
      text: q.options.length === 0
        ? "봇을 @태그해 답을 글로 보내 주세요."
        : q.multiSelect
        ? "여러 개 고른 뒤 ✅ Confirm을 누르거나, 봇을 @태그해 답을 글로 보내 주세요."
        : "버튼을 누르거나, 봇을 @태그해 답을 글로 보내 주세요.",
    })
    .setTimestamp();
  q.options.forEach((option, oi) => {
    embed.addFields({
      name: clip(`${oi + 1}. ${option.label ?? ""}`, OPTION_NAME_MAX),
      value: clip(option.description, OPTION_VALUE_MAX),
      inline: true,
    });
  });
  return embed;
}

/** No row for a question without options: Discord rejects an empty button row. */
function buildQuestionRow(q: AgentQuestion, qi: number): ActionRowBuilder<ButtonBuilder> | undefined {
  if (q.options.length === 0) return undefined;
  const row = new ActionRowBuilder<ButtonBuilder>();
  q.options.forEach((option, oi) => {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`pick:${qi}:${oi}`)
        .setLabel(clip(option.label, BUTTON_LABEL_MAX, `${oi + 1}`))
        .setStyle(ButtonStyle.Primary),
    );
  });
  if (q.multiSelect) {
    row.addComponents(
      new ButtonBuilder().setCustomId(`pick-done:${qi}`).setLabel("✅ Confirm").setStyle(ButtonStyle.Success),
    );
  }
  return row;
}

function collectButtonAnswer(
  msg: Message,
  q: AgentQuestion,
  qi: number,
  embed: EmbedBuilder,
  row: ActionRowBuilder<ButtonBuilder>,
  allowedUserIds: ReadonlySet<string>,
): { promise: Promise<string>; stop: () => void } {
  const collector = msg.createMessageComponentCollector({
    componentType: ComponentType.Button,
    filter: allowedClickFilter(allowedUserIds),
  });
  const selected: string[] = [];
  // The click is the answer. Acknowledging it to Discord comes second and may fail (slow or dead
  // connection, expired interaction); a failed acknowledgement must not throw the answer away.
  const acknowledge = (ack: Promise<unknown>) => {
    ack.catch((err) => console.warn("[question] failed to acknowledge a click:", err));
  };
  const promise = new Promise<string>((resolve) => {
    collector.on("collect", (i) => {
      if (parseDoneButton(i.customId)?.questionIndex === qi) {
        if (selected.length > 0) resolve(selected.join(", "));
        acknowledge(i.deferUpdate());
        return;
      }
      const parsed = parsePickButton(i.customId);
      const label = parsed && parsed.questionIndex === qi ? q.options[parsed.optionIndex]?.label : undefined;
      if (label === undefined) {
        acknowledge(i.deferUpdate());
        return;
      }
      if (!q.multiSelect) {
        resolve(label);
        acknowledge(i.deferUpdate());
        return;
      }
      // a second click on a chosen option takes it back
      const at = selected.indexOf(label);
      if (at >= 0) selected.splice(at, 1);
      else selected.push(label);
      const chosen = selected.length > 0 ? selected.join(", ") : "없음";
      acknowledge(i.update(ui(embed.setFooter({ text: clip(`선택: ${chosen} — 다 고르면 ✅ Confirm`, 2048) }), row)));
    });
  });
  return { promise, stop: () => collector.stop("answered") };
}

export function createQuestionPrompter(
  channel: InteractiveChannel,
  origin: JobOrigin,
  deps: InteractiveDeps,
  signal: AbortSignal,
): QuestionCallback {
  return async (input: AgentQuestions) => {
    const answers: Record<string, string> = {};
    const mention = mentionPrefix(origin, deps.allowedUserIds);

    for (let qi = 0; qi < input.questions.length; qi++) {
      const q = input.questions[qi];
      const embed = buildQuestionEmbed(q);
      const row = buildQuestionRow(q, qi);
      const msg = await channel.send({ ...(mention && { content: mention }), ...ui(embed, row) });

      const buttons = row ? collectButtonAnswer(msg, q, qi, embed, row, deps.allowedUserIds) : undefined;
      const text = deps.pendingAnswers.wait(channel.id);
      const abort = abortWatch(signal);
      try {
        const answer = await Promise.race([...(buttons ? [buttons.promise] : []), text.promise, abort.promise]);
        if (answer === true) {
          await markExpired(msg, embed, EXPIRED_LABEL);
          return answers;
        }
        buttons?.stop();
        text.cancel();
        answers[q.question] = answer;
        try {
          await msg.edit(ui(embed.setColor(0x00ff00).setFooter({ text: clip(`✅ 답변: ${answer}`, ANSWER_FOOTER_MAX) })));
        } catch (err) {
          console.warn(`[question] ${channel.id} failed to edit message:`, err);
        }
      } finally {
        buttons?.stop();
        text.cancel();
        abort.dispose();
      }
    }

    console.log(`[question] ${channel.id} answers: ${JSON.stringify(answers)}`);
    return answers;
  };
}
