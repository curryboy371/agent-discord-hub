// tests/manager-mcp-http.test.ts
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ManagerContext } from "../manager/actions.ts";
import { startManagerMcpHost } from "../manager/mcp-http.ts";
import type { ChannelRecord } from "../registry/store.ts";

/** A manager context whose registry holds one channel with the given ID. */
function contextWith(channelId: string): ManagerContext {
  const record: ChannelRecord = {
    channelId,
    guildId: "g",
    projectPath: `/srv/projects/${channelId}`,
    realPath: `/srv/projects/${channelId}`,
    role: "project",
    backend: null,
    model: null,
    effort: null,
    autoApprove: false,
    sessionId: null,
    sessionBackend: null,
    createdAt: "",
    lastJobAt: null,
    contextTokens: null,
    recentPrompts: [],
    sizeSnoozeUntil: null,
    carrySummary: null,
  };
  return {
    registry: { list: () => [record] },
    backends: { list: () => [] },
    runner: { status: () => ({ state: "idle", queued: false }) },
    managerChannelId: "m",
    guildId: "g",
  } as unknown as ManagerContext;
}

async function connect(url: string, token: string): Promise<Client> {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }),
  );
  return client;
}

/** Status of a raw MCP initialize POST with the given Authorization header. */
async function postStatus(url: string, authorization: string): Promise<number> {
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: authorization, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  await res.body?.cancel();
  return res.status;
}

function textOf(result: unknown): string {
  return ((result as { content: { text: string }[] }).content[0]).text;
}

Deno.test("a real MCP client lists and calls the manager tools with a granted token", async () => {
  const host = startManagerMcpHost();
  const grant = host.grant(contextWith("c1"));
  try {
    assert(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(grant.url), grant.url);
    assertEquals(grant.token.length, 64);
    const client = await connect(grant.url, grant.token);
    try {
      const { tools } = await client.listTools();
      assertEquals(tools.length, 14);
      assert(tools.some((t: { name: string }) => t.name === "dispatch_task"));
      const result = await client.callTool({ name: "list_channels", arguments: {} });
      assert(textOf(result).includes("c1 | project"));
    } finally {
      await client.close();
    }
  } finally {
    grant.release();
    await host.close();
  }
});

Deno.test("the todo tools expose their run time arguments through a real MCP client", async () => {
  const host = startManagerMcpHost();
  const grant = host.grant(contextWith("c1"));
  try {
    const client = await connect(grant.url, grant.token);
    try {
      const { tools } = await client.listTools();
      const props = (name: string) =>
        Object.keys((tools.find((t: { name: string }) => t.name === name)?.inputSchema as { properties?: object }).properties ?? {});
      assert(props("add_todo").includes("at"), props("add_todo").join());
      for (const key of ["channel", "number", "at"]) assert(props("schedule_todo").includes(key), key);
    } finally {
      await client.close();
    }
  } finally {
    grant.release();
    await host.close();
  }
});

Deno.test("a wrong or released token gets 401", async () => {
  const host = startManagerMcpHost();
  const grant = host.grant(contextWith("c1"));
  try {
    assertEquals(await postStatus(grant.url, "Bearer not-a-token"), 401);
    assertEquals(await postStatus(grant.url, ""), 401);
    grant.release();
    assertEquals(await postStatus(grant.url, `Bearer ${grant.token}`), 401);
  } finally {
    await host.close();
  }
});

Deno.test("two grants reach their own contexts", async () => {
  const host = startManagerMcpHost();
  const a = host.grant(contextWith("chan-a"));
  const b = host.grant(contextWith("chan-b"));
  try {
    assert(a.token !== b.token);
    for (const [grant, mine, other] of [[a, "chan-a", "chan-b"], [b, "chan-b", "chan-a"]] as const) {
      const client = await connect(grant.url, grant.token);
      try {
        const text = textOf(await client.callTool({ name: "list_channels", arguments: {} }));
        assert(text.includes(mine) && !text.includes(other), text);
      } finally {
        await client.close();
      }
    }
  } finally {
    a.release();
    b.release();
    await host.close();
  }
});

/** A context whose tool handlers record that they ran. */
function spyContext(calls: string[]): ManagerContext {
  return {
    registry: {
      list: () => {
        calls.push("registry.list");
        return [];
      },
    },
    backends: { list: () => [] },
    runner: { status: () => ({ state: "idle", queued: false }) },
    managerChannelId: "m",
    guildId: "g",
  } as unknown as ManagerContext;
}

async function rawStatus(url: string, init: RequestInit): Promise<number> {
  const res = await fetch(url, init);
  await res.body?.cancel();
  return res.status;
}

Deno.test("a path other than /mcp gets 404, also with a body", async () => {
  const host = startManagerMcpHost();
  const grant = host.grant(contextWith("c1"));
  try {
    const other = grant.url.replace(/\/mcp$/, "/other");
    assertEquals(await rawStatus(other, { method: "POST", headers: { Authorization: `Bearer ${grant.token}` }, body: "x".repeat(100_000) }), 404);
    assertEquals(await rawStatus(other, { method: "GET" }), 404);
  } finally {
    grant.release();
    await host.close();
  }
});

Deno.test("GET and DELETE with a valid token get 405", async () => {
  const host = startManagerMcpHost();
  const grant = host.grant(contextWith("c1"));
  try {
    for (const method of ["GET", "DELETE"]) {
      assertEquals(await rawStatus(grant.url, { method, headers: { Authorization: `Bearer ${grant.token}` } }), 405, method);
    }
  } finally {
    grant.release();
    await host.close();
  }
});

Deno.test("a request with a wrong token runs no tool handler", async () => {
  const calls: string[] = [];
  const host = startManagerMcpHost();
  const grant = host.grant(spyContext(calls));
  try {
    const status = await rawStatus(grant.url, {
      method: "POST",
      headers: { Authorization: "Bearer wrong", "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_channels", arguments: {} } }),
    });
    assertEquals(status, 401);
    assertEquals(calls, []);
  } finally {
    grant.release();
    await host.close();
  }
});

Deno.test("a tool call on an already connected client fails after release()", async () => {
  const calls: string[] = [];
  const host = startManagerMcpHost();
  const grant = host.grant(spyContext(calls));
  try {
    const client = await connect(grant.url, grant.token);
    try {
      await client.callTool({ name: "list_channels", arguments: {} });
      assertEquals(calls, ["registry.list"]);
      grant.release();
      await assertRejects(() => client.callTool({ name: "list_channels", arguments: {} }));
      assertEquals(calls, ["registry.list"]);
    } finally {
      await client.close();
    }
  } finally {
    await host.close();
  }
});

Deno.test("a request after close() is refused", async () => {
  const host = startManagerMcpHost();
  const grant = host.grant(contextWith("c1"));
  await host.close();
  await assertRejects(() => postStatus(grant.url, `Bearer ${grant.token}`));
});
