// discord/agent-posts.ts
// Agent output as plain Discord posts (an embed, optionally an "expand" button for cut content).
// Pure: discord/channel-post.ts turns posts into discord.js payloads.
import type { AgentMessage } from "../backends/types.ts";

/** Discord's limit for an embed description. */
const DESCRIPTION_MAX = 4096;
/** Room kept free in a description for a title-free code fence and a cut mark. */
const TEXT_CHUNK = DESCRIPTION_MAX - 96;
/** Tool input and result previews: at most this many lines and characters. */
const PREVIEW_LINES = 12;
const PREVIEW_CHARS = 900;
/** How many full texts the expand buttons can still show; the oldest go first. */
const EXPAND_KEPT = 200;

export interface PostEmbed {
  color: number;
  title: string;
  description?: string;
  fields?: Array<{ name: string; value: string; inline?: boolean }>;
}

export interface Post {
  embed: PostEmbed;
  /** Set when the embed shows a cut version: the button's ID suffix for `fullTexts`. */
  expandId?: string;
}

/** Full texts behind expand buttons, by ID (hub/buttons.ts reads them). */
export const fullTexts = new Map<string, string>();

function remember(id: string, text: string): string {
  fullTexts.set(id, text);
  while (fullTexts.size > EXPAND_KEPT) fullTexts.delete(fullTexts.keys().next().value!);
  return id;
}

/** Cuts `text` into pieces of at most `size` UTF-16 units, never inside a surrogate pair. */
export function chunkText(text: string, size: number): string[] {
  const pieces: string[] = [];
  let piece = "";
  for (const ch of text) {
    if (piece.length + ch.length > size) {
      pieces.push(piece);
      piece = "";
    }
    piece += ch;
  }
  if (piece) pieces.push(piece);
  return pieces;
}

/** The first lines of `text` within the preview limits, and whether anything was left out. */
export function preview(text: string, lines = PREVIEW_LINES, chars = PREVIEW_CHARS): { shown: string; cut: boolean } {
  const all = text.split("\n");
  let shown = all.slice(0, lines).join("\n");
  let cut = all.length > lines;
  if (shown.length > chars) {
    shown = [...shown].slice(0, chars).join("") + "…";
    cut = true;
  }
  return { shown, cut };
}

const fence = (body: string, lang = "") => "```" + lang + "\n" + body.replaceAll("```", "``\u200b`") + "\n```";

/** Long text split into numbered embeds. */
function textPosts(text: string, title: string, color: number): Post[] {
  const parts = chunkText(text, TEXT_CHUNK);
  return parts.map((part, i) => ({
    embed: { color, title: parts.length > 1 ? `${title} ${i + 1}/${parts.length}` : title, description: part },
  }));
}

/** A code preview with an expand button when it was cut. */
function codePost(title: string, color: number, body: string, lang: string, idPrefix: string): Post {
  const { shown, cut } = preview(body);
  const post: Post = { embed: { color, title, description: fence(shown, lang) } };
  if (cut) post.expandId = remember(`${idPrefix}-${crypto.randomUUID()}`, body);
  return post;
}

function oneLine(value: unknown): string {
  return typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value);
}

/** Tool results often carry reminder blocks for the model only; they are not shown. */
function visibleResult(content: string): string {
  return content.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").replace(/\n{3,}/g, "\n\n").trim();
}

function capitalized(word: string): string {
  return word ? word[0].toUpperCase() + word.slice(1) : word;
}

/** The posts for one agent message; empty when it has nothing worth showing. */
export function postsFor(msg: AgentMessage): Post[] {
  const meta = msg.metadata ?? {};
  switch (msg.type) {
    case "text":
      return textPosts(msg.content, "💬 답변", 0x2ecc71);
    case "thinking":
      return textPosts(msg.content, "💭 생각", 0x8e44ad);
    case "tool_use": {
      const input = JSON.stringify(meta.input ?? {}, null, 2);
      return [codePost(`🔧 ${meta.name ?? "도구"}`, 0x3498db, input, "json", "tool")];
    }
    case "tool_result": {
      const body = visibleResult(msg.content);
      return body ? [codePost("📄 도구 결과", 0x1abc9c, body, "", "result")] : [];
    }
    case "permission_denied": {
      const tool = oneLine(meta.toolName) || "도구";
      const { shown } = preview(JSON.stringify(meta.toolInput ?? {}, null, 2), 6, 500);
      return [{
        embed: {
          color: 0xe74c3c,
          title: `⛔ 거부됨 · ${tool}`,
          description: "권한 설정 때문에 이 도구를 쓰지 못했어요.",
          fields: [{ name: "입력", value: fence(shown, "json") }],
        },
      }];
    }
    case "system": {
      // only the end of a run is worth a post; start-up and status messages are noise in a channel
      if (meta.subtype !== "completion" && meta.subtype !== "error") return [];
      const fields: NonNullable<PostEmbed["fields"]> = [];
      if (typeof meta.duration_ms === "number") fields.push({ name: "걸린 시간", value: `${(meta.duration_ms / 1000).toFixed(1)}초`, inline: true });
      if (meta.subtype === "error" && meta.sdkSubtype) fields.push({ name: "이유", value: `\`${oneLine(meta.sdkSubtype)}\``, inline: true });
      return [{
        embed: {
          color: meta.subtype === "completion" ? 0x2ecc71 : 0xe67e22,
          title: meta.subtype === "completion" ? "✅ 끝" : "⚠️ 오류로 끝남",
          ...(fields.length > 0 && { fields }),
        },
      }];
    }
    case "task_started":
      return [{ embed: { color: 0x5865f2, title: "🧩 하위 작업 시작", description: oneLine(meta.description) || msg.content || "-" } }];
    case "task_notification": {
      const status = oneLine(meta.status) || "unknown";
      const color = status === "completed" ? 0x2ecc71 : status === "failed" ? 0xe74c3c : 0xf1c40f;
      const summary = oneLine(meta.summary) || msg.content || "-";
      return [{ embed: { color, title: `🧩 하위 작업 ${capitalized(status)}`, description: chunkText(summary, TEXT_CHUNK)[0] } }];
    }
    case "tool_progress": {
      const seconds = Number(meta.elapsedSeconds ?? 0);
      if (seconds < 5) return [];
      return [{ embed: { color: 0x95a5a6, title: `⏳ ${oneLine(meta.toolName) || "도구"} 실행 중`, description: `${seconds.toFixed(0)}초째` } }];
    }
    case "tool_summary":
      return msg.content ? [{ embed: { color: 0x00bcd4, title: "🧾 도구 요약", description: chunkText(msg.content, TEXT_CHUNK)[0] } }] : [];
    case "other": {
      const json = JSON.stringify(meta && Object.keys(meta).length > 0 ? meta : msg.content, null, 2);
      return [codePost("📦 기타 출력", 0x7f8c8d, json, "json", "other")];
    }
    default: {
      const unreachable: never = msg.type;
      return unreachable;
    }
  }
}
