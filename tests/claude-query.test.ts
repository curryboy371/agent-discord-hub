// tests/claude-query.test.ts
import { assertEquals } from "jsr:@std/assert@1";
import { cliEnv, isResumeFailure, projectMcpServers, toolGate } from "../backends/claude/query.ts";

Deno.test("tool gate: questions, the run's MCP tools, then the permission prompt", async () => {
  const asked: string[] = [];
  const gate = toolGate({
    onQuestion: (q) => Promise.resolve({ [q.questions[0].question]: "B" }),
    onPermissionRequest: (tool) => (asked.push(tool), Promise.resolve(tool === "Bash")),
  }, ["bot-manager"]);
  const questions = [{ question: "Which?", header: "Pick", options: [] }];
  assertEquals(await gate("AskUserQuestion", { questions }), { behavior: "allow", updatedInput: { questions, answers: { "Which?": "B" } } });
  assertEquals(await gate("mcp__bot-manager__list_channels", { a: 1 }), { behavior: "allow", updatedInput: { a: 1 } });
  assertEquals((await gate("Bash", { command: "ls" })).behavior, "allow");
  assertEquals((await gate("Write", {})).behavior, "deny");
  assertEquals(asked, ["Bash", "Write"]);
});

Deno.test("tool gate: a failing prompt or question denies; without a prompt everything else is denied", async () => {
  const failing = toolGate({
    onQuestion: () => Promise.reject(new Error("timeout")),
    onPermissionRequest: () => Promise.reject(new Error("discord down")),
  }, []);
  assertEquals((await failing("AskUserQuestion", { questions: [] })).behavior, "deny");
  assertEquals((await failing("Bash", {})).behavior, "deny");
  assertEquals((await toolGate({}, [])("mcp__other__x", {})).behavior, "deny");
});

Deno.test("project MCP servers: stdio entries with the folder put into arguments", async () => {
  const dir = await Deno.makeTempDir();
  try {
    assertEquals(await projectMcpServers(dir), undefined);
    await Deno.mkdir(`${dir}/.claude`);
    await Deno.writeTextFile(`${dir}/.claude/mcp.json`, JSON.stringify({
      mcpServers: {
        files: { command: "npx", args: ["srv", "${workspaceFolder:-.}", "${workspaceFolder}/x"], env: { K: "v" } },
        broken: { args: [] },
      },
    }));
    assertEquals(await projectMcpServers(dir), {
      files: { type: "stdio", command: "npx", args: ["srv", dir, `${dir}/x`], env: { K: "v" } },
    });
    await Deno.writeTextFile(`${dir}/.claude/mcp.json`, "{ not json");
    assertEquals(await projectMcpServers(dir), undefined);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("resume failure is recognised by the CLI's text only", () => {
  assertEquals(isResumeFailure(new Error("No conversation found with session ID: abc")), true);
  assertEquals(isResumeFailure(new Error("Claude Code process exited with code 1")), false);
});

Deno.test("CLI env: token-saving defaults that the bot's own environment overrides, and no billing switch", () => {
  const plain = cliEnv({ HOME: "/home/u", ANTHROPIC_API_KEY: "sk-x" });
  assertEquals(plain, {
    HOME: "/home/u",
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: "200000",
    CLAUDE_CODE_MCP_STARTUP_WAIT_MS: "10000",
    CLAUDE_CODE_ENABLE_TASKS: "1",
  });
  const set = cliEnv({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: "400000", CLAUDE_CODE_MCP_STARTUP_WAIT_MS: " " });
  assertEquals(set.CLAUDE_CODE_AUTO_COMPACT_WINDOW, "400000");
  // a blank value is not a setting
  assertEquals(set.CLAUDE_CODE_MCP_STARTUP_WAIT_MS, "10000");
});
