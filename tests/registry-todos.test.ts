// tests/registry-todos.test.ts
import { assertEquals, assertThrows } from "jsr:@std/assert@1";
import { DatabaseSync } from "node:sqlite";
import { ChannelRegistry, RegistryError } from "../registry/store.ts";

function fixture() {
  const root = Deno.makeTempDirSync({ prefix: "registry-todos-" });
  const base = `${root}/base`;
  for (const dir of [`${base}/app-a`, `${base}/app-b`]) Deno.mkdirSync(dir, { recursive: true });
  const dbPath = `${root}/data/registry.db`;
  const registry = new ChannelRegistry(dbPath, base);
  registry.register({ channelId: "c1", guildId: "g", projectPath: `${base}/app-a`, role: "project" });
  registry.register({ channelId: "c2", guildId: "g", projectPath: `${base}/app-b`, role: "project" });
  return { root, base, dbPath, registry };
}

Deno.test("a todo gets the channel's next number, counted per channel from 1", () => {
  const { registry } = fixture();
  const first = registry.addTodo("c1", "tidy the volume table");
  const second = registry.addTodo("c1", "add the missing test cases");
  const other = registry.addTodo("c2", "write the release note");
  assertEquals([first.number, second.number, other.number], [1, 2, 1]);
  assertEquals([first.channelId, first.text], ["c1", "tidy the volume table"]);
  assertEquals(first.id !== second.id && second.id !== other.id, true);
  assertEquals(registry.listTodos("c1").map((t) => t.text), ["tidy the volume table", "add the missing test cases"]);
  assertEquals(registry.listTodos().map((t) => `${t.channelId}#${t.number}`), ["c1#1", "c1#2", "c2#1"]);
  assertEquals(registry.countTodos("c1"), 2);
  assertEquals(registry.countTodos("nope"), 0);
  registry.close();
});

Deno.test("a todo is found by its ID or by channel and number, and removed by its ID", () => {
  const { registry } = fixture();
  const a = registry.addTodo("c1", "a");
  const b = registry.addTodo("c1", "b");
  assertEquals(registry.getTodo(b.id)?.text, "b");
  assertEquals(registry.findTodo("c1", 1)?.id, a.id);
  assertEquals(registry.findTodo("c2", 1), null);
  assertEquals(registry.removeTodo(a.id), true);
  assertEquals(registry.removeTodo(a.id), false);
  assertEquals(registry.getTodo(a.id), null);
  assertEquals(registry.listTodos("c1").map((t) => t.number), [2]);
  registry.close();
});

Deno.test("numbers continue after the highest one, so a number on screen never moves to another todo while todos remain", () => {
  const { registry } = fixture();
  registry.addTodo("c1", "a");
  const b = registry.addTodo("c1", "b");
  const c = registry.addTodo("c1", "c");
  registry.removeTodo(b.id);
  assertEquals(registry.addTodo("c1", "d").number, 4);
  registry.removeTodo(c.id);
  assertEquals(registry.listTodos("c1").map((t) => t.number), [1, 4]);
  registry.close();
});

Deno.test("a todo needs a registered channel", () => {
  const { registry } = fixture();
  const err = assertThrows(() => registry.addTodo("nope", "x"), RegistryError);
  assertEquals(err.code, "not-found");
  registry.close();
});

Deno.test("the board message of a channel is stored, read back and cleared", () => {
  const { registry } = fixture();
  assertEquals(registry.getTodoBoardMessage("c1"), null);
  registry.setTodoBoardMessage("c1", "m-1");
  assertEquals([registry.getTodoBoardMessage("c1"), registry.getTodoBoardMessage("c2")], ["m-1", null]);
  registry.setTodoBoardMessage("c1", null);
  assertEquals(registry.getTodoBoardMessage("c1"), null);
  assertEquals(registry.getTodoBoardMessage("nope"), null);
  registry.close();
});

Deno.test("unregistering a channel removes its todos and leaves the others", () => {
  const { registry } = fixture();
  registry.addTodo("c1", "a");
  registry.addTodo("c2", "b");
  registry.unregister("c1");
  assertEquals(registry.listTodos().map((t) => t.channelId), ["c2"]);
  registry.close();
});

Deno.test("todos persist across a reopen", () => {
  const { base, dbPath, registry } = fixture();
  registry.addTodo("c1", "a");
  registry.setTodoBoardMessage("c1", "m-9");
  registry.close();
  const reopened = new ChannelRegistry(dbPath, base);
  assertEquals(reopened.listTodos("c1").map((t) => [t.number, t.text]), [[1, "a"]]);
  assertEquals(reopened.getTodoBoardMessage("c1"), "m-9");
  reopened.close();
});

Deno.test("a database from before todos gains the table and the board column and keeps its channels", () => {
  const { base, dbPath, registry } = fixture();
  registry.close();
  const older = new DatabaseSync(dbPath);
  older.exec("DROP TABLE todos");
  older.exec("ALTER TABLE channels DROP COLUMN todo_board_message_id");
  older.close();
  const reopened = new ChannelRegistry(dbPath, base);
  assertEquals(reopened.list().map((r) => r.channelId), ["c1", "c2"]);
  assertEquals(reopened.getTodoBoardMessage("c1"), null);
  assertEquals(reopened.addTodo("c1", "a").number, 1);
  reopened.close();
});

Deno.test("a todo can carry a run time that is set, changed and cleared", () => {
  const { registry } = fixture();
  const plain = registry.addTodo("c1", "a");
  assertEquals(plain.runAt, null);
  const timed = registry.addTodo("c1", "b", "2026-12-30T00:00:00.000Z");
  assertEquals(timed.runAt, "2026-12-30T00:00:00.000Z");
  assertEquals(registry.listTimedTodos().map((t) => t.id), [timed.id]);
  assertEquals(registry.setTodoRunAt(plain.id, "2026-12-29T00:00:00.000Z"), true);
  assertEquals(registry.listTimedTodos().map((t) => t.id), [plain.id, timed.id]);
  assertEquals(registry.setTodoRunAt(timed.id, null), true);
  assertEquals(registry.getTodo(timed.id)!.runAt, null);
  assertEquals(registry.listTimedTodos().map((t) => t.id), [plain.id]);
  assertEquals(registry.setTodoRunAt(9999, null), false);
  registry.close();
});

Deno.test("a database made before run times opens, and its todos have none", () => {
  const { base, dbPath, registry } = fixture();
  registry.addTodo("c1", "old todo");
  registry.close();
  const older = new DatabaseSync(dbPath);
  older.exec("ALTER TABLE todos DROP COLUMN run_at");
  older.close();
  const reopened = new ChannelRegistry(dbPath, base);
  assertEquals(reopened.listTodos("c1").map((t) => [t.text, t.runAt]), [["old todo", null]]);
  assertEquals(reopened.addTodo("c1", "new", "2026-12-30T00:00:00.000Z").runAt, "2026-12-30T00:00:00.000Z");
  reopened.close();
});
