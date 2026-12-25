// tests/claude-sdk-messages.test.ts
import { assertEquals } from "jsr:@std/assert@1";
import { agentMessagesFromSdk } from "../backends/claude/sdk-messages.ts";

Deno.test("an assistant turn: joined text first, then tool calls, thinking and unknown blocks", () => {
  const tool = { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/a" } };
  const odd = { type: "image", source: "x" };
  assertEquals(
    agentMessagesFromSdk({
      type: "assistant",
      message: { content: [{ type: "text", text: "a" }, tool, { type: "thinking", thinking: "hm" }, { type: "text", text: "b" }, odd, { type: "thinking", thinking: "" }] },
    }),
    [
      { type: "text", content: "ab" },
      { type: "tool_use", content: "", metadata: tool },
      { type: "thinking", content: "hm" },
      { type: "other", content: JSON.stringify(odd, null, 2), metadata: odd },
    ],
  );
});

Deno.test("a user turn carries tool results", () => {
  assertEquals(agentMessagesFromSdk({ type: "user", message: { content: [{ type: "tool_result", content: "ok" }] } }), [
    { type: "tool_result", content: "ok" },
  ]);
  const structured = { type: "tool_result", content: [{ type: "text", text: "x" }] };
  assertEquals(agentMessagesFromSdk({ type: "user", message: { content: [structured] } })[0].content, JSON.stringify(structured, null, 2));
});

Deno.test("a result reports each denied tool once and then the end of the run", () => {
  const out = agentMessagesFromSdk({
    type: "result",
    subtype: "error_max_turns",
    permission_denials: [
      { tool_name: "Bash", tool_use_id: "1", tool_input: { command: "ls" } },
      { tool_name: "Bash", tool_use_id: "2", tool_input: { command: "ls -a" } },
      { tool_name: "Write", tool_use_id: "3", tool_input: {} },
    ],
  });
  assertEquals(out.map((m) => [m.type, m.metadata?.toolName ?? m.metadata?.subtype]), [
    ["permission_denied", "Bash"],
    ["permission_denied", "Write"],
    ["system", "error"],
  ]);
  assertEquals(out[2].metadata.sdkSubtype, "error_max_turns");
  assertEquals(agentMessagesFromSdk({ type: "result", subtype: "success" })[0].metadata.subtype, "completion");
});

Deno.test("system, progress and summary messages; unknown types give nothing", () => {
  assertEquals(agentMessagesFromSdk({ type: "system", subtype: "task_started", task_id: "k", description: "d", task_type: "x" })[0], {
    type: "task_started",
    content: "d",
    metadata: { taskId: "k", description: "d", taskType: "x" },
  });
  assertEquals(agentMessagesFromSdk({ type: "system", subtype: "init", session_id: "s" })[0].type, "system");
  assertEquals(agentMessagesFromSdk({ type: "tool_progress", tool_name: "Bash", elapsed_time_seconds: 7, tool_use_id: "u" })[0].metadata.elapsedSeconds, 7);
  assertEquals(agentMessagesFromSdk({ type: "tool_use_summary", summary: "s" })[0].content, "s");
  assertEquals(agentMessagesFromSdk({ type: "stream_event" }), []);
  assertEquals(agentMessagesFromSdk(null), []);
});
