// discord/mention-gate.ts
// Decides whether a Discord message is a command for this bot.
// Only an explicit <@botId> / <@!botId> in the message text counts:
// reply pings, @everyone/@here and role mentions never trigger a command.

export type SenderKind = "user" | "agent";
export type IgnoreReason = "self" | "no-mention" | "not-allowed";

export interface GateInput {
  botUserId: string;
  authorId: string;
  content: string;
  allowedUserIds: ReadonlySet<string>;
  agentBotIds: ReadonlySet<string>;
}

export type GateResult =
  | { kind: "ignore"; reason: IgnoreReason }
  | { kind: "command"; prompt: string; sender: SenderKind };

function mentionPattern(botUserId: string): RegExp {
  return new RegExp(`<@!?${botUserId}>`, "g");
}

export function evaluateMessage(input: GateInput): GateResult {
  if (input.authorId === input.botUserId) return { kind: "ignore", reason: "self" };
  if (!mentionPattern(input.botUserId).test(input.content)) {
    return { kind: "ignore", reason: "no-mention" };
  }

  let sender: SenderKind;
  if (input.allowedUserIds.has(input.authorId)) sender = "user";
  else if (input.agentBotIds.has(input.authorId)) sender = "agent";
  else return { kind: "ignore", reason: "not-allowed" };

  const prompt = input.content.replace(mentionPattern(input.botUserId), "").trim();
  return { kind: "command", prompt, sender };
}
