// backends/claude/backend.ts
// The Claude Code backend: the hub's options around the Claude client.
import { withManagerRouting } from "../../manager/routing-prompt.ts";
import { findBillingEnv } from "./billing-guard.ts";
import { isResumeFailure, runClaude } from "./query.ts";
import { agentMessagesFromSdk } from "./sdk-messages.ts";
import { createManagerMcpServer, MANAGER_SERVER_NAME } from "./manager-tools.ts";
import {
  CLAUDE_BACKEND_ID,
  CLAUDE_EFFORT_LEVELS,
  CLAUDE_MODEL_HINT,
  isClaudeEffort,
  isClaudeModel,
} from "./rules.ts";
import type { AgentBackend } from "../types.ts";

// Without this, Claude assumes an interactive terminal and tells the user to
// /exit, restart or run /add-dir, none of which exist in a Discord channel.
// The trust part matters because an untrusted folder silently drops project
// settings; Claude then sees the change "not applied" and falls back to
// telling the user to restart, which cannot help.
export const DISCORD_CONTEXT_PROMPT = [
  "You are running inside a Discord bot, not an interactive terminal.",
  "The user reaches you only through Discord messages: they cannot open a terminal, restart Claude Code or type slash commands.",
  "Each Discord message starts a new Claude Code process that resumes this session,",
  "so changes to .claude/settings.json, CLAUDE.md or other settings take effect from the user's next message with no restart.",
  "Never tell the user to /exit, restart Claude Code, run `claude` or `claude --continue`, or type slash commands like /add-dir.",
  "If a settings change still has not taken effect on a later message, restarting will not help: say so and find out why.",
  "A common cause is an untrusted folder: Claude Code ignores project settings such as permissions.additionalDirectories",
  "unless ~/.claude.json has hasTrustDialogAccepted: true for the folder's real path (after resolving symlinks).",
  "In that case tell the user the folder needs to be trusted and that they can ask the bot's manager channel to do it.",
].join(" ");

/** The model the subject judge uses. */
export const CLAUDE_CHEAP_MODEL = "haiku";

/**
 * The context size an SDK message reports: for an assistant message of the main conversation (not of a
 * subagent, whose `parent_tool_use_id` is set), its input + cache read + cache creation + output tokens.
 * A synthetic message (an API error or an interruption, model `<synthetic>`, all-zero usage) says nothing
 * about the session's size and is ignored, so it cannot overwrite the real size when it arrives last.
 */
export function claudeContextTokens(json: unknown): number | undefined {
  const m = json as
    | { type?: unknown; parent_tool_use_id?: unknown; message?: { model?: unknown; usage?: Record<string, unknown> } }
    | null;
  if (m?.type !== "assistant" || (m.parent_tool_use_id !== null && m.parent_tool_use_id !== undefined)) return undefined;
  if (m.message?.model === "<synthetic>") return undefined;
  const usage = m.message?.usage;
  if (!usage || typeof usage.input_tokens !== "number") return undefined;
  const count = (value: unknown) => (typeof value === "number" ? value : 0);
  const total = usage.input_tokens + count(usage.cache_read_input_tokens) + count(usage.cache_creation_input_tokens) +
    count(usage.output_tokens);
  return total > 0 ? total : undefined;
}

export interface ClaudeBackendOptions {
  defaultModel?: string;
  defaultEffort?: string;
  /** The Claude runner to call (tests pass a fake). */
  runner?: typeof runClaude;
}

export function createClaudeBackend(opts: ClaudeBackendOptions = {}): AgentBackend {
  const runner = opts.runner ?? runClaude;
  return {
    id: CLAUDE_BACKEND_ID,
    label: "Claude",
    effortLevels: CLAUDE_EFFORT_LEVELS,
    modelHint: CLAUDE_MODEL_HINT,
    ...(opts.defaultModel && { defaultModel: opts.defaultModel }),
    ...(opts.defaultEffort && { defaultEffort: opts.defaultEffort }),
    cheapModel: CLAUDE_CHEAP_MODEL,
    isValidModel: isClaudeModel,
    preflight: (env) => {
      const keys = findBillingEnv(env);
      return Promise.resolve(
        keys.length > 0 ? [`per-use billing env is set (${keys.join(", ")}); Claude runs on the subscription login only`] : [],
      );
    },
    isResumeFailure,
    run: async (request) => {
      const result = await runner({
        workDir: request.workDir,
        prompt: request.prompt,
        controller: request.controller,
        channelId: request.channelId,
        timeoutMs: request.timeoutMs,
        ...(request.sessionId && { sessionId: request.sessionId }),
        ...(request.model && { model: request.model }),
        ...(request.effort && isClaudeEffort(request.effort) && { effort: request.effort }),
        systemAppend: withManagerRouting(DISCORD_CONTEXT_PROMPT, request.managerTools !== undefined),
        onQuestion: request.onQuestion,
        onPermissionRequest: request.onPermissionRequest,
        ...(request.managerTools && {
          extraMcpServers: { [MANAGER_SERVER_NAME]: createManagerMcpServer(request.managerTools) },
        }),
        onSdkMessage: (sdk) => {
          const m = sdk as { type?: string; subtype?: string; session_id?: unknown };
          if (m.type === "system" && m.subtype === "init" && typeof m.session_id === "string") request.onSessionId(m.session_id);
          const contextTokens = claudeContextTokens(sdk);
          if (contextTokens !== undefined) request.onUsage?.({ contextTokens });
          const messages = agentMessagesFromSdk(sdk);
          if (messages.length > 0) request.onMessages(messages);
        },
      });
      return result.sessionId ? { sessionId: result.sessionId } : {};
    },
  };
}
