// tests/manager-tools.test.ts
import { assertEquals } from "jsr:@std/assert@1";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ManagerContext } from "../manager/actions.ts";
import { createManagerMcpServer } from "../backends/claude/manager-tools.ts";

Deno.test("the Claude in-process server still offers the same manager tools", async () => {
  const ctx = { backends: { list: () => [] } } as unknown as ManagerContext;
  const config = createManagerMcpServer(ctx) as unknown as { type: string; name: string; instance: McpServer };
  assertEquals([config.type, config.name], ["sdk", "bot-manager"]);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await config.instance.connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  try {
    const { tools } = await client.listTools();
    assertEquals(tools.map((t: { name: string }) => t.name), [
      "list_channels",
      "set_channel_config",
      "dispatch_task",
      "stop_channel",
      "register_channel",
      "add_schedule",
      "list_schedules",
      "remove_schedule",
      "unregister_channel",
      "list_todos",
      "add_todo",
      "run_todo",
      "drop_todo",
      "schedule_todo",
    ]);
  } finally {
    await client.close();
    await config.instance.close();
  }
});
