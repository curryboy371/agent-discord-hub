// tests/codex-events.test.ts
import { assertEquals } from "jsr:@std/assert@1";
import {
  completedItemMessages,
  contextTokensOf,
  itemOf,
  planServerRequest,
  startedItemMessages,
  userInputResponse,
} from "../backends/codex/events.ts";
import type { ThreadItem } from "../backends/codex/protocol.ts";

const asItem = (value: Record<string, unknown>) => value as unknown as ThreadItem;
const noItems = new Map<string, ThreadItem>();

Deno.test("itemOf takes the item of an item notification and rejects malformed ones", () => {
  assertEquals(itemOf({ item: { type: "plan", id: "p" } }), asItem({ type: "plan", id: "p" }));
  assertEquals(itemOf({ item: { type: "plan" } }), undefined);
  assertEquals(itemOf(null), undefined);
});

Deno.test("a completed agentMessage is text; the runner keeps the last one as the answer", () => {
  assertEquals(completedItemMessages(asItem({ type: "agentMessage", id: "m", text: "done", phase: "final_answer" })), [
    { type: "text", content: "done" },
  ]);
  assertEquals(completedItemMessages(asItem({ type: "agentMessage", id: "m", text: "", phase: null })), []);
  assertEquals(startedItemMessages(asItem({ type: "agentMessage", id: "m", text: "", phase: null })), []);
});

Deno.test("reasoning is thinking", () => {
  assertEquals(completedItemMessages(asItem({ type: "reasoning", id: "r", summary: ["plan the change"], content: [] })), [
    { type: "thinking", content: "plan the change" },
  ]);
  assertEquals(completedItemMessages(asItem({ type: "reasoning", id: "r", summary: [], content: [] })), []);
});

Deno.test("started tool items are tool_use named like Claude's tools", () => {
  const cases: [Record<string, unknown>, string, Record<string, unknown>][] = [
    [{ type: "commandExecution", id: "a", command: "npm test", cwd: "/p" }, "Bash", { command: "npm test" }],
    [{ type: "fileChange", id: "b", changes: [{ path: "/p/x.ts", diff: "" }, { path: "/p/y.ts", diff: "" }] }, "Edit", { file_path: "/p/x.ts" }],
    [{ type: "mcpToolCall", id: "c", server: "bot-manager", tool: "list_channels", arguments: { x: 1 } }, "mcp__bot-manager__list_channels", { x: 1 }],
    [{ type: "webSearch", id: "d", query: "deno serve" }, "WebSearch", { query: "deno serve" }],
  ];
  for (const [item, name, input] of cases) {
    assertEquals(startedItemMessages(asItem(item)), [{ type: "tool_use", content: "", metadata: { id: item.id, name, input } }]);
    assertEquals(completedItemMessages(asItem(item)), []);
  }
});

Deno.test("other items are ignored", () => {
  for (const type of ["userMessage", "plan", "contextCompaction", "imageView", "somethingNew"]) {
    assertEquals(startedItemMessages(asItem({ type, id: "x" })), []);
    assertEquals(completedItemMessages(asItem({ type, id: "x" })), []);
  }
});

Deno.test("a command approval is a Bash prompt; accept or decline", () => {
  const plan = planServerRequest("item/commandExecution/requestApproval", {
    threadId: "t",
    turnId: "u",
    itemId: "i",
    command: "curl x",
    cwd: "/p",
    reason: null,
  }, noItems);
  assertEquals(plan, { kind: "permission", toolName: "Bash", input: { command: "curl x", cwd: "/p" }, allow: { decision: "accept" }, deny: { decision: "decline" } });
});

Deno.test("a file change approval takes its paths from the fileChange item with the same ID", () => {
  const items = new Map([["fc", asItem({ type: "fileChange", id: "fc", changes: [{ path: "/p/a.ts", diff: "" }, { path: "/p/b.ts", diff: "" }] })]]);
  const plan = planServerRequest("item/fileChange/requestApproval", { threadId: "t", turnId: "u", itemId: "fc", reason: "outside the folder" }, items);
  assertEquals(plan, {
    kind: "permission",
    toolName: "Edit",
    input: { file_path: "/p/a.ts", files: ["/p/a.ts", "/p/b.ts"], reason: "outside the folder" },
    allow: { decision: "accept" },
    deny: { decision: "decline" },
  });
});

Deno.test("a file change approval whose item was never seen still asks, without paths", () => {
  const plan = planServerRequest("item/fileChange/requestApproval", { threadId: "t", turnId: "u", itemId: "nope" }, noItems);
  assertEquals(plan.kind === "permission" && plan.input, { file_path: "(unknown file)", files: [] });
});

Deno.test("a permissions request grants exactly what was asked for this turn, or nothing", () => {
  const permissions = { network: { enabled: true }, fileSystem: null };
  const plan = planServerRequest("item/permissions/requestApproval", { threadId: "t", turnId: "u", itemId: "i", cwd: "/p", reason: "fetch deps", permissions }, noItems);
  assertEquals(plan, {
    kind: "permission",
    toolName: "Permissions",
    input: { network: { enabled: true }, reason: "fetch deps" },
    allow: { permissions: { network: { enabled: true } }, scope: "turn" },
    deny: { permissions: {}, scope: "turn" },
  });
});

Deno.test("an MCP elicitation is an MCP prompt", () => {
  const plan = planServerRequest("mcpServer/elicitation/request", { threadId: "t", turnId: null, serverName: "docs", mode: "form", message: "Allow search?", requestedSchema: {} }, noItems);
  assertEquals(plan, {
    kind: "permission",
    toolName: "MCP",
    input: { server: "docs", message: "Allow search?" },
    allow: { action: "accept", content: {}, _meta: null },
    deny: { action: "decline", content: null, _meta: null },
  });
});

Deno.test("requestUserInput becomes the question prompt; secret questions are left out", () => {
  const questions = [
    { id: "a", header: "Pick", question: "Which?", isOther: false, isSecret: false, options: [{ label: "X", description: "x" }] },
    { id: "b", header: "Name", question: "Name?", isOther: true, isSecret: false, options: null },
    { id: "c", header: "Key", question: "Key?", isOther: false, isSecret: true, options: null },
  ];
  const plan = planServerRequest("item/tool/requestUserInput", { threadId: "t", turnId: "u", itemId: "i", questions }, noItems);
  assertEquals(plan, {
    kind: "question",
    questions,
    ask: {
      questions: [
        { question: "Which?", header: "Pick", options: [{ label: "X", description: "x" }], multiSelect: false },
        { question: "Name?", header: "Name", options: [], multiSelect: false },
      ],
    },
  });
  assertEquals(userInputResponse(questions, { "Which?": "X", "Key?": "leaked" }), {
    answers: { a: { answers: ["X"] }, b: { answers: [] }, c: { answers: [] } },
  });
  const onlySecret = planServerRequest("item/tool/requestUserInput", { questions: [questions[2]] }, noItems);
  assertEquals(onlySecret.kind === "question" && onlySecret.ask, null);
});

Deno.test("any other server request is unsupported", () => {
  for (const method of ["item/tool/call", "account/chatgptAuthTokens/refresh", "applyPatchApproval", "execCommandApproval", "bogus"]) {
    assertEquals(planServerRequest(method, {}, noItems), { kind: "unsupported" });
  }
});

Deno.test("an unanswered question whose text names an inherited member gets no answer", () => {
  const questions = ["constructor", "toString", "__proto__", "hasOwnProperty"].map((text, i) => ({
    id: `q${i}`,
    header: "H",
    question: text,
    isOther: true,
    isSecret: false,
    options: null,
  }));
  assertEquals(userInputResponse(questions, {}), {
    answers: { q0: { answers: [] }, q1: { answers: [] }, q2: { answers: [] }, q3: { answers: [] } },
  });
  assertEquals(userInputResponse(questions.slice(0, 1), { constructor: "yes" }).answers.q0, { answers: ["yes"] });
});

Deno.test("contextTokensOf reads the last model call's total tokens of a token usage notification", () => {
  const breakdown = (totalTokens: unknown) => ({
    totalTokens,
    inputTokens: 1,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 1,
    reasoningOutputTokens: 0,
  });
  const params = { threadId: "thr", turnId: "t", tokenUsage: { total: breakdown(900_000), last: breakdown(42_000), modelContextWindow: 400_000 } };
  assertEquals(contextTokensOf(params), 42_000);
  assertEquals(contextTokensOf({ tokenUsage: { last: breakdown("42") } }), undefined);
  assertEquals(contextTokensOf({ tokenUsage: {} }), undefined);
  assertEquals(contextTokensOf(null), undefined);
});
