// tests/backend-claude.test.ts
import { assert, assertEquals, assertStrictEquals } from "jsr:@std/assert@1";
import { claudeContextTokens, createClaudeBackend, DISCORD_CONTEXT_PROMPT } from "../backends/claude/backend.ts";
import { withManagerRouting } from "../manager/routing-prompt.ts";
import { CLAUDE_EFFORT_LEVELS, isClaudeEffort, isClaudeModel } from "../backends/claude/rules.ts";
import type { AgentMessage, RunRequest } from "../backends/types.ts";
import type { ClaudeRun, runClaude } from "../backends/claude/query.ts";
import type { ManagerContext } from "../manager/actions.ts";

function request(overrides: Partial<RunRequest> = {}): RunRequest {
  return {
    channelId: "c1",
    workDir: "/srv/projects/app-a",
    prompt: "hi",
    controller: new AbortController(),
    timeoutMs: null,
    onSessionId: () => {},
    onMessages: () => {},
    onQuestion: () => Promise.resolve({}),
    onPermissionRequest: () => Promise.resolve(false),
    ...overrides,
  };
}

/** A stand-in for runClaude that records the run and plays the given SDK messages. */
function fakeRunner(messages: unknown[] = [
  { type: "system", subtype: "init", session_id: "s-1" },
  { type: "assistant", message: { content: [{ type: "text", text: "hello" }] } },
]) {
  const seen: { run?: ClaudeRun } = {};
  const runner: typeof runClaude = (run) => {
    seen.run = run;
    for (const m of messages) run.onSdkMessage(m as Parameters<ClaudeRun["onSdkMessage"]>[0]);
    return Promise.resolve({ sessionId: "s-1", cancelled: false });
  };
  return { seen, runner };
}

Deno.test("Claude model and effort rules", () => {
  for (const ok of ["opus", "sonnet", "haiku", "fable", "opus[1m]", "claude-opus-5-5"]) {
    assertEquals(isClaudeModel(ok), true, ok);
  }
  for (const bad of ["", "gpt-4", "Opus", "claude-", "opus; rm"]) {
    assertEquals(isClaudeModel(bad), false, bad);
  }
  assertEquals([...CLAUDE_EFFORT_LEVELS], ["low", "medium", "high", "max"]);
  assertEquals([isClaudeEffort("max"), isClaudeEffort("xhigh")], [true, false]);
});

Deno.test("the backend describes itself and carries its defaults", () => {
  const backend = createClaudeBackend({ defaultModel: "opus", defaultEffort: "high" });
  assertEquals([backend.id, backend.label, backend.defaultModel, backend.defaultEffort], ["claude", "Claude", "opus", "high"]);
  assertEquals([backend.isValidModel("sonnet"), backend.isValidModel("gpt-4")], [true, false]);
  assertEquals([...backend.effortLevels], ["low", "medium", "high", "max"]);
  assertEquals(createClaudeBackend().defaultModel, undefined);
  assertEquals(backend.cheapModel, "haiku");
});

Deno.test("preflight reports per-use billing env and passes a clean env", async () => {
  const backend = createClaudeBackend();
  assertEquals(await backend.preflight({ HOME: "/home/u" }), []);
  const problems = await backend.preflight({ ANTHROPIC_API_KEY: "sk-x", CLAUDE_CODE_USE_BEDROCK: "1" });
  assertEquals(problems.length, 1);
  assert(problems[0].includes("ANTHROPIC_API_KEY, CLAUDE_CODE_USE_BEDROCK"));
});

Deno.test("isResumeFailure matches the CLI's missing-session text only", () => {
  const backend = createClaudeBackend();
  assert(backend.isResumeFailure(new Error("No conversation found with session ID: abc")));
  assert(!backend.isResumeFailure(new Error("Claude Code process exited with code 1")));
});

Deno.test("run passes the job to the Claude client with the hub's options", async () => {
  const { seen, runner } = fakeRunner();
  const sessionIds: string[] = [];
  const messages: AgentMessage[] = [];
  const onQuestion = () => Promise.resolve({});
  const onPermissionRequest = () => Promise.resolve(true);
  const result = await createClaudeBackend({ runner }).run(request({
    sessionId: "s-0",
    model: "sonnet",
    effort: "high",
    onSessionId: (id) => sessionIds.push(id),
    onMessages: (batch) => messages.push(...batch),
    onQuestion,
    onPermissionRequest,
  }));
  assertEquals(result.sessionId, "s-1");
  const o = seen.run!;
  assertEquals(
    [o.workDir, o.prompt, o.sessionId, o.channelId, o.model, o.effort, o.timeoutMs, o.systemAppend, o.extraMcpServers],
    ["/srv/projects/app-a", "hi", "s-0", "c1", "sonnet", "high", null, DISCORD_CONTEXT_PROMPT, undefined],
  );
  assertStrictEquals(o.onQuestion, onQuestion);
  assertStrictEquals(o.onPermissionRequest, onPermissionRequest);
  assertEquals(sessionIds, ["s-1"]);
  assert(messages.some((m) => m.type === "text" && m.content === "hello"));
});

Deno.test("run leaves model and effort unset when the request has none", async () => {
  const { seen, runner } = fakeRunner();
  await createClaudeBackend({ runner }).run(request());
  assertEquals(["model" in seen.run!, "effort" in seen.run!, "sessionId" in seen.run!], [false, false, false]);
});

Deno.test("run offers manager tools as the in-process MCP server", async () => {
  const { seen, runner } = fakeRunner();
  const managerTools = { backends: { list: () => [] } } as unknown as ManagerContext;
  await createClaudeBackend({ runner }).run(request({ managerTools }));
  assertEquals(Object.keys(seen.run!.extraMcpServers ?? {}), ["bot-manager"]);
  // and the manager's routing instructions after the Discord context
  assertEquals(seen.run!.systemAppend, withManagerRouting(DISCORD_CONTEXT_PROMPT, true));
});

/** An SDK assistant message with this usage; `parent` is set for a subagent's message. */
function assistant(usage: Record<string, number | null>, parent: string | null = null) {
  return { type: "assistant", parent_tool_use_id: parent, message: { content: [{ type: "text", text: "x" }], usage } };
}

Deno.test("claudeContextTokens adds input, cache and output tokens of a main-conversation assistant message", () => {
  const usage = { input_tokens: 10, cache_read_input_tokens: 200_000, cache_creation_input_tokens: 3_000, output_tokens: 500 };
  assertEquals(claudeContextTokens(assistant(usage)), 203_510);
  assertEquals(claudeContextTokens(assistant({ input_tokens: 7, cache_read_input_tokens: null, output_tokens: 1 })), 8);
  assertEquals(claudeContextTokens(assistant(usage, "toolu_1")), undefined);
  assertEquals(claudeContextTokens({ type: "result", usage }), undefined);
  assertEquals(claudeContextTokens({ type: "assistant", parent_tool_use_id: null, message: {} }), undefined);
});

Deno.test("claudeContextTokens ignores a synthetic assistant message: all-zero usage or model <synthetic>", () => {
  const zero = { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 };
  assertEquals(claudeContextTokens(assistant(zero)), undefined);
  const synthetic = assistant({ input_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, output_tokens: 1 });
  assertEquals(claudeContextTokens({ ...synthetic, message: { ...synthetic.message, model: "<synthetic>" } }), undefined);
  assertEquals(claudeContextTokens({ ...synthetic, message: { ...synthetic.message, model: "claude-haiku" } }), 106);
});

Deno.test("a synthetic assistant message arriving last does not overwrite the reported size", async () => {
  const { runner } = fakeRunner([
    { type: "system", subtype: "init", session_id: "s-1" },
    assistant({ input_tokens: 5, cache_read_input_tokens: 100_000, cache_creation_input_tokens: 0, output_tokens: 20 }),
    {
      type: "assistant",
      parent_tool_use_id: null,
      message: { model: "<synthetic>", content: [{ type: "text", text: "API Error" }], usage: { input_tokens: 0, output_tokens: 0 } },
    },
  ]);
  const sizes: number[] = [];
  await createClaudeBackend({ runner }).run(request({ onUsage: (u) => void sizes.push(u.contextTokens) }));
  assertEquals(sizes, [100_025]);
});

Deno.test("run reports usage from the main conversation's assistant messages only", async () => {
  const { runner } = fakeRunner([
    { type: "system", subtype: "init", session_id: "s-1" },
    assistant({ input_tokens: 5, cache_read_input_tokens: 100_000, cache_creation_input_tokens: 0, output_tokens: 20 }),
    assistant({ input_tokens: 900, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 }, "toolu_9"),
    assistant({ input_tokens: 5, cache_read_input_tokens: 100_100, cache_creation_input_tokens: 50, output_tokens: 40 }),
  ]);
  const usage: number[] = [];
  await createClaudeBackend({ runner }).run(request({ onUsage: (u) => void usage.push(u.contextTokens) }));
  assertEquals(usage, [100_025, 100_195]);
  // without a usage callback nothing breaks
  await createClaudeBackend({ runner }).run(request());
});
