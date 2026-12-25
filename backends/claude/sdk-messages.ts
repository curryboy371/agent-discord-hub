// backends/claude/sdk-messages.ts
// Maps one Agent SDK stream message to the backend-neutral AgentMessages the hub shows and tracks.
import type { AgentMessage } from "../types.ts";

type Json = Record<string, unknown>;

function asObject(value: unknown): Json | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : undefined;
}

function blocksOf(sdk: Json): Json[] {
  const content = asObject(sdk.message)?.content;
  return Array.isArray(content) ? content.map(asObject).filter((b): b is Json => b !== undefined) : [];
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");
const unknownBlock = (block: Json): AgentMessage => ({ type: "other", content: JSON.stringify(block, null, 2), metadata: block });

/** An assistant turn: its text joined into one message, then each tool call and thinking block. */
function fromAssistant(sdk: Json): AgentMessage[] {
  const blocks = blocksOf(sdk);
  const text = blocks.filter((b) => b.type === "text").map((b) => str(b.text)).join("");
  const out: AgentMessage[] = text ? [{ type: "text", content: text }] : [];
  for (const block of blocks) {
    if (block.type === "text") continue;
    if (block.type === "tool_use") out.push({ type: "tool_use", content: "", metadata: block });
    else if (block.type === "thinking") {
      if (str(block.thinking)) out.push({ type: "thinking", content: str(block.thinking) });
    } else out.push(unknownBlock(block));
  }
  return out;
}

/** A user turn in the stream carries tool results. */
function fromUser(sdk: Json): AgentMessage[] {
  return blocksOf(sdk).map((block): AgentMessage =>
    block.type === "tool_result"
      ? { type: "tool_result", content: typeof block.content === "string" && block.content ? block.content : JSON.stringify(block, null, 2) }
      : unknownBlock(block)
  );
}

/** The run's result: one message per denied tool (a retried tool is reported once), then the end itself. */
function fromResult(sdk: Json): AgentMessage[] {
  const out: AgentMessage[] = [];
  const reported = new Set<string>();
  for (const denial of Array.isArray(sdk.permission_denials) ? sdk.permission_denials : []) {
    const d = asObject(denial);
    const toolName = str(d?.tool_name);
    if (!d || reported.has(toolName)) continue;
    reported.add(toolName);
    out.push({
      type: "permission_denied",
      content: `${toolName} was denied`,
      metadata: { toolName, toolUseId: d.tool_use_id, toolInput: d.tool_input },
    });
  }
  out.push({
    type: "system",
    content: "",
    metadata: { ...sdk, subtype: sdk.subtype === "success" ? "completion" : "error", sdkSubtype: sdk.subtype },
  });
  return out;
}

function fromSystem(sdk: Json): AgentMessage[] {
  switch (sdk.subtype) {
    case "task_started":
      return [{
        type: "task_started",
        content: str(sdk.description),
        metadata: { taskId: sdk.task_id, description: sdk.description, taskType: sdk.task_type },
      }];
    case "task_notification":
      return [{
        type: "task_notification",
        content: str(sdk.summary),
        metadata: { taskId: sdk.task_id, status: sdk.status, summary: sdk.summary, outputFile: sdk.output_file },
      }];
    default:
      return [{ type: "system", content: "", metadata: sdk }];
  }
}

const BY_TYPE: Record<string, (sdk: Json) => AgentMessage[]> = {
  assistant: fromAssistant,
  user: fromUser,
  result: fromResult,
  system: fromSystem,
  tool_progress: (sdk) => [{
    type: "tool_progress",
    content: `${str(sdk.tool_name)} ${sdk.elapsed_time_seconds}s`,
    metadata: { toolUseId: sdk.tool_use_id, toolName: sdk.tool_name, elapsedSeconds: sdk.elapsed_time_seconds },
  }],
  tool_use_summary: (sdk) => [{
    type: "tool_summary",
    content: str(sdk.summary),
    metadata: { summary: sdk.summary, toolUseIds: sdk.preceding_tool_use_ids },
  }],
};

/** The AgentMessages of one SDK stream message; empty for message types the hub does not use. */
export function agentMessagesFromSdk(sdk: unknown): AgentMessage[] {
  const message = asObject(sdk);
  const map = message && typeof message.type === "string" ? BY_TYPE[message.type] : undefined;
  return map ? map(message!) : [];
}
