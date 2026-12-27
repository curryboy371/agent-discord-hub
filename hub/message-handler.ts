// hub/message-handler.ts
// Turns @mention messages into channel jobs (or answers to a waiting question).
import type { Message, MessageMentionOptions } from "discord.js";
import * as path from "https://deno.land/std@0.208.0/path/mod.ts";
import { evaluateMessage } from "../discord/mention-gate.ts";
import type { ChannelRegistry } from "../registry/store.ts";
import type { HubConfig } from "./config.ts";
import type { PendingAnswers } from "./pending-answers.ts";
import { type QueuedReplies, queueButtons } from "./queued-replies.ts";
import type { ChannelRunner } from "./runner.ts";
import { busyReply, type GateResult, type SessionGate } from "./session-gate.ts";
import { attachmentBlock, SESSION_CHOICE_LABELS } from "./session-hygiene.ts";

const BLOCKED_EXTENSIONS = new Set([
  ".exe", ".bat", ".cmd", ".com", ".msi", ".scr", ".pif",
  ".dll", ".sys", ".drv", ".vbs", ".vbe", ".wsf", ".wsh",
]);
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const NO_PINGS: MessageMentionOptions = { parse: [], repliedUser: false };
const QUEUED_REPLY = "지금 작업이 끝나면 이어서 할게요.";

function randomJobId(): string {
  return crypto.randomUUID().slice(0, 8);
}

const QUEUE_FULL_REPLY = "실행 중인 작업과 대기 작업이 이미 있어요. 끝난 뒤 다시 보내거나 `/stop`으로 멈춰 주세요.";

/** Attachment names go inside backtick spans in notes; neutralize backticks. */
function safeName(name: string): string {
  return name.replaceAll("`", "'");
}

export interface AttachmentLike {
  name: string;
  size: number;
  url: string;
}

export function classifyAttachment(a: AttachmentLike): "ok" | "blocked" | "too-large" {
  if (BLOCKED_EXTENSIONS.has(path.extname(a.name).toLowerCase())) return "blocked";
  if (a.size > MAX_ATTACHMENT_BYTES) return "too-large";
  return "ok";
}

export function safeUploadName(name: string): string {
  const base = path.basename(name).replace(/[^\p{L}\p{N}._-]/gu, "_");
  return base.length > 0 ? base : "file";
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await Deno.stat(p)).isDirectory;
  } catch {
    return false;
  }
}

async function saveAttachments(
  attachments: AttachmentLike[],
  projectPath: string,
): Promise<{ saved: string[]; notes: string[] }> {
  const saved: string[] = [];
  const notes: string[] = [];
  const dir = path.join(projectPath, ".agent-uploads");
  await Deno.mkdir(dir, { recursive: true });

  for (const [index, a] of attachments.entries()) {
    const verdict = classifyAttachment(a);
    switch (verdict) {
      case "blocked":
        notes.push(`차단됨: \`${safeName(a.name)}\` (실행 파일 형식)`);
        continue;
      case "too-large":
        notes.push(`건너뜀: \`${safeName(a.name)}\` (25MB 초과)`);
        continue;
      case "ok":
        break;
      default: {
        const unreachable: never = verdict;
        throw new Error(`unexpected verdict ${unreachable}`);
      }
    }
    try {
      // without a limit, a stalled download would leave the message unanswered forever
      const res = await fetch(a.url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const target = path.join(dir, `${Date.now()}-${index}-${safeUploadName(a.name)}`);
      await Deno.writeFile(target, new Uint8Array(await res.arrayBuffer()));
      saved.push(target);
    } catch (err) {
      console.warn(`[attachments] ${a.name}:`, err);
      notes.push(`다운로드 실패: \`${safeName(a.name)}\``);
    }
  }
  return { saved, notes };
}

/** Removes the files a message saved when its job will not run (best effort: a failure is only logged). */
export async function discardSaved(saved: readonly string[]): Promise<void> {
  for (const file of saved) {
    try {
      await Deno.remove(file);
    } catch (err) {
      console.warn(`[attachments] could not remove ${file} of a job that did not run:`, err);
    }
  }
}

export interface MessageHandlerDeps {
  config: Pick<HubConfig, "allowedUserIds" | "agentBotIds">;
  registry: Pick<ChannelRegistry, "get">;
  runner: Pick<ChannelRunner, "status" | "submit">;
  pendingAnswers: PendingAnswers;
  botUserId: () => string | undefined;
  /** Checks a large or stale session before a job (asks a person, decides for a bot); absent = never checks. */
  sessionGate?: Pick<SessionGate, "pendingKind" | "check">;
  /** Keeps the replies to queued messages, whose buttons cancel the waiting job; absent = a plain reply. */
  queuedReplies?: Pick<QueuedReplies, "track">;
  /** The ID a job is known by while it waits (tests pass a fixed one). */
  newJobId?: () => string;
}

export function createMessageHandler(deps: MessageHandlerDeps): (message: Message) => Promise<void> {
  return async (message) => {
    const botUserId = deps.botUserId();
    if (!botUserId) return;

    const gate = evaluateMessage({
      botUserId,
      authorId: message.author.id,
      content: message.content,
      allowedUserIds: deps.config.allowedUserIds,
      agentBotIds: deps.config.agentBotIds,
    });
    switch (gate.kind) {
      case "ignore":
        if (gate.reason === "not-allowed") {
          console.log(`[gate] ignored mention from ${message.author.id} in ${message.channelId}`);
        }
        return;
      case "command":
        break;
      default: {
        const unreachable: never = gate;
        return unreachable;
      }
    }

    const channelId = message.channelId;
    const record = deps.registry.get(channelId);
    // Jobs run per channel and post to the channel itself, so threads are not command surfaces.
    const parentId = message.channel.isThread() ? message.channel.parentId : null;
    if (!record && parentId && deps.registry.get(parentId)) {
      await message.reply({ content: "스레드에서는 명령을 받지 않아요. 채널 본문에서 태그해 주세요.", allowedMentions: NO_PINGS });
      return;
    }
    if (!record) {
      await message.reply({ content: "이 채널은 등록되어 있지 않아요. `/register`로 프로젝트 폴더를 먼저 등록해 주세요.", allowedMentions: NO_PINGS });
      return;
    }

    // A running job is waiting on AskUserQuestion: this message is the answer.
    if (gate.prompt && deps.pendingAnswers.has(channelId) && deps.runner.status(channelId).state === "running") {
      deps.pendingAnswers.offer(channelId, gate.prompt);
      await message.react("✅").catch(() => {});
      return;
    }

    // The channel's session is being checked or its question is open: the person waits or answers it first.
    const pendingKind = gate.sender === "user" ? deps.sessionGate?.pendingKind(channelId) : undefined;
    if (pendingKind) {
      await message.reply({ content: busyReply(pendingKind), allowedMentions: NO_PINGS });
      return;
    }

    const attachments: AttachmentLike[] = [...message.attachments.values()].map((a) => ({
      name: a.name ?? "file",
      size: a.size,
      url: a.url,
    }));
    if (!gate.prompt && attachments.length === 0) {
      await message.reply({ content: "할 일을 함께 적어 주세요. 예: `@봇 테스트 돌려줘`", allowedMentions: NO_PINGS });
      return;
    }

    // Check capacity before saving attachments, so a rejected job leaves no files behind.
    const status = deps.runner.status(channelId);
    if (status.state === "running" && status.queued) {
      await message.reply({ content: QUEUE_FULL_REPLY, allowedMentions: NO_PINGS });
      return;
    }

    let prompt = gate.prompt;
    let saved: string[] = [];
    if (attachments.length > 0) {
      // Saving creates folders as needed, so a deleted project folder would silently come back empty
      // and the agent would run in it; report it instead (the runner does the same for plain messages).
      if (!(await isDirectory(record.projectPath))) {
        await message.reply({ content: `프로젝트 폴더가 없어요: \`${record.projectPath}\``, allowedMentions: NO_PINGS });
        return;
      }
      const { saved: files, notes } = await saveAttachments(attachments, record.projectPath);
      // removed again below when the job does not run, so no file of a refused message stays behind
      saved = files;
      if (saved.length > 0) prompt += attachmentBlock(saved);
      if (notes.length > 0) await message.reply({ content: notes.join("\n"), allowedMentions: NO_PINGS });
    }

    // Only a message to an idle channel is checked; a queued one runs right after the current work.
    // A person is asked; an agent bot's job decides by itself (session-gate.ts).
    const checked: GateResult = deps.sessionGate && deps.runner.status(channelId).state === "idle"
      ? await deps.sessionGate.check(channelId, prompt, gate.sender)
      : {};
    // Another message of this person got past the check above while files were saved: its check is open.
    if (checked.busy) {
      await discardSaved(saved);
      await message.reply({ content: busyReply(checked.busy), allowedMentions: NO_PINGS });
      return;
    }
    // `/stop` cancelled the request while its check was open; its reply already says so.
    if (checked.cancelled) {
      await discardSaved(saved);
      return;
    }
    const jobId = deps.queuedReplies ? (deps.newJobId ?? randomJobId)() : undefined;
    const result = deps.runner.submit({
      channelId,
      prompt,
      origin: gate.sender,
      ...(checked.fresh && { fresh: checked.fresh }),
      ...(jobId && { id: jobId }),
    });
    // The question's embed already shows the choice; say that a refused job did not apply it.
    const notApplied = checked.fresh ? ` 고른 \`${SESSION_CHOICE_LABELS[checked.fresh]}\`는 적용되지 않았어요.` : "";
    switch (result) {
      case "started":
        await message.react("👀").catch(() => {});
        return;
      case "queued": {
        if (!deps.queuedReplies || !jobId) {
          await message.reply({ content: QUEUED_REPLY, allowedMentions: NO_PINGS });
          return;
        }
        // Tracked before the reply is posted: the job may leave the queue while Discord still answers.
        const replied = message.reply({ content: QUEUED_REPLY, components: queueButtons(jobId), allowedMentions: NO_PINGS });
        deps.queuedReplies.track(jobId, {
          settle: async (text) => {
            await (await replied).edit({ ...(text && { content: text }), components: [] });
          },
          savedFiles: saved,
        });
        await replied;
        return;
      }
      case "queue-full":
        await discardSaved(saved);
        await message.reply({ content: `${QUEUE_FULL_REPLY}${notApplied}`, allowedMentions: NO_PINGS });
        return;
      case "shutting-down":
        await discardSaved(saved);
        await message.reply({ content: `봇이 재시작 중이에요. 잠시 후 다시 보내 주세요.${notApplied}`, allowedMentions: NO_PINGS });
        return;
      default: {
        const unreachable: never = result;
        return unreachable;
      }
    }
  };
}
