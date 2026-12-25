// tests/codex-rpc.test.ts
import { assertEquals, assertRejects } from "jsr:@std/assert@1";
import { RpcClosedError, RpcConnection, RpcError, type RpcHandlers } from "../backends/codex/rpc.ts";
import { FakeAppServer, FakeRpcError, type Handler, type Json, NO_REPLY } from "./codex-fake-server.ts";

function connect(handlers: Record<string, Handler>, client: Partial<RpcHandlers> = {}) {
  const fake = new FakeAppServer(handlers);
  const notifications: [string, unknown][] = [];
  const invalid: string[] = [];
  const rpc = new RpcConnection(fake.stdout, fake.stdin, {
    onNotification: (method, params) => void notifications.push([method, params]),
    onRequest: () => Promise.reject(new Error("no handler")),
    onInvalidLine: (line) => void invalid.push(line),
    ...client,
  });
  const done = async () => {
    await rpc.close();
    await rpc.closed;
  };
  return { fake, rpc, notifications, invalid, done };
}

Deno.test("replies are matched to their requests by ID, in any order, and no jsonrpc member is sent", async () => {
  let slowId: Json;
  const t = connect({
    slow: (_params, s) => {
      slowId = s.received.at(-1)!.id;
      return NO_REPLY;
    },
    fast: (params) => ({ echo: params.n }),
  });
  const slow = t.rpc.request("slow", { n: 1 });
  const fast = await t.rpc.request("fast", { n: 2 });
  t.fake.send({ id: slowId, result: { late: true } });
  assertEquals([await slow, fast], [{ late: true }, { echo: 2 }]);
  assertEquals(t.fake.received[0], { id: 1, method: "slow", params: { n: 1 } });
  await t.done();
});

Deno.test("an error reply rejects with RpcError carrying code and message", async () => {
  const t = connect({
    bad: () => {
      throw new FakeRpcError(-32600, "Invalid request: unknown variant");
    },
  });
  const err = await assertRejects(() => t.rpc.request("bad", {}), RpcError);
  assertEquals([err.code, err.message], [-32600, "Invalid request: unknown variant"]);
  await t.done();
});

Deno.test("notifications reach the handler with their params", async () => {
  const t = connect({ ping: () => ({}) });
  t.fake.send({ method: "turn/started", params: { threadId: "t" }, emittedAtMs: 1 } as Json);
  await t.rpc.request("ping");
  assertEquals(t.notifications, [["turn/started", { threadId: "t" }]]);
  assertEquals(t.fake.received.at(-1), { id: 1, method: "ping" });
  await t.done();
});

Deno.test("server requests are answered with the handler's result or an error", async () => {
  const t = connect({}, {
    onRequest: (method) => {
      if (method === "ok") return Promise.resolve({ decision: "accept" });
      if (method === "typed") return Promise.reject(new RpcError(-32601, "unsupported request: typed"));
      return Promise.reject(new Error("boom"));
    },
  });
  assertEquals((await t.fake.request("ok", {})).result, { decision: "accept" });
  assertEquals((await t.fake.request("typed", {})).error, { code: -32601, message: "unsupported request: typed" });
  assertEquals((await t.fake.request("other", {})).error, { code: -32603, message: "boom" });
  await t.done();
});

Deno.test("a line that is not JSON is reported and skipped", async () => {
  const t = connect({ ping: () => ({ pong: true }) });
  t.fake.sendLine("WARNING: not json");
  t.fake.sendLine("[1,2]");
  assertEquals(await t.rpc.request("ping"), { pong: true });
  assertEquals(t.invalid, ["WARNING: not json", "[1,2]"]);
  await t.done();
});

Deno.test("pending requests are rejected when the stream closes, and later requests fail at once", async () => {
  const t = connect({ hang: () => NO_REPLY });
  const pending = t.rpc.request("hang");
  await new Promise((r) => setTimeout(r, 0));
  t.fake.exit(1);
  await assertRejects(() => pending, RpcClosedError);
  await t.rpc.closed;
  await assertRejects(() => t.rpc.request("hang"), RpcClosedError);
  await t.done();
});

Deno.test("close() closes the output stream, which ends the fake process", async () => {
  const t = connect({});
  await t.rpc.close();
  assertEquals(await t.fake.exited, { code: 0, signal: null });
  await t.rpc.closed;
  await assertRejects(() => t.rpc.notify("initialized"), RpcClosedError);
});

Deno.test("a throwing notification or invalid-line handler is reported and the connection goes on", async () => {
  const reported: [string, string][] = [];
  const t = connect({ ping: () => ({ pong: true }) }, {
    onNotification: () => {
      throw new Error("handler bug");
    },
    onInvalidLine: () => {
      throw new Error("logger bug");
    },
    onHandlerError: (err, where) => void reported.push([where, (err as Error).message]),
  });
  const pending = t.rpc.request("ping");
  t.fake.notify("turn/started", { threadId: "t" });
  t.fake.sendLine("not json");
  assertEquals(await pending, { pong: true });
  assertEquals(await t.rpc.request("ping"), { pong: true });
  assertEquals(reported, [["onNotification", "handler bug"], ["onInvalidLine", "logger bug"]]);
  await t.done();
});

Deno.test("abortInput() ends a connection whose input never ends: pending requests fail and closed resolves", async () => {
  const t = connect({ hang: () => NO_REPLY });
  const pending = t.rpc.request("hang");
  await new Promise((r) => setTimeout(r, 0));
  t.rpc.abortInput();
  await assertRejects(() => pending, RpcClosedError);
  await t.rpc.closed;
  await assertRejects(() => t.rpc.request("hang"), RpcClosedError);
  t.rpc.abortInput();
  await t.rpc.close();
});
