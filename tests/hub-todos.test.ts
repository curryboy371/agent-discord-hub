// tests/hub-todos.test.ts
import { assertEquals } from "jsr:@std/assert@1";
import type { RunJob, SubmitResult } from "../hub/runner.ts";
import type { GateResult } from "../hub/session-gate.ts";
import { boardView, MAX_TODO_TEXT, MAX_TODOS, type TodoBoardView, TodoService } from "../hub/todos.ts";
import { ChannelRegistry } from "../registry/store.ts";

interface Options {
  /** What the runner answers to submit (default "started"). */
  submit?: SubmitResult;
  status?: { state: "idle" | "running"; queued: boolean };
  /** What the session gate answers (default: no gate). */
  gate?: { pending?: "judging" | "asking"; result?: GateResult };
  /** Message IDs that Discord no longer has. */
  gone?: Set<string>;
  pinFails?: boolean;
  unreachable?: boolean;
}

function setup(options: Options = {}) {
  const root = Deno.makeTempDirSync({ prefix: "todos-test-" });
  Deno.mkdirSync(`${root}/base/gr-sound-agent`, { recursive: true });
  const registry = new ChannelRegistry(`${root}/registry.db`, `${root}/base`);
  registry.register({ channelId: "c1", guildId: "g", projectPath: `${root}/base/gr-sound-agent`, role: "project" });
  const submitted: RunJob[] = [];
  const announced: string[] = [];
  const gateChecks: string[] = [];
  /** The board messages Discord holds: message ID -> view. */
  const posted = new Map<string, TodoBoardView>();
  const boardLog: string[] = [];
  let nextMessage = 1;
  const gone = options.gone ?? new Set<string>();
  const todos = new TodoService({
    registry,
    runner: {
      status: () => options.status ?? { state: "idle", queued: false },
      submit: (job) => {
        const result = options.submit ?? "started";
        if (result === "started" || result === "queued") submitted.push(job);
        return result;
      },
    },
    ...(options.gate && {
      sessionGate: {
        pendingKind: () => options.gate!.pending,
        check: (channelId, prompt, sender) => {
          gateChecks.push(`${channelId}|${prompt}|${sender}`);
          return Promise.resolve(options.gate!.result ?? {});
        },
      },
    }),
    openBoard: () =>
      Promise.resolve(
        options.unreachable ? null : {
          post: (view) => {
            const messageId = `m-${nextMessage++}`;
            posted.set(messageId, view);
            boardLog.push(`post ${messageId}`);
            return Promise.resolve({ messageId, pinned: !options.pinFails });
          },
          edit: (messageId, view) => {
            if (gone.has(messageId) || !posted.has(messageId)) return Promise.resolve(false);
            posted.set(messageId, view);
            boardLog.push(`edit ${messageId}`);
            return Promise.resolve(true);
          },
          remove: (messageId) => {
            posted.delete(messageId);
            boardLog.push(`remove ${messageId}`);
            return Promise.resolve();
          },
        },
      ),
    announce: (channelId, text) => {
      if (options.unreachable) return Promise.reject(new Error("the Discord channel is not reachable"));
      announced.push(`${channelId}: ${text}`);
      return Promise.resolve();
    },
  });
  return { registry, todos, submitted, announced, gateChecks, posted, boardLog, gone };
}

Deno.test("the board lists the todos by number and offers each one in its menus", () => {
  const view = boardView("gr-sound-agent", [
    { id: 11, channelId: "c1", number: 1, text: "tidy the volume table", createdAt: "", runAt: null },
    { id: 14, channelId: "c1", number: 4, text: "add the\nmissing   test cases", createdAt: "", runAt: null },
  ]);
  assertEquals(view.title, "📌 할 일 · gr-sound-agent (2)");
  assertEquals(view.lines, ["**1.** tidy the volume table", "**4.** add the missing test cases"]);
  assertEquals(view.options, [{ id: 11, label: "1. tidy the volume table" }, { id: 14, label: "4. add the missing test cases" }]);
});

Deno.test("long todos are cut on the board: 150 characters in the list, 100 in a menu entry", () => {
  const view = boardView("app", [{ id: 1, channelId: "c1", number: 12, text: "x".repeat(400), createdAt: "", runAt: null }]);
  assertEquals(view.lines[0], `**12.** ${"x".repeat(149)}…`);
  assertEquals(view.options[0].label.length, 100);
  assertEquals(view.options[0].label, `12. ${"x".repeat(95)}…`);
});

Deno.test("adding a todo stores it, posts the board and remembers the board's message", async () => {
  const t = setup();
  const added = await t.todos.add("c1", "  tidy the volume table  ");
  assertEquals(added.ok && [added.todo.number, added.todo.text, added.pinned], [1, "tidy the volume table", true]);
  assertEquals(t.boardLog, ["post m-1"]);
  assertEquals(t.registry.getTodoBoardMessage("c1"), "m-1");
  assertEquals(t.posted.get("m-1")?.lines, ["**1.** tidy the volume table"]);
});

Deno.test("the next todo edits the same board; a new pin is not tried", async () => {
  const t = setup();
  await t.todos.add("c1", "a");
  const second = await t.todos.add("c1", "b");
  assertEquals(second.ok && second.pinned, null);
  assertEquals(t.boardLog, ["post m-1", "edit m-1"]);
  assertEquals(t.posted.get("m-1")?.title, "📌 할 일 · gr-sound-agent (2)");
});

Deno.test("a board that someone deleted is posted again", async () => {
  const t = setup();
  await t.todos.add("c1", "a");
  t.gone.add("m-1");
  await t.todos.add("c1", "b");
  assertEquals(t.boardLog, ["post m-1", "post m-2"]);
  assertEquals(t.registry.getTodoBoardMessage("c1"), "m-2");
});

Deno.test("a board that could not be pinned is still posted, and add says so", async () => {
  const t = setup({ pinFails: true });
  const added = await t.todos.add("c1", "a");
  assertEquals(added.ok && added.pinned, false);
  assertEquals(t.registry.getTodoBoardMessage("c1"), "m-1");
});

Deno.test("add refuses an empty text, a text over the limit, a full list and an unregistered channel", async () => {
  const t = setup();
  assertEquals(await t.todos.add("c1", "   "), { ok: false, reason: "empty" });
  assertEquals(await t.todos.add("c1", "x".repeat(MAX_TODO_TEXT + 1)), { ok: false, reason: "too-long" });
  assertEquals((await t.todos.add("c1", "x".repeat(MAX_TODO_TEXT))).ok, true);
  assertEquals(await t.todos.add("nope", "a"), { ok: false, reason: "not-registered" });
  for (let i = 1; i < MAX_TODOS; i++) t.registry.addTodo("c1", `todo ${i}`);
  assertEquals(await t.todos.add("c1", "one too many"), { ok: false, reason: "full" });
  assertEquals(t.registry.countTodos("c1"), MAX_TODOS);
});

Deno.test("dropping a todo updates the board; dropping the last one removes the board", async () => {
  const t = setup();
  const a = await t.todos.add("c1", "a");
  const b = await t.todos.add("c1", "b");
  if (!a.ok || !b.ok) throw new Error("setup failed");
  assertEquals((await t.todos.drop(a.todo.id))?.text, "a");
  assertEquals(t.posted.get("m-1")?.lines, ["**2.** b"]);
  assertEquals(await t.todos.drop(a.todo.id), null);
  await t.todos.drop(b.todo.id);
  assertEquals(t.boardLog.at(-1), "remove m-1");
  assertEquals([t.posted.size, t.registry.getTodoBoardMessage("c1")], [0, null]);
});

Deno.test("running a todo announces it, submits its text as the person's job and takes it off the list", async () => {
  const t = setup();
  const added = await t.todos.add("c1", "tidy the volume table");
  if (!added.ok) throw new Error("setup failed");
  const result = await t.todos.run(added.todo.id, "user");
  assertEquals(result.kind, "started");
  assertEquals(t.announced, ["c1: ▶ **할 일 실행** (1번)\ntidy the volume table"]);
  assertEquals(t.submitted, [{ channelId: "c1", prompt: "tidy the volume table", origin: "user" }]);
  assertEquals(t.registry.countTodos("c1"), 0);
  assertEquals(t.boardLog.at(-1), "remove m-1");
});

Deno.test("a todo that has to wait for the running job also leaves the list", async () => {
  const t = setup({ submit: "queued", status: { state: "running", queued: false } });
  const added = await t.todos.add("c1", "a");
  if (!added.ok) throw new Error("setup failed");
  assertEquals((await t.todos.run(added.todo.id, "user")).kind, "queued");
  assertEquals(t.registry.countTodos("c1"), 0);
});

Deno.test("a todo stays on the list when the channel cannot take it", async () => {
  // a job runs and another waits: nothing is announced
  const full = setup({ status: { state: "running", queued: true } });
  const a = await full.todos.add("c1", "a");
  if (!a.ok) throw new Error("setup failed");
  assertEquals((await full.todos.run(a.todo.id, "user")).kind, "queue-full");
  assertEquals([full.announced.length, full.registry.countTodos("c1")], [0, 1]);

  // the bot is restarting: the announcement is taken back
  const down = setup({ submit: "shutting-down" });
  const b = await down.todos.add("c1", "b");
  if (!b.ok) throw new Error("setup failed");
  assertEquals((await down.todos.run(b.todo.id, "user")).kind, "shutting-down");
  assertEquals(down.announced.at(-1), "c1: ⚠️ 위 할 일은 실행되지 않아 목록에 남겨 뒀어요.");
  assertEquals(down.registry.countTodos("c1"), 1);

  // the channel is gone from Discord
  const lost = setup({ unreachable: true });
  const c = lost.registry.addTodo("c1", "c");
  assertEquals((await lost.todos.run(c.id, "user")).kind, "unreachable");
  assertEquals(lost.registry.countTodos("c1"), 1);
});

Deno.test("an idle channel's session is checked before a todo runs, and the choice goes with the job", async () => {
  const t = setup({ gate: { result: { fresh: "clear" } } });
  const added = await t.todos.add("c1", "a");
  if (!added.ok) throw new Error("setup failed");
  assertEquals((await t.todos.run(added.todo.id, "user")).kind, "started");
  assertEquals(t.gateChecks, ["c1|a|user"]);
  assertEquals(t.submitted, [{ channelId: "c1", prompt: "a", origin: "user", fresh: "clear" }]);
});

Deno.test("a todo stays when the person's session question is open, or was cancelled", async () => {
  const open = setup({ gate: { pending: "asking" } });
  const a = await open.todos.add("c1", "a");
  if (!a.ok) throw new Error("setup failed");
  assertEquals(await open.todos.run(a.todo.id, "user"), { kind: "session-busy", todo: a.todo, pending: "asking" });
  assertEquals([open.announced.length, open.gateChecks.length, open.registry.countTodos("c1")], [0, 0, 1]);

  const cancelled = setup({ gate: { result: { cancelled: true } } });
  const b = await cancelled.todos.add("c1", "b");
  if (!b.ok) throw new Error("setup failed");
  assertEquals((await cancelled.todos.run(b.todo.id, "user")).kind, "cancelled");
  assertEquals([cancelled.submitted.length, cancelled.registry.countTodos("c1")], [0, 1]);
});

Deno.test("a busy channel's session is not checked: the todo waits like a queued message", async () => {
  const t = setup({ submit: "queued", status: { state: "running", queued: false }, gate: { result: { fresh: "clear" } } });
  const added = await t.todos.add("c1", "a");
  if (!added.ok) throw new Error("setup failed");
  await t.todos.run(added.todo.id, "user");
  assertEquals(t.gateChecks, []);
  assertEquals(t.submitted, [{ channelId: "c1", prompt: "a", origin: "user" }]);
});

Deno.test("the manager runs a todo as its own task", async () => {
  const t = setup({ gate: { pending: "asking", result: {} } });
  const added = await t.todos.add("c1", "a");
  if (!added.ok) throw new Error("setup failed");
  // a person's open question does not hold a manager task back (as with dispatch_task)
  assertEquals((await t.todos.run(added.todo.id, "manager")).kind, "started");
  assertEquals(t.gateChecks, ["c1|a|manager"]);
  assertEquals(t.submitted[0].origin, "manager");
});

Deno.test("running a todo that is gone finds nothing", async () => {
  const t = setup();
  assertEquals(await t.todos.run(999, "user"), { kind: "not-found" });
});

Deno.test("two changes at once still leave one board", async () => {
  const t = setup();
  await Promise.all([t.todos.add("c1", "a"), t.todos.add("c1", "b")]);
  assertEquals(t.boardLog, ["post m-1", "edit m-1"]);
  assertEquals(t.posted.get("m-1")?.lines.length, 2);
});

Deno.test("a channel Discord cannot reach keeps its todos; only the board is skipped", async () => {
  const t = setup({ unreachable: true });
  const added = await t.todos.add("c1", "a");
  assertEquals(added.ok && added.pinned, null);
  assertEquals(t.registry.countTodos("c1"), 1);
});

Deno.test("a long todo runs in full; only its announcement is cut to fit one Discord message", async () => {
  const t = setup();
  const text = "y".repeat(MAX_TODO_TEXT);
  const added = await t.todos.add("c1", text);
  if (!added.ok) throw new Error("setup failed");
  await t.todos.run(added.todo.id, "user");
  assertEquals(t.submitted[0].kind === "summarize-only" ? "" : t.submitted[0].prompt, text);
  assertEquals(t.announced[0], `c1: ▶ **할 일 실행** (1번)\n${"y".repeat(1799)}…`);
  assertEquals(MAX_TODO_TEXT, 4000);
});

const FUTURE = new Date(2030, 0, 2, 9, 5);

Deno.test("the board shows the time of a timed todo", () => {
  const view = boardView("app", [
    { id: 1, channelId: "c1", number: 1, text: "plain", createdAt: "", runAt: null },
    { id: 2, channelId: "c1", number: 2, text: "timed", createdAt: "", runAt: FUTURE.toISOString() },
  ]);
  assertEquals(view.lines, ["**1.** plain", "**2.** ⏰ 01-02 09:05 timed"]);
  assertEquals(view.options[1].label, "2. ⏰01-02 09:05 timed");
});

Deno.test("a todo added with a time stores it", async () => {
  const t = setup();
  const added = await t.todos.add("c1", "run later", FUTURE);
  assertEquals(added.ok && added.todo.runAt, FUTURE.toISOString());
  assertEquals(t.posted.get("m-1")?.lines, ["**1.** ⏰ 01-02 09:05 run later"]);
});

Deno.test("a time is refused in a manager channel", async () => {
  const t = setup();
  const base = t.registry.get("c1")!.projectPath.replace(/\/[^/]+$/, "");
  Deno.mkdirSync(`${base}/manager`);
  t.registry.register({ channelId: "m", guildId: "g", projectPath: `${base}/manager`, role: "manager" });
  assertEquals(await t.todos.add("m", "x", FUTURE), { ok: false, reason: "manager-channel" });
  const plain = await t.todos.add("m", "x");
  assertEquals(plain.ok, true);
  const id = plain.ok ? plain.todo.id : 0;
  assertEquals(await t.todos.reschedule(id, FUTURE), { ok: false, reason: "manager-channel" });
});

Deno.test("reschedule sets, changes and clears the time and refreshes the board", async () => {
  const t = setup();
  const added = await t.todos.add("c1", "a");
  const id = added.ok ? added.todo.id : 0;
  const set = await t.todos.reschedule(id, FUTURE);
  assertEquals(set.ok && set.todo.runAt, FUTURE.toISOString());
  assertEquals(t.posted.get("m-1")?.lines, ["**1.** ⏰ 01-02 09:05 a"]);
  const later = new Date(2030, 0, 3, 10, 0);
  const changed = await t.todos.reschedule(id, later);
  assertEquals(changed.ok && changed.todo.runAt, later.toISOString());
  const cleared = await t.todos.reschedule(id, null);
  assertEquals(cleared.ok && cleared.todo.runAt, null);
  assertEquals(t.posted.get("m-1")?.lines, ["**1.** a"]);
  assertEquals(await t.todos.reschedule(9999, FUTURE), { ok: false, reason: "not-found" });
});
