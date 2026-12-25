// backends/codex/events.ts
// Pure mapping from Codex app-server messages to what the runner and Discord understand:
// thread items become AgentMessages, server requests become permission prompts or questions.
import type { AgentQuestions } from "../types.ts";
import type { AgentMessage } from "../types.ts";
import type { ThreadItem, ToolRequestUserInputQuestion, ToolRequestUserInputResponse } from "./protocol.ts";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** The item of an `item/started` or `item/completed` notification, when it has a type and an ID. */
export function itemOf(params: unknown): ThreadItem | undefined {
  if (!isObject(params) || !isObject(params.item)) return undefined;
  const item = params.item;
  return typeof item.type === "string" && typeof item.id === "string" ? item as unknown as ThreadItem : undefined;
}

function toolUse(id: string, name: string, input: Record<string, unknown>): AgentMessage {
  return { type: "tool_use", content: "", metadata: { id, name, input } };
}

function filePaths(item: ThreadItem | undefined): string[] {
  if (!item || item.type !== "fileChange") return [];
  const changes = (item as { changes?: unknown }).changes;
  return Array.isArray(changes) ? changes.map((c) => str(isObject(c) ? c.path : undefined)).filter((p): p is string => !!p) : [];
}

/** Messages for `item/started`: tool use. */
export function startedItemMessages(item: ThreadItem): AgentMessage[] {
  const raw = item as unknown as Record<string, unknown>;
  switch (item.type) {
    case "commandExecution":
      return [toolUse(item.id, "Bash", { command: str(raw.command) ?? "" })];
    case "fileChange": {
      const first = filePaths(item)[0];
      return [toolUse(item.id, "Edit", first ? { file_path: first } : {})];
    }
    case "mcpToolCall":
      return [toolUse(item.id, `mcp__${str(raw.server) ?? "unknown"}__${str(raw.tool) ?? "unknown"}`, isObject(raw.arguments) ? raw.arguments : {})];
    case "webSearch":
      return [toolUse(item.id, "WebSearch", { query: str(raw.query) ?? "" })];
    default:
      return [];
  }
}

/** Messages for `item/completed`: the agent's text and its reasoning. */
export function completedItemMessages(item: ThreadItem): AgentMessage[] {
  const raw = item as unknown as Record<string, unknown>;
  switch (item.type) {
    case "agentMessage": {
      const text = str(raw.text) ?? "";
      return text ? [{ type: "text", content: text }] : [];
    }
    case "reasoning": {
      const parts = [raw.summary, raw.content].flatMap((p) => (Array.isArray(p) ? p.filter((s) => typeof s === "string") : []));
      const text = parts.join("\n").trim();
      return text ? [{ type: "thinking", content: text }] : [];
    }
    default:
      return [];
  }
}

/**
 * The context size from a `thread/tokenUsage/updated` notification: the total tokens of the last
 * model call (`tokenUsage.last.totalTokens`). Undefined when the value is missing.
 */
export function contextTokensOf(params: unknown): number | undefined {
  if (!isObject(params) || !isObject(params.tokenUsage) || !isObject(params.tokenUsage.last)) return undefined;
  const total = params.tokenUsage.last.totalTokens;
  return typeof total === "number" && Number.isFinite(total) ? total : undefined;
}

export type ServerRequestPlan =
  | {
    kind: "permission";
    /** Shown in the permission prompt. */
    toolName: string;
    input: Record<string, unknown>;
    /** The reply for Allow. */
    allow: unknown;
    /** The reply for Deny, and when the job stops while the prompt waits. */
    deny: unknown;
  }
  | {
    kind: "question";
    /** The questions to ask in Discord; null when every question is secret. */
    ask: AgentQuestions | null;
    questions: ToolRequestUserInputQuestion[];
  }
  | { kind: "unsupported" };

/** Keeps only the defined, non-null values. */
function compact(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined && v !== null));
}

function questionsOf(params: Record<string, unknown>): ToolRequestUserInputQuestion[] {
  if (!Array.isArray(params.questions)) return [];
  return params.questions.filter((q): q is ToolRequestUserInputQuestion => isObject(q) && typeof q.id === "string");
}

/** How to handle a server request. `items` are the thread items seen so far, by ID. */
export function planServerRequest(method: string, params: unknown, items: ReadonlyMap<string, ThreadItem>): ServerRequestPlan {
  const p = isObject(params) ? params : {};
  switch (method) {
    case "item/commandExecution/requestApproval":
      return {
        kind: "permission",
        toolName: "Bash",
        input: compact({ command: p.command, cwd: p.cwd, reason: p.reason }),
        allow: { decision: "accept" },
        deny: { decision: "decline" },
      };
    case "item/fileChange/requestApproval": {
      const files = filePaths(items.get(str(p.itemId) ?? ""));
      return {
        kind: "permission",
        toolName: "Edit",
        input: compact({ file_path: files[0] ?? "(unknown file)", files, reason: p.reason }),
        allow: { decision: "accept" },
        deny: { decision: "decline" },
      };
    }
    case "item/permissions/requestApproval": {
      const requested = isObject(p.permissions) ? p.permissions : {};
      return {
        kind: "permission",
        toolName: "Permissions",
        input: compact({ network: requested.network, fileSystem: requested.fileSystem, reason: p.reason }),
        allow: { permissions: compact({ network: requested.network, fileSystem: requested.fileSystem }), scope: "turn" },
        deny: { permissions: {}, scope: "turn" },
      };
    }
    case "mcpServer/elicitation/request":
      return {
        kind: "permission",
        toolName: "MCP",
        input: { server: str(p.serverName) ?? "unknown", message: str(p.message) ?? str(p.description) ?? str(p.title) ?? "" },
        allow: { action: "accept", content: {}, _meta: null },
        deny: { action: "decline", content: null, _meta: null },
      };
    case "item/tool/requestUserInput": {
      const questions = questionsOf(p);
      const asked = questions.filter((q) => !q.isSecret);
      return {
        kind: "question",
        questions,
        ask: asked.length === 0 ? null : {
          questions: asked.map((q) => ({
            question: q.question,
            header: q.header,
            options: (q.options ?? []).map((o) => ({ label: o.label, description: o.description })),
            multiSelect: false,
          })),
        },
      };
    }
    default:
      return { kind: "unsupported" };
  }
}

/**
 * The reply to `item/tool/requestUserInput`. `answers` maps question text to the answer, as the
 * Discord prompt returns it. Secret and unanswered questions get an empty answer list.
 */
export function userInputResponse(
  questions: readonly ToolRequestUserInputQuestion[],
  answers: Record<string, string>,
): ToolRequestUserInputResponse {
  const result: ToolRequestUserInputResponse["answers"] = {};
  for (const q of questions) {
    // own keys only: a question text such as "constructor" must not read an inherited member
    const answer = q.isSecret || !Object.hasOwn(answers, q.question) ? undefined : answers[q.question];
    result[q.id] = { answers: answer === undefined ? [] : [answer] };
  }
  return { answers: result };
}
