// backends/claude/query.ts
// One Claude Code run through the Agent SDK: subscription login only, tool permissions and questions
// through the hub's callbacks, and abort or timeout that end the CLI process.
import { type McpServerConfig, query, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { join } from "https://deno.land/std@0.208.0/path/mod.ts";
import type { QuestionCallback, AgentQuestions, PermissionRequestCallback } from "../types.ts";
import { BillingGuardError, billingStopReason, stripBillingEnv } from "./billing-guard.ts";

export type ClaudeEffort = "low" | "medium" | "high" | "max";

/** A run's input. */
export interface ClaudeRun {
  workDir: string;
  prompt: string;
  controller: AbortController;
  /** The session to resume; absent = a new session. */
  sessionId?: string;
  model?: string;
  effort?: ClaudeEffort;
  /** Added after Claude Code's own system prompt. */
  systemAppend?: string;
  onQuestion?: QuestionCallback;
  onPermissionRequest?: PermissionRequestCallback;
  /** In-process MCP servers (the manager tools); their tools need no approval. */
  extraMcpServers?: Record<string, McpServerConfig>;
  /** undefined = 10 minutes, null = no limit. */
  timeoutMs?: number | null;
  /** Every SDK message, in order. */
  onSdkMessage(message: SDKMessage): void;
  /** For log lines. */
  channelId?: string;
  /** The Claude Code executable instead of the SDK's own (tests). */
  executable?: string;
}

export interface ClaudeRunResult {
  sessionId?: string;
  /** True when the run ended because the controller aborted it. */
  cancelled: boolean;
}

const DEFAULT_TIMEOUT_MS = 10 * 60_000;

/** True when the CLI could not find the session it was told to resume. */
export function isResumeFailure(err: unknown): boolean {
  return (err instanceof Error ? err.message : String(err)).includes("No conversation found with session ID");
}

/**
 * Stdio MCP servers from `<workDir>/.claude/mcp.json`, with `${workspaceFolder}` (or its `:-.` form) in
 * arguments replaced by the folder; undefined when the file is missing or unreadable.
 */
export async function projectMcpServers(workDir: string): Promise<Record<string, McpServerConfig> | undefined> {
  let servers: unknown;
  try {
    servers = JSON.parse(await Deno.readTextFile(join(workDir, ".claude", "mcp.json")))?.mcpServers;
  } catch {
    return undefined;
  }
  if (!servers || typeof servers !== "object") return undefined;
  const out: Record<string, McpServerConfig> = {};
  for (const [name, value] of Object.entries(servers as Record<string, { command?: string; args?: unknown; env?: Record<string, string> }>)) {
    if (typeof value?.command !== "string") continue;
    const args = Array.isArray(value.args)
      ? value.args.map((a) => String(a).replace(/\$\{workspaceFolder(?::-\.?)?\}/g, workDir))
      : undefined;
    out[name] = { type: "stdio", command: value.command, ...(args && { args }), ...(value.env && { env: value.env }) };
  }
  return out;
}

type ToolDecision = { behavior: "allow"; updatedInput: Record<string, unknown> } | { behavior: "deny"; message: string };

/**
 * Decides one tool use: questions go to `onQuestion`, MCP tools of servers given to this run are allowed,
 * everything else asks `onPermissionRequest` (denied without it). The SDK wants `updatedInput` on allow.
 */
export function toolGate(run: Pick<ClaudeRun, "onQuestion" | "onPermissionRequest">, mcpServerNames: readonly string[]) {
  const allowedPrefixes = mcpServerNames.map((n) => `mcp__${n}__`);
  return async (tool: string, input: Record<string, unknown>): Promise<ToolDecision> => {
    if (tool === "AskUserQuestion" && run.onQuestion) {
      const asked = input as unknown as AgentQuestions;
      try {
        return { behavior: "allow", updatedInput: { questions: asked.questions, answers: await run.onQuestion(asked) } };
      } catch (err) {
        console.warn("[claude] question got no answer:", err instanceof Error ? err.message : err);
        return { behavior: "deny", message: "No answer from the user" };
      }
    }
    if (allowedPrefixes.some((p) => tool.startsWith(p))) return { behavior: "allow", updatedInput: input };
    if (!run.onPermissionRequest) return { behavior: "deny", message: `${tool} is not allowed here` };
    try {
      return (await run.onPermissionRequest(tool, input))
        ? { behavior: "allow", updatedInput: input }
        : { behavior: "deny", message: `The user denied ${tool}` };
    } catch (err) {
      console.warn(`[claude] permission prompt for ${tool} failed:`, err instanceof Error ? err.message : err);
      return { behavior: "deny", message: `Could not ask about ${tool}` };
    }
  };
}

/** The `errors` lines of error results the CLI printed before it exited. */
function resultErrors(seen: readonly SDKMessage[]): string[] {
  return seen.flatMap((m) => {
    const errors = m.type === "result" ? (m as { errors?: unknown }).errors : undefined;
    return Array.isArray(errors) ? errors.filter((e): e is string => typeof e === "string") : [];
  });
}

async function stream(run: ClaudeRun, seen: SDKMessage[]): Promise<string | undefined> {
  const env: Record<string, string> = { ...Deno.env.toObject(), CLAUDE_CODE_ENABLE_TASKS: "1" };
  // the subscription login only: no API key or cloud-provider switch reaches the CLI
  stripBillingEnv(env);
  const fileServers = await projectMcpServers(run.workDir);
  const mcpServers = fileServers || run.extraMcpServers ? { ...fileServers, ...run.extraMcpServers } : undefined;
  const sessionId = run.sessionId?.trim() || undefined;

  console.log(
    `[claude] ${run.channelId ?? "-"} run: model=${run.model ?? "default"}` +
      (run.effort ? ` effort=${run.effort}` : "") + (sessionId ? ` resume=${sessionId}` : " new session"),
  );
  let latestSession: string | undefined;
  for await (
    const message of query({
      prompt: run.prompt,
      options: {
        // inside options, or the SDK ignores it and an abort leaves the CLI running
        abortController: run.controller,
        cwd: run.workDir,
        permissionMode: "default",
        systemPrompt: { type: "preset", preset: "claude_code", ...(run.systemAppend && { append: run.systemAppend }) },
        // user, project and local settings and CLAUDE.md files, as the CLI loads them
        settingSources: ["user", "project", "local"],
        env,
        canUseTool: toolGate(run, Object.keys(mcpServers ?? {})),
        ...(run.model && { model: run.model }),
        ...(run.effort && { effort: run.effort }),
        ...(sessionId && { resume: sessionId }),
        ...(mcpServers && { mcpServers }),
        ...(run.executable && { pathToClaudeCodeExecutable: run.executable }),
      },
    })
  ) {
    if (run.controller.signal.aborted) break;
    seen.push(message);
    // stops before per-use billing; leaving the loop closes the CLI
    const stop = billingStopReason(message);
    if (stop) {
      console.warn(`[billing-guard] ${run.channelId ?? "-"}: ${stop}`);
      throw new BillingGuardError(stop);
    }
    run.onSdkMessage(message);
    if ("session_id" in message && typeof message.session_id === "string" && message.session_id) latestSession = message.session_id;
  }
  return latestSession;
}

/** Runs one query. Resolves `cancelled` after an abort; rejects on failure, timeout or a billing stop. */
export async function runClaude(run: ClaudeRun): Promise<ClaudeRunResult> {
  const seen: SDKMessage[] = [];
  const limit = run.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : run.timeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = limit === null ? [] : [
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        run.controller.abort();
        reject(new Error(`Query timed out after ${limit / 1000}s`));
      }, limit);
    }),
  ];
  try {
    const sessionId = await Promise.race([stream(run, seen), ...timeout]);
    return run.controller.signal.aborted ? { cancelled: true } : { sessionId, cancelled: false };
  } catch (err) {
    if (err instanceof BillingGuardError) throw err;
    const timedOut = err instanceof Error && err.message.startsWith("Query timed out");
    // our own abort (/stop) is not a failure; a timeout or an exit we did not ask for is
    if (!timedOut && run.controller.signal.aborted) {
      console.log(`[claude] ${run.channelId ?? "-"} run stopped`);
      return { cancelled: true };
    }
    // the CLI prints why it failed (for example a missing session) in an error result, then exits 1
    const details = resultErrors(seen);
    if (err instanceof Error && details.length > 0) err.message += `\n${details.join("\n")}`;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
