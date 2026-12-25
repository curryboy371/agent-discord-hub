// discord/channel-post.ts
// Sends agent output to a channel: each post of discord/agent-posts.ts becomes one Discord message.
// Payloads are plain API objects: the discord.js builders bundle another discord-api-types version
// whose types do not match the send() signature.
import { ButtonStyle, ComponentType } from "discord.js";
import type { AgentMessage } from "../backends/types.ts";
import { type Post, postsFor } from "./agent-posts.ts";

export interface PostPayload {
  embeds: Array<{
    color: number;
    title: string;
    description?: string;
    fields?: Array<{ name: string; value: string; inline?: boolean }>;
    timestamp: string;
  }>;
  components?: Array<{
    type: ComponentType.ActionRow;
    components: Array<{ type: ComponentType.Button; style: ButtonStyle.Secondary; custom_id: string; label: string }>;
  }>;
  allowedMentions: { parse: [] };
}

/** What a channel needs to offer: a discord.js-style send. */
export interface PostTarget {
  send(payload: PostPayload): Promise<unknown>;
}

/** The payload of one post; an expand button joins a post whose content was cut. */
export function payloadOf(post: Post, now = new Date()): PostPayload {
  const payload: PostPayload = {
    embeds: [{ ...post.embed, timestamp: now.toISOString() }],
    allowedMentions: { parse: [] },
  };
  if (post.expandId) {
    payload.components = [{
      type: ComponentType.ActionRow,
      components: [{ type: ComponentType.Button, style: ButtonStyle.Secondary, custom_id: `expand:${post.expandId}`, label: "전체 보기" }],
    }];
  }
  return payload;
}

/** Posts agent messages to `target` in order. */
export function createAgentPoster(target: PostTarget): (messages: AgentMessage[]) => Promise<void> {
  return async (messages) => {
    for (const message of messages) {
      for (const post of postsFor(message)) await target.send(payloadOf(post));
    }
  };
}
