// hub/admin-commands.ts
// Slash commands for humans. They act on the channel they are used in.
import { type ChatInputCommandInteraction, SlashCommandBuilder } from "discord.js";
import * as path from "https://deno.land/std@0.208.0/path/mod.ts";
import type { BackendRegistry } from "../backends/registry.ts";
import { planBackendSwitch } from "../backends/switch.ts";
import type { AgentBackend } from "../backends/types.ts";
import { type ChannelRecord, type ChannelRegistry, RegistryError } from "../registry/store.ts";
import { CANCELLED_TEXT, type QueuedReplies } from "./queued-replies.ts";
import type { ChannelRunner } from "./runner.ts";
import type { SessionGate } from "./session-gate.ts";
import { describeSession, formatTokens, hasResumableSession } from "./session-hygiene.ts";

export interface AdminDeps {
  registry: ChannelRegistry;
  runner: ChannelRunner;
  backends: BackendRegistry;
  allowedUserIds: ReadonlySet<string>;
  baseProjectDir: string;
  /** `/stop` also cancels a person's request whose session check (judge or question) is still open. */
  sessionGate?: Pick<SessionGate, "cancel">;
  /** `/stop target:대기만` cancels the waiting job through it, so the job's reply and files are settled too. */
  queuedReplies?: Pick<QueuedReplies, "cancelWaiting">;
  /** SESSION_ASK_TOKENS (0 = the size question is off); `/session` compares the session size with it. */
  askTokens?: number;
}

/** The `/stop` reply when a request waiting on its session question was cancelled. */
export const CHECK_CANCELLED_REPLY = "질문을 닫고 요청을 취소했어요.";

/** Slash commands for the given enabled backends (their IDs and effort levels become choices). */
export function buildAdminCommands(backends: readonly AgentBackend[]) {
  const efforts = [...new Set(backends.flatMap((b) => b.effortLevels))];
  return [
    new SlashCommandBuilder().setName("register").setDescription("이 채널에 프로젝트 폴더 등록")
      .addStringOption((o) => o.setName("path").setDescription("절대 경로 또는 BASE_PROJECT_DIR 기준 상대 경로").setRequired(true))
      .addStringOption((o) =>
        o.setName("role").setDescription("채널 역할 (기본 project)")
          .addChoices({ name: "project", value: "project" }, { name: "manager", value: "manager" })
      ),
    new SlashCommandBuilder().setName("unregister").setDescription("이 채널의 등록 해제"),
    new SlashCommandBuilder().setName("backend").setDescription("이 채널의 실행 백엔드 설정")
      .addStringOption((o) =>
        o.setName("value").setDescription("백엔드 (바뀌면 모델·effort·세션 초기화)").setRequired(true)
          .addChoices(...backends.map((b) => ({ name: b.label, value: b.id })), { name: "default", value: "default" })
      ),
    new SlashCommandBuilder().setName("model").setDescription("이 채널의 모델 설정")
      .addStringOption((o) => o.setName("value").setDescription("이 채널 백엔드의 모델 이름 또는 default").setRequired(true)),
    new SlashCommandBuilder().setName("effort").setDescription("이 채널의 effort 설정")
      .addStringOption((o) =>
        o.setName("value").setDescription("effort 단계").setRequired(true)
          .addChoices(...[...efforts, "default"].map((v) => ({ name: v, value: v })))
      ),
    new SlashCommandBuilder().setName("auto-approve").setDescription("이 채널의 도구 자동 승인 켜기/끄기")
      .addBooleanOption((o) => o.setName("enabled").setDescription("켜기 = true").setRequired(true)),
    new SlashCommandBuilder().setName("stop").setDescription("이 채널의 실행 중 작업 중단, 대기 작업 취소")
      .addStringOption((o) =>
        o.setName("target").setDescription("멈출 대상 (기본 전체)")
          .addChoices({ name: "전체", value: "all" }, { name: "대기만", value: "queued" })
      ),
    new SlashCommandBuilder().setName("clear").setDescription("이 채널의 세션 초기화 (다음 태그부터 새 대화)")
      .addStringOption((o) =>
        o.setName("mode").setDescription("비우는 방식 (기본 그냥 비우기)")
          .addChoices({ name: "그냥 비우기", value: "clear" }, { name: "요약하고 비우기", value: "summarize" })
      ),
    new SlashCommandBuilder().setName("session").setDescription("이 채널의 세션이 얼마나 쌓였는지, 비워야 할지 확인"),
    new SlashCommandBuilder().setName("status").setDescription("이 채널의 설정과 실행 상태"),
  ].map((c) => c.toJSON());
}

export function resolveRegisterPath(input: string, baseProjectDir: string): string {
  const trimmed = input.trim();
  return path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(baseProjectDir, trimmed);
}

export async function handleAdminCommand(i: ChatInputCommandInteraction, deps: AdminDeps): Promise<void> {
  if (!deps.allowedUserIds.has(i.user.id)) {
    await i.reply({ content: "허용된 사용자만 쓸 수 있어요.", ephemeral: true });
    return;
  }
  try {
    await dispatchAdminCommand(i, deps);
  } catch (err) {
    console.error("[admin]", err);
    const detail = err instanceof RegistryError ? `(${err.code}) ${err.message}` : err instanceof Error ? err.message : String(err);
    if (!i.replied && !i.deferred) {
      await i.reply({ content: `명령을 처리하지 못했어요: ${detail}`, ephemeral: true });
    }
  }
}

async function dispatchAdminCommand(i: ChatInputCommandInteraction, deps: AdminDeps): Promise<void> {
  const channelId = i.channelId;
  const record = deps.registry.get(channelId);
  const notRegistered = () => i.reply({ content: "이 채널은 등록되어 있지 않아요. `/register`로 먼저 등록해 주세요.", ephemeral: true });
  const backendDisabled = (r: ChannelRecord) =>
    i.reply({ content: `이 채널의 백엔드(${r.backend})가 꺼져 있어요. \`/backend\`로 먼저 바꿔 주세요.`, ephemeral: true });

  switch (i.commandName) {
    case "register": {
      if (!i.guildId) {
        await i.reply({ content: "서버 채널에서만 쓸 수 있어요.", ephemeral: true });
        return;
      }
      const projectPath = resolveRegisterPath(i.options.getString("path", true), deps.baseProjectDir);
      const role = i.options.getString("role") === "manager" ? "manager" : "project";
      try {
        const rec = deps.registry.register({ channelId, guildId: i.guildId, projectPath, role });
        await i.reply(`등록했어요: \`${rec.projectPath}\` (${rec.role})`);
      } catch (err) {
        if (!(err instanceof RegistryError)) throw err;
        await i.reply({ content: `등록하지 못했어요 (${err.code}): ${err.message}`, ephemeral: true });
      }
      return;
    }
    case "unregister": {
      if (!record) return void await notRegistered();
      deps.runner.stop(channelId);
      deps.registry.unregister(channelId);
      await i.reply(`등록을 해제했어요: \`${record.projectPath}\``);
      return;
    }
    case "backend": {
      if (!record) return void await notRegistered();
      const value = i.options.getString("value", true);
      const running = deps.runner.status(channelId).state === "running";
      const plan = planBackendSwitch(deps.backends, running, record, value);
      if (!plan.ok) {
        await i.reply({
          content: plan.reason === "busy"
            ? "작업이 실행 중이라 백엔드를 바꿀 수 없어요. `/stop`으로 멈춘 뒤 다시 해 주세요."
            : `켜져 있지 않은 백엔드예요: \`${value}\``,
          ephemeral: true,
        });
        return;
      }
      deps.registry.setBackend(channelId, plan.backendId, plan.reset);
      const name = `${plan.target.label}${plan.backendId === null ? " (기본값)" : ""}`;
      const cleared = plan.reset ? "\n백엔드가 바뀌어 모델, effort, 세션을 초기화했어요." : "";
      await i.reply(`백엔드: ${name} (다음 작업부터 적용)${cleared}`);
      return;
    }
    case "model": {
      if (!record) return void await notRegistered();
      const backend = deps.backends.resolve(record);
      if (!backend) return void await backendDisabled(record);
      const value = i.options.getString("value", true).trim();
      if (value !== "default" && !backend.isValidModel(value)) {
        await i.reply({ content: `${backend.label}에서 쓸 수 없는 모델이에요: \`${value}\` (${backend.modelHint})`, ephemeral: true });
        return;
      }
      deps.registry.update(channelId, { model: value === "default" ? null : value });
      await i.reply(`모델: \`${value}\` (다음 작업부터 적용)`);
      return;
    }
    case "effort": {
      if (!record) return void await notRegistered();
      const backend = deps.backends.resolve(record);
      if (!backend) return void await backendDisabled(record);
      const value = i.options.getString("value", true);
      if (value !== "default" && !backend.effortLevels.includes(value)) {
        await i.reply({
          content: `${backend.label}에서 쓸 수 없는 effort예요: \`${value}\` (${backend.effortLevels.join(", ")})`,
          ephemeral: true,
        });
        return;
      }
      deps.registry.update(channelId, { effort: value === "default" ? null : value });
      await i.reply(`effort: \`${value}\` (다음 작업부터 적용)`);
      return;
    }
    case "auto-approve": {
      if (!record) return void await notRegistered();
      const enabled = i.options.getBoolean("enabled", true);
      deps.registry.update(channelId, { autoApprove: enabled });
      await i.reply(`도구 자동 승인: ${enabled ? "켜짐" : "꺼짐"}`);
      return;
    }
    case "stop": {
      if (i.options.getString("target") === "queued") {
        // only the waiting job: the running one and a request waiting on its session question stay
        const cancelled = (await deps.queuedReplies?.cancelWaiting(channelId)) ?? deps.runner.cancelQueued(channelId) !== undefined;
        await i.reply(cancelled ? CANCELLED_TEXT : { content: "대기 중인 작업이 없어요.", ephemeral: true });
        return;
      }
      // A scheduled or agent job can run while a person's request waits on its question: both stop.
      const cancelled = deps.sessionGate?.cancel(channelId) ?? false;
      const stopped = deps.runner.stop(channelId);
      const parts = [
        ...(stopped ? ["작업을 중단하는 중이에요."] : []),
        ...(cancelled ? [CHECK_CANCELLED_REPLY] : []),
      ];
      await i.reply(parts.length > 0 ? parts.join(" ") : "실행 중인 작업이 없어요.");
      return;
    }
    case "clear": {
      if (!record) return void await notRegistered();
      if (deps.runner.status(channelId).state === "running") {
        await i.reply({ content: "작업이 실행 중이라 세션을 초기화할 수 없어요. `/stop`으로 멈춘 뒤 다시 해 주세요.", ephemeral: true });
        return;
      }
      if (i.options.getString("mode") !== "summarize") {
        deps.registry.clearSession(channelId, null);
        await i.reply("세션을 초기화했어요. 다음 태그부터 새 대화로 시작해요.");
        return;
      }
      const backend = deps.backends.resolve(record);
      if (!backend) return void await backendDisabled(record);
      if (!hasResumableSession(record, backend.id)) {
        await i.reply({ content: "요약할 세션이 없어요. 다음 태그부터 이미 새 대화로 시작해요.", ephemeral: true });
        return;
      }
      // a job of its own in the channel's queue slot, so nothing else runs between the summary and the clear
      if (deps.runner.submit({ kind: "summarize-only", channelId, origin: "user" }) === "shutting-down") {
        await i.reply({ content: "봇이 재시작 중이에요. 잠시 후 다시 해 주세요.", ephemeral: true });
        return;
      }
      await i.reply("이전 대화를 요약한 뒤 세션을 비울게요.");
      return;
    }
    case "session": {
      if (!record) return void await notRegistered();
      const backend = deps.backends.resolve(record);
      if (!backend) return void await backendDisabled(record);
      await i.reply(describeSession(record, backend.id, deps.askTokens ?? 0));
      return;
    }
    case "status": {
      if (!record) return void await notRegistered();
      const s = deps.runner.status(channelId);
      const backend = deps.backends.resolve(record);
      await i.reply([
        `폴더: \`${record.projectPath}\``,
        `역할: ${record.role}`,
        `백엔드: ${backend ? backend.label : `${record.backend} (꺼짐)`}${record.backend === null ? " (기본값)" : ""}`,
        `모델: ${record.model ?? "기본값"} / effort: ${record.effort ?? "기본값"}`,
        `자동 승인: ${record.autoApprove ? "켜짐" : "꺼짐"}`,
        `세션: ${record.sessionId ? "이어 쓰는 중" : "없음"}`,
        `세션 크기: ${record.contextTokens === null ? "알 수 없음" : formatTokens(record.contextTokens)}`,
        `상태: ${s.state === "running" ? "실행 중" : "대기"}${s.queued ? " (대기 작업 1개)" : ""}`,
      ].join("\n"));
      return;
    }
    default:
      await i.reply({ content: `알 수 없는 명령이에요: ${i.commandName}`, ephemeral: true });
  }
}
