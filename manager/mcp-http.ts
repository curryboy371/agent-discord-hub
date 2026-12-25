// manager/mcp-http.ts
// The manager tools over local HTTP (MCP streamable HTTP, stateless) for backends that run their
// agent in another process. Each job gets its own bearer token; the token selects the job's context.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { ManagerContext } from "./actions.ts";
import { MANAGER_SERVER_NAME, managerToolDefs, toToolResult } from "./tool-defs.ts";

export interface ManagerMcpGrant {
  url: string;
  token: string;
  release(): void;
}

export interface ManagerMcpHost {
  /** Registers a job's manager context. The token is valid until release() is called. */
  grant(ctx: ManagerContext): ManagerMcpGrant;
  close(): Promise<void>;
}

const MCP_PATH = "/mcp";

function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function bearerToken(req: Request): string | undefined {
  const match = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "");
  return match?.[1];
}

function buildServer(ctx: ManagerContext): McpServer {
  const server = new McpServer({ name: MANAGER_SERVER_NAME, version: "1.0.0" });
  for (const def of managerToolDefs(ctx.backends.list())) {
    server.registerTool(
      def.name,
      { description: def.description, inputSchema: def.inputSchema },
      async (args: Record<string, unknown>) => toToolResult(await def.handler(ctx, args)),
    );
  }
  return server;
}

/** Starts the server on 127.0.0.1 with a port chosen by the OS. */
export function startManagerMcpHost(): ManagerMcpHost {
  const grants = new Map<string, ManagerContext>();

  const handle = async (req: Request): Promise<Response> => {
    if (new URL(req.url).pathname !== MCP_PATH) {
      await req.body?.cancel();
      return new Response("Not Found", { status: 404 });
    }
    const token = bearerToken(req);
    const ctx = token === undefined ? undefined : grants.get(token);
    if (!ctx) {
      await req.body?.cancel();
      return new Response("Unauthorized", { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
    }
    // Stateless: no session, so no server-to-client stream (GET) and nothing to delete (DELETE).
    if (req.method !== "POST") {
      await req.body?.cancel();
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
    }
    const server = buildServer(ctx);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    try {
      await server.connect(transport);
      return await transport.handleRequest(req);
    } finally {
      await server.close();
    }
  };

  const http = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen: () => {} }, handle);
  const url = `http://127.0.0.1:${http.addr.port}${MCP_PATH}`;

  return {
    grant(ctx) {
      const token = newToken();
      grants.set(token, ctx);
      return { url, token, release: () => void grants.delete(token) };
    },
    async close() {
      grants.clear();
      await http.shutdown();
    },
  };
}
