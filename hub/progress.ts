// hub/progress.ts
// One status message per job: "⏳ <activity> (elapsed)" edited in place. The final answer is a new
// message (an edit does not mark the channel unread in Discord) and the status message is removed.
import type { GuildTextBasedChannel, Message } from "discord.js";
import type { AgentMessage } from "../backends/types.ts";

const EMBED_LIMIT = 4000;
const TICK_MS = 5000;

export interface ProgressTracker {
  update(activity: string): void;
  /**
   * Post the final answer as a new message, then remove the status message.
   * Resolves to false when the answer could not be posted (the status message then stays).
   */
  finish(text: string): Promise<boolean>;
  /** Remove the status message (job failed or stopped; the runner posts its own notice). */
  clear(): Promise<void>;
}

function toolActivity(name: string, file: string): string {
  switch (name) {
    case "Bash":
      return "Running command";
    case "Read":
      return `Reading files${file}`;
    case "Edit":
    case "Write":
    case "MultiEdit":
      return `Editing${file}`;
    case "Grep":
    case "Glob":
      return "Searching";
    case "AskUserQuestion":
      return "Waiting for your answer";
    default:
      return `Using ${name}`;
  }
}

/** Short activity label for an agent message, or null when it does not change the status. */
export function activityOf(msg: AgentMessage): string | null {
  switch (msg.type) {
    case "thinking":
      return "Thinking...";
    case "tool_use": {
      const name: string = msg.metadata?.name ?? "tool";
      const input = msg.metadata?.input ?? {};
      const file = typeof input.file_path === "string" ? ` \`${input.file_path.split("/").pop()}\`` : "";
      return toolActivity(name, file);
    }
    default:
      return null;
  }
}

function formatElapsed(ms: number): string {
  const s = Math.floor(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

const FENCE_LINE = /^\s*(?:```|~~~)\s*([\w+#.-]{0,20})/;
const FENCE_CLOSE = "\n```";

/**
 * Split markdown into parts of at most `limit` characters. Cuts at a line end where one is near,
 * and keeps code fences balanced: a part that ends inside a code block closes it, and the next
 * part reopens it with the same language, so no part renders code as text or text as code.
 */
export function splitMarkdown(text: string, limit: number): string[] {
  const parts: string[] = [];
  let rest = text;
  let reopen = "";
  while (reopen.length + rest.length > limit) {
    const room = limit - reopen.length - FENCE_CLOSE.length;
    let cut = rest.lastIndexOf("\n", room);
    if (cut < room / 2) {
      cut = room;
      // never cut a surrogate pair in half
      const before = rest.charCodeAt(cut - 1);
      if (before >= 0xd800 && before <= 0xdbff) cut--;
    }
    const body = reopen + rest.slice(0, cut);
    rest = rest.slice(rest[cut] === "\n" ? cut + 1 : cut);

    let openFence: string | null = null;
    for (const line of body.split("\n")) {
      const fence = FENCE_LINE.exec(line);
      if (fence) openFence = openFence === null ? fence[1] : null;
    }
    parts.push(openFence === null ? body : body + FENCE_CLOSE);
    reopen = openFence === null ? "" : `\`\`\`${openFence}\n`;
  }
  if (rest.trim()) parts.push(reopen + rest);
  return parts;
}

/** `onStatusMessage` gets the ID of the status message once it is posted. */
export function createProgressTracker(
  channel: GuildTextBasedChannel,
  onStatusMessage?: (messageId: string) => void,
): ProgressTracker {
  const started = Date.now();
  let activity = "Thinking...";
  let message: Message | null = null;
  let done = false;
  // serialize Discord calls so edits never race the first send or the final answer
  let chain: Promise<unknown> = Promise.resolve();
  const enqueue = (fn: () => Promise<unknown>) => {
    chain = chain.then(fn).catch((err) => console.warn("[progress] discord call failed:", err));
    return chain;
  };

  // At most one status update waits in the chain. While Discord is slow or unreachable every call
  // takes its full timeout; queuing one edit per tick would pile up and hold back the final answer.
  let renderQueued = false;
  const render = () => {
    if (done || renderQueued) return;
    renderQueued = true;
    enqueue(async () => {
      renderQueued = false;
      const content = `⏳ ${activity} (${formatElapsed(Date.now() - started)})`;
      if (message) {
        await message.edit({ content });
      } else {
        message = await channel.send({ content, allowedMentions: { parse: [] } });
        onStatusMessage?.(message.id);
      }
    });
  };

  render();
  const timer = setInterval(render, TICK_MS);

  return {
    update(next) {
      if (next === activity) return;
      activity = next;
      render();
    },
    async finish(text) {
      done = true;
      clearInterval(timer);
      const chunks = splitMarkdown(text.trim() || "(응답 없음)", EMBED_LIMIT);
      let posted = false;
      await enqueue(async () => {
        for (let i = 0; i < chunks.length; i++) {
          const title = chunks.length > 1 ? `✅ Task Complete (${i + 1}/${chunks.length})` : "✅ Task Complete";
          const payload = { content: "", embeds: [{ color: 0x00ff00, title, description: chunks[i] }] };
          await channel.send({ ...payload, allowedMentions: { parse: [] } });
        }
        posted = true;
        if (message) await message.delete();
      });
      return posted;
    },
    async clear() {
      done = true;
      clearInterval(timer);
      await enqueue(async () => {
        if (message) await message.delete();
      });
    },
  };
}
