// backends/claude/manager-tools.ts
// Exposes manager actions to Claude as an in-process SDK MCP server.
import { createSdkMcpServer, type McpServerConfig, tool } from "@anthropic-ai/claude-agent-sdk";
import type { ManagerContext } from "../../manager/actions.ts";
import { MANAGER_SERVER_NAME, managerToolDefs, toToolResult } from "../../manager/tool-defs.ts";

export { MANAGER_SERVER_NAME };

export function createManagerMcpServer(ctx: ManagerContext): McpServerConfig {
  return createSdkMcpServer({
    name: MANAGER_SERVER_NAME,
    version: "1.0.0",
    tools: managerToolDefs(ctx.backends.list()).map((def) =>
      tool(def.name, def.description, def.inputSchema, async (args) => toToolResult(await def.handler(ctx, args)))
    ),
  });
}
