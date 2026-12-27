// tests/hub-todo-commands.test.ts
import { assert, assertEquals } from "jsr:@std/assert@1";
import type { ChatInputCommandInteraction, StringSelectMenuInteraction } from "discord.js";
import type { RunJob, SubmitResult } from "../hub/runner.ts";
import { buildTodoCommand, handleTodoCommand, handleTodoMenu, todoMenuId } from "../hub/todo-commands.ts";
import { TodoService } from "../hub/todos.ts";
import { ChannelRegistry } from "../registry/store.ts";

type Sent = { via: "reply" | "defer" | "edit"; content?: string; ephemeral?: boolean; embeds?: unknown[]; components?: unknown[] };

function setup(options: { pinFails?: boolean; submit?: SubmitResult } = {}) {
  const root = Deno.makeTempDirSync({ prefix: "todo-cmd-" });
  for (const dir of ["manager", "gr-sound-agent", "app-b"]) Deno.mkdirSync(`${root}/${dir}`);
  const registry = new ChannelRegistry(":memory:", root);
  registry.register({ channelId: "m", guildId: "g", projectPath: `${root}/manager`, role: "manager" });
  registry.register({ channelId: "c1", guildId: "g", projectPath: `${root}/gr-sound-agent`, role: "project" });
  registry.register({ channelId: "c2", guildId: "g", projectPath: `${root}/app-b`, role: "project" });
  const submitted: RunJob[] = [];
  let boards = 0;
  const todos = new TodoService({
    registry,
    runner: {
      status: () => ({ state: "idle", queued: false }),
      submit: (job) => {
        const result = options.submit ?? "started";
        if (result === "started" || result === "queued") submitted.push(job);
        return result;
      },
    },
    openBoard: () =>
      Promise.resolve({
        post: () => Promise.resolve({ messageId: `m-${++boards}`, pinned: !options.pinFails }),
        edit: () => Promise.resolve(true),
        remove: () => Promise.resolve(),
      }),
    announce: () => Promise.resolve(),
  });
  const deps = { registry, todos, allowedUserIds: new Set(["u1"]) };

  const interaction = (channelId: string, userId: string) => {
    const sent: Sent[] = [];
    const base = {
      user: { id: userId },
      channelId,
      replied: false,
      deferred: false,
      reply: (p: string | Omit<Sent, "via">) => (sent.push({ via: "reply", ...(typeof p === "string" ? { content: p } : p) }), Promise.resolve()),
      deferReply: (p?: { ephemeral?: boolean }) => (sent.push({ via: "defer", ...(p ?? {}) }), Promise.resolve()),
      editReply: (p: string | Omit<Sent, "via">) => (sent.push({ via: "edit", ...(typeof p === "string" ? { content: p } : p) }), Promise.resolve()),
    };
    return { base, sent };
  };
  const command = async (
    channelId: string,
    sub: "add" | "list" | "schedule",
    args: { text?: string; channel?: string; at?: string; number?: number } = {},
    userId = "u1",
  ) => {
    const { base, sent } = interaction(channelId, userId);
    const i = {
      ...base,
      commandName: "todo",
      options: {
        getSubcommand: () => sub,
        getString: (key: string) => (key === "text" ? args.text ?? null : key === "at" ? args.at ?? null : null),
        getInteger: (key: string) => (key === "number" ? args.number ?? null : null),
        getChannel: (key: string) => (key === "channel" && args.channel ? { id: args.channel } : null),
      },
    } as unknown as ChatInputCommandInteraction;
    await handleTodoCommand(i, deps);
    return sent;
  };
  const menu = async (channelId: string, action: "run" | "drop", todoId: number, userId = "u1") => {
    const { base, sent } = interaction(channelId, userId);
    const i = { ...base, customId: todoMenuId(action), values: [String(todoId)] } as unknown as StringSelectMenuInteraction;
    const handled = await handleTodoMenu(i, deps);
    return { handled, sent };
  };
  return { registry, command, menu, submitted };
}

/** The entries of the menus in a reply: [custom ID, [labels]]. */
function menus(sent: Sent): [string, string[]][] {
  return (sent.components ?? []).map((row) => {
    const select = (row as { toJSON(): { components: { custom_id: string; options: { label: string }[] }[] } }).toJSON().components[0];
    return [select.custom_id, select.options.map((o) => o.label)];
  });
}

Deno.test("/todo has add, schedule and list", () => {
  const command = buildTodoCommand() as unknown as { name: string; options: { name: string; options: { name: string; required?: boolean }[] }[] };
  assertEquals(command.name, "todo");
  assertEquals(command.options.map((s) => [s.name, s.options.map((o) => `${o.name}${o.required ? "!" : ""}`)]), [
    ["add", ["text!", "channel", "at"]],
    ["schedule", ["number!", "at", "channel"]],
    ["list", ["channel"]],
  ]);
});

Deno.test("/todo add stores a todo for the channel it is typed in", async () => {
  const t = setup();
  const sent = await t.command("c1", "add", { text: "tidy the volume table" });
  assertEquals(sent, [{ via: "defer" }, { via: "edit", content: "할 일 1번으로 추가했어요: tidy the volume table" }]);
  assertEquals(t.registry.listTodos("c1").map((x) => x.text), ["tidy the volume table"]);
});

Deno.test("/todo add says when the board could not be pinned", async () => {
  const t = setup({ pinFails: true });
  const sent = await t.command("c1", "add", { text: "a" });
  assert(sent[1].content!.startsWith("할 일 1번으로 추가했어요: a\n"));
  assert(sent[1].content!.includes("고정 권한"));
});

Deno.test("the manager channel adds to another channel and names its folder; a project channel may not", async () => {
  const t = setup();
  const fromManager = await t.command("m", "add", { text: "release note", channel: "c2" });
  assertEquals(fromManager.at(-1)?.content, "**app-b** 할 일 1번으로 추가했어요: release note");
  assertEquals(t.registry.countTodos("c2"), 1);

  const fromProject = await t.command("c1", "add", { text: "x", channel: "c2" });
  assertEquals(fromProject, [{ via: "reply", content: "다른 채널의 할 일은 매니저 채널에서만 다룰 수 있어요.", ephemeral: true }]);
  assertEquals(t.registry.countTodos("c2"), 1);
  // naming its own channel is fine
  assertEquals((await t.command("c1", "add", { text: "y", channel: "c1" })).at(-1)?.content, "할 일 1번으로 추가했어요: y");
});

Deno.test("/todo refuses an unregistered channel, an unregistered target and a stranger", async () => {
  const t = setup();
  assertEquals(await t.command("zzz", "add", { text: "x" }), [
    { via: "reply", content: "이 채널은 등록되어 있지 않아요. `/register`로 먼저 등록해 주세요.", ephemeral: true },
  ]);
  assertEquals(await t.command("m", "list", { channel: "zzz" }), [{ via: "reply", content: "등록되지 않은 채널이에요.", ephemeral: true }]);
  assertEquals(await t.command("c1", "list", {}, "intruder"), [{ via: "reply", content: "허용된 사용자만 쓸 수 있어요.", ephemeral: true }]);
});

Deno.test("/todo add reports a refused todo", async () => {
  const t = setup();
  assertEquals((await t.command("c1", "add", { text: "   " })).at(-1)?.content, "할 일 내용을 적어 주세요.");
  assertEquals((await t.command("c1", "add", { text: "x".repeat(4001) })).at(-1)?.content, "할 일이 너무 길어요 (최대 4000자).");
  for (let n = 0; n < 25; n++) t.registry.addTodo("c1", `todo ${n}`);
  assertEquals((await t.command("c1", "add", { text: "one more" })).at(-1)?.content, "할 일이 가득 찼어요 (최대 25개). 실행하거나 지운 뒤 추가해 주세요.");
});

Deno.test("/todo list in a project channel shows only that channel's todos, with the run and drop menus, to the person alone", async () => {
  const t = setup();
  t.registry.addTodo("c1", "tidy the volume table");
  t.registry.addTodo("c1", "add the missing test cases");
  t.registry.addTodo("c2", "not mine");
  const [reply] = await t.command("c1", "list");
  assertEquals([reply.via, reply.ephemeral, reply.embeds?.length], ["reply", true, 1]);
  const embed = (reply.embeds![0] as { toJSON(): { title: string; description: string } }).toJSON();
  assertEquals(embed.title, "📌 할 일 · gr-sound-agent (2)");
  assertEquals(embed.description, "**1.** tidy the volume table\n**2.** add the missing test cases");
  assertEquals(menus(reply), [
    ["todo:run", ["1. tidy the volume table", "2. add the missing test cases"]],
    ["todo:drop", ["1. tidy the volume table", "2. add the missing test cases"]],
  ]);
});

Deno.test("/todo list with nothing to show says so", async () => {
  const t = setup();
  assertEquals(await t.command("c1", "list"), [{ via: "reply", content: "할 일이 없어요. `/todo add`로 추가할 수 있어요.", ephemeral: true }]);
  assertEquals(await t.command("m", "list"), [{ via: "reply", content: "할 일이 없어요. `/todo add`로 추가할 수 있어요.", ephemeral: true }]);
});

Deno.test("/todo list in the manager channel shows every channel's todos by project; with a channel, that one with its menus", async () => {
  const t = setup();
  t.registry.addTodo("c1", "tidy the volume table");
  t.registry.addTodo("c2", "release note");
  t.registry.addTodo("c2", "bump the version");
  const [all] = await t.command("m", "list");
  assertEquals([all.via, all.ephemeral], ["reply", true]);
  assertEquals(
    all.content,
    "**gr-sound-agent** (1)\n1. tidy the volume table\n\n**app-b** (2)\n1. release note\n2. bump the version\n\n" +
      "실행하거나 지우려면 `/todo list channel:`로 프로젝트를 고르세요.",
  );
  const [one] = await t.command("m", "list", { channel: "c2" });
  assertEquals(menus(one)[0], ["todo:run", ["1. release note", "2. bump the version"]]);
});

Deno.test("the all-channels list is cut to fit one Discord message", async () => {
  const t = setup();
  for (let n = 0; n < 25; n++) {
    t.registry.addTodo("c1", "x".repeat(300));
    t.registry.addTodo("c2", "y".repeat(300));
  }
  const [all] = await t.command("m", "list");
  assert(all.content!.length <= 2000, `length ${all.content!.length}`);
  assert(all.content!.includes("…"));
  assert(all.content!.endsWith("실행하거나 지우려면 `/todo list channel:`로 프로젝트를 고르세요."));
});

Deno.test("the run menu starts the todo and answers the person; the todo leaves the list", async () => {
  const t = setup();
  const todo = t.registry.addTodo("c1", "tidy the volume table");
  const { handled, sent } = await t.menu("c1", "run", todo.id);
  assertEquals(handled, true);
  assertEquals(sent, [{ via: "defer", ephemeral: true }, { via: "edit", content: "할 일 1번을 시작했어요." }]);
  assertEquals(t.submitted, [{ channelId: "c1", prompt: "tidy the volume table", origin: "user" }]);
  assertEquals(t.registry.countTodos("c1"), 0);
});

Deno.test("the run menu says why a todo stays", async () => {
  const queued = setup({ submit: "queued" });
  const a = queued.registry.addTodo("c1", "a");
  assertEquals((await queued.menu("c1", "run", a.id)).sent.at(-1)?.content, "할 일 1번은 지금 작업이 끝나면 이어서 해요.");

  const down = setup({ submit: "shutting-down" });
  const b = down.registry.addTodo("c1", "b");
  assertEquals((await down.menu("c1", "run", b.id)).sent.at(-1)?.content, "봇이 재시작 중이라 할 일 1번은 목록에 남겨 뒀어요.");
  assertEquals(down.registry.countTodos("c1"), 1);

  const gone = setup();
  assertEquals((await gone.menu("c1", "run", 999)).sent.at(-1)?.content, "이미 실행했거나 지운 할 일이에요.");
});

Deno.test("the drop menu removes the todo", async () => {
  const t = setup();
  const todo = t.registry.addTodo("c1", "a");
  assertEquals((await t.menu("c1", "drop", todo.id)).sent, [{ via: "defer", ephemeral: true }, { via: "edit", content: "할 일 1번을 지웠어요." }]);
  assertEquals(t.registry.countTodos("c1"), 0);
  assertEquals((await t.menu("c1", "drop", todo.id)).sent.at(-1)?.content, "이미 실행했거나 지운 할 일이에요.");
});

Deno.test("a project channel's menu cannot reach another channel's todo; the manager channel's can", async () => {
  const t = setup();
  const other = t.registry.addTodo("c2", "release note");
  assertEquals((await t.menu("c1", "drop", other.id)).sent, [
    { via: "reply", content: "다른 채널의 할 일은 매니저 채널에서만 다룰 수 있어요.", ephemeral: true },
  ]);
  assertEquals(t.registry.countTodos("c2"), 1);
  assertEquals((await t.menu("m", "drop", other.id)).sent.at(-1)?.content, "할 일 1번을 지웠어요.");
});

Deno.test("only allowed users may use the menus, and other menus are not handled here", async () => {
  const t = setup();
  const todo = t.registry.addTodo("c1", "a");
  assertEquals((await t.menu("c1", "run", todo.id, "intruder")).sent, [
    { via: "reply", content: "이 메뉴는 허용된 사용자만 쓸 수 있어요.", ephemeral: true },
  ]);
  assertEquals(t.registry.countTodos("c1"), 1);
  const foreign = { customId: "something-else", values: ["1"], user: { id: "u1" }, channelId: "c1" } as unknown as StringSelectMenuInteraction;
  assertEquals(await handleTodoMenu(foreign, { registry: t.registry, todos: {} as TodoService, allowedUserIds: new Set(["u1"]) }), false);
});

function tomorrowAt(time: string): string {
  const d = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${time}`;
}

Deno.test("/todo add with at stores the run time and says when it runs", async () => {
  const t = setup();
  const sent = await t.command("c1", "add", { text: "later", at: tomorrowAt("09:00") });
  const todo = t.registry.listTodos("c1")[0];
  assert(todo.runAt !== null);
  assert(sent.at(-1)?.content?.includes("⏰"));
  assert(sent.at(-1)?.content?.includes("09:00에 자동으로 실행해요"));
});

Deno.test("/todo add with a bad or past time stores nothing and says why", async () => {
  const t = setup();
  const bad = await t.command("c1", "add", { text: "x", at: "soon" });
  assertEquals(bad.at(-1)?.ephemeral, true);
  assert(bad.at(-1)?.content?.includes("형식"));
  const past = await t.command("c1", "add", { text: "x", at: "2020-01-01 09:00" });
  assert(past.at(-1)?.content?.includes("이미 지난 시각"));
  assertEquals(t.registry.listTodos("c1").length, 0);
});

Deno.test("/todo schedule sets, changes and clears a time", async () => {
  const t = setup();
  await t.command("c1", "add", { text: "a" });
  const set = await t.command("c1", "schedule", { number: 1, at: tomorrowAt("09:00") });
  assert(set.at(-1)?.content?.includes("1번"));
  const first = t.registry.listTodos("c1")[0].runAt;
  assert(first !== null);
  await t.command("c1", "schedule", { number: 1, at: tomorrowAt("10:00") });
  assert(t.registry.listTodos("c1")[0].runAt !== first);
  const cleared = await t.command("c1", "schedule", { number: 1 });
  assert(cleared.at(-1)?.content?.includes("예약을 풀었어요"));
  assertEquals(t.registry.listTodos("c1")[0].runAt, null);
});

Deno.test("/todo schedule answers for a missing todo and a bad time", async () => {
  const t = setup();
  const none = await t.command("c1", "schedule", { number: 5, at: tomorrowAt("09:00") });
  assertEquals(none.at(-1)?.content, "5번 할 일이 없어요.");
  await t.command("c1", "add", { text: "a" });
  const bad = await t.command("c1", "schedule", { number: 1, at: "soon" });
  assert(bad.at(-1)?.content?.includes("형식"));
  assertEquals(t.registry.listTodos("c1")[0].runAt, null);
});

Deno.test("/todo schedule is for allowed users, and a manager channel can name another channel", async () => {
  const t = setup();
  await t.command("c1", "add", { text: "a" });
  const denied = await t.command("c1", "schedule", { number: 1, at: tomorrowAt("09:00") }, "u2");
  assertEquals(denied.at(-1)?.content, "허용된 사용자만 쓸 수 있어요.");
  await t.command("m", "schedule", { number: 1, at: tomorrowAt("09:00"), channel: "c1" });
  assert(t.registry.listTodos("c1")[0].runAt !== null);
});
