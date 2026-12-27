// tests/manager-todos.test.ts
import { assert, assertEquals } from "jsr:@std/assert@1";
import { BackendRegistry } from "../backends/registry.ts";
import type { AgentBackend } from "../backends/types.ts";
import type { RunJob, SubmitResult } from "../hub/runner.ts";
import { TodoService } from "../hub/todos.ts";
import { addTodo, dropTodo, listTodos, type ManagerContext, runTodo, scheduleTodo } from "../manager/actions.ts";
import { managerToolDefs } from "../manager/tool-defs.ts";
import { ChannelRegistry } from "../registry/store.ts";

const backend: AgentBackend = {
  id: "one",
  label: "One",
  effortLevels: ["low"],
  modelHint: "*",
  isValidModel: () => true,
  preflight: () => Promise.resolve([]),
  isResumeFailure: () => false,
  run: () => Promise.resolve({}),
};

function fixture(options: { submit?: SubmitResult; withoutTodos?: boolean } = {}) {
  const root = Deno.makeTempDirSync({ prefix: "manager-todos-" });
  for (const d of ["app-a", "app-b"]) Deno.mkdirSync(`${root}/${d}`);
  const registry = new ChannelRegistry(":memory:", root);
  registry.register({ channelId: "m", guildId: "g", projectPath: root, role: "manager" });
  registry.register({ channelId: "c1", guildId: "g", projectPath: `${root}/app-a`, role: "project" });
  registry.register({ channelId: "c2", guildId: "g", projectPath: `${root}/app-b`, role: "project" });
  const submitted: RunJob[] = [];
  const runner = {
    submit: (job: RunJob): SubmitResult => {
      const result = options.submit ?? "started";
      if (result === "started" || result === "queued") submitted.push(job);
      return result;
    },
    stop: () => false,
    status: () => ({ state: "idle" as const, queued: false }),
  };
  const todos = new TodoService({
    registry,
    runner,
    openBoard: () => Promise.resolve(null),
    announce: () => Promise.resolve(),
  });
  const ctx: ManagerContext = {
    registry,
    backends: new BackendRegistry([backend], "one"),
    runner,
    announce: () => Promise.resolve(),
    managerChannelId: "m",
    guildId: "g",
    ...(!options.withoutTodos && { todos }),
  };
  return { registry, ctx, submitted };
}

Deno.test("add_todo stores a todo for the named channel", async () => {
  const { ctx, registry } = fixture();
  const result = await addTodo(ctx, { channel: "app-a", text: "tidy the volume table" });
  assertEquals(result, { ok: true, text: "Added todo #1 to c1 (app-a): tidy the volume table" });
  assertEquals(registry.listTodos("c1").map((t) => t.text), ["tidy the volume table"]);
});

Deno.test("add_todo reports an unknown channel and a refused todo", async () => {
  const { ctx, registry } = fixture();
  assertEquals((await addTodo(ctx, { channel: "nope", text: "x" })).ok, false);
  assertEquals(await addTodo(ctx, { channel: "c1", text: "  " }), { ok: false, text: "The todo text is empty." });
  assertEquals((await addTodo(ctx, { channel: "c1", text: "x".repeat(4001) })).text, "The todo is too long (limit 4000 characters).");
  for (let n = 0; n < 25; n++) registry.addTodo("c1", `todo ${n}`);
  assertEquals((await addTodo(ctx, { channel: "c1", text: "one more" })).text, "Channel c1 already has 25 todos (the limit). Run or drop one first.");
});

Deno.test("list_todos shows one channel's todos, or every channel's", () => {
  const { ctx, registry } = fixture();
  assertEquals(listTodos(ctx, {}), { ok: true, text: "No todos." });
  registry.addTodo("c1", "tidy the volume table");
  registry.addTodo("c2", "release note");
  registry.addTodo("c2", "bump the\nversion");
  assertEquals(
    listTodos(ctx, {}).text,
    "channel_id | folder | number | run_at | text\nc1 | app-a | 1 | - | tidy the volume table\nc2 | app-b | 1 | - | release note\nc2 | app-b | 2 | - | bump the version",
  );
  assertEquals(listTodos(ctx, { channel: "app-b" }).text, "channel_id | folder | number | run_at | text\nc2 | app-b | 1 | - | release note\nc2 | app-b | 2 | - | bump the version");
  assertEquals(listTodos(ctx, { channel: "app-a" }).text.split("\n").length, 2);
  assertEquals(listTodos(ctx, { channel: "nope" }).ok, false);
});

Deno.test("run_todo runs a channel's todo by number as a task of the manager", async () => {
  const { ctx, registry, submitted } = fixture();
  registry.addTodo("c1", "a");
  registry.addTodo("c1", "tidy the volume table");
  const result = await runTodo(ctx, { channel: "c1", number: 2 });
  assertEquals(result, { ok: true, text: "Todo #2 of c1 is running there; it left the todo list. Results are posted in that channel." });
  assertEquals(submitted, [{ channelId: "c1", prompt: "tidy the volume table", origin: "manager" }]);
  assertEquals(registry.listTodos("c1").map((t) => t.number), [1]);
});

Deno.test("run_todo says when the todo waits, stays, or does not exist", async () => {
  const queued = fixture({ submit: "queued" });
  queued.registry.addTodo("c1", "a");
  assertEquals((await runTodo(queued.ctx, { channel: "c1", number: 1 })).text, "Todo #1 of c1 will run after the current job; it left the todo list.");

  const down = fixture({ submit: "shutting-down" });
  down.registry.addTodo("c1", "a");
  const kept = await runTodo(down.ctx, { channel: "c1", number: 1 });
  assertEquals([kept.ok, kept.text], [false, "The bot is restarting; todo #1 of c1 was not run and stays on the list."]);

  const none = fixture();
  assertEquals(await runTodo(none.ctx, { channel: "c1", number: 4 }), { ok: false, text: "Channel c1 has no todo #4. Call list_todos to see its todos." });
});

Deno.test("run_todo does not run the manager channel's own todos", async () => {
  const { ctx, registry, submitted } = fixture();
  registry.addTodo("m", "a");
  const result = await runTodo(ctx, { channel: "m", number: 1 });
  assertEquals([result.ok, submitted.length], [false, 0]);
  assert(result.text.includes("itself"));
});

Deno.test("drop_todo removes a channel's todo by number", async () => {
  const { ctx, registry } = fixture();
  registry.addTodo("c1", "a");
  assertEquals(await dropTodo(ctx, { channel: "app-a", number: 1 }), { ok: true, text: "Dropped todo #1 of c1: a" });
  assertEquals(registry.countTodos("c1"), 0);
  assertEquals((await dropTodo(ctx, { channel: "c1", number: 1 })).ok, false);
});

Deno.test("without the todo service the todo tools say so instead of failing", async () => {
  const { ctx } = fixture({ withoutTodos: true });
  for (const result of [listTodos(ctx, {}), await addTodo(ctx, { channel: "c1", text: "x" }), await runTodo(ctx, { channel: "c1", number: 1 }), await dropTodo(ctx, { channel: "c1", number: 1 })]) {
    assertEquals(result, { ok: false, text: "Todos are not available in this bot." });
  }
});

Deno.test("the manager has the five todo tools", async () => {
  const { ctx, registry } = fixture();
  const defs = managerToolDefs([backend]);
  assertEquals(defs.map((d) => d.name).filter((n) => n.includes("todo")), ["list_todos", "add_todo", "run_todo", "drop_todo", "schedule_todo"]);
  const add = defs.find((d) => d.name === "add_todo")!;
  assertEquals((await add.handler(ctx, { channel: "c1", text: "from the tool" })).ok, true);
  assertEquals(registry.countTodos("c1"), 1);
});

function tomorrowAt(time: string): string {
  const d = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${time}`;
}

Deno.test("add_todo with at stores the run time", async () => {
  const { ctx, registry } = fixture();
  const result = await addTodo(ctx, { channel: "app-a", text: "later", at: tomorrowAt("09:00") });
  assertEquals(result.ok, true);
  assert(result.text.includes("It runs at "));
  assert(registry.listTodos("c1")[0].runAt !== null);
  assert(listTodos(ctx, {}).text.includes("09:00 | later"));
});

Deno.test("add_todo refuses a bad time, a past time and a manager channel", async () => {
  const { ctx, registry } = fixture();
  assertEquals((await addTodo(ctx, { channel: "app-a", text: "x", at: "soon" })).ok, false);
  assertEquals((await addTodo(ctx, { channel: "app-a", text: "x", at: "2020-01-01 09:00" })).text.includes("already past"), true);
  assertEquals((await addTodo(ctx, { channel: "m", text: "x", at: tomorrowAt("09:00") })).ok, false);
  assertEquals(registry.listTodos().length, 0);
});

Deno.test("schedule_todo sets, changes and clears a time by number", async () => {
  const { ctx, registry } = fixture();
  registry.addTodo("c1", "a");
  const set = await scheduleTodo(ctx, { channel: "app-a", number: 1, at: tomorrowAt("09:00") });
  assertEquals(set.ok, true);
  assert(registry.listTodos("c1")[0].runAt !== null);
  const before = registry.listTodos("c1")[0].runAt;
  const changed = await scheduleTodo(ctx, { channel: "app-a", number: 1, at: tomorrowAt("10:30") });
  assertEquals(changed.ok, true);
  assert(registry.listTodos("c1")[0].runAt !== before);
  const cleared = await scheduleTodo(ctx, { channel: "app-a", number: 1 });
  assertEquals(cleared, { ok: true, text: "Todo #1 of c1 has no run time any more; it stays in the list." });
  assertEquals(registry.listTodos("c1")[0].runAt, null);
});

Deno.test("schedule_todo reports a missing todo, a bad time and missing todos support", async () => {
  const { ctx, registry } = fixture();
  assertEquals((await scheduleTodo(ctx, { channel: "app-a", number: 9, at: tomorrowAt("09:00") })).ok, false);
  registry.addTodo("c1", "a");
  assertEquals((await scheduleTodo(ctx, { channel: "app-a", number: 1, at: "soon" })).ok, false);
  const past = await scheduleTodo(ctx, { channel: "app-a", number: 1, at: "2020-01-01 09:00" });
  assertEquals(past.ok, false);
  assert(past.text.includes("already past"));
  registry.addTodo("m", "x");
  const manager = await scheduleTodo(ctx, { channel: "m", number: 1, at: tomorrowAt("09:00") });
  assertEquals(manager.ok, false);
  assert(manager.text.includes("A todo of the manager channel cannot have a run time."), manager.text);
  const without = fixture({ withoutTodos: true });
  assertEquals((await scheduleTodo(without.ctx, { channel: "app-a", number: 1 })).text, "Todos are not available in this bot.");
});
