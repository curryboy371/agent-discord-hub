// tests/hub-todo-schedule.test.ts
import { assertEquals } from "jsr:@std/assert@1";
import { missedNotice, runNotice, startTodoScheduler } from "../hub/todo-schedule.ts";
import type { TodoRecord } from "../registry/store.ts";

const HOUR = 60 * 60 * 1000;

function local(h: number, mi = 0): Date {
  return new Date(2026, 11, 28, h, mi);
}

function todo(id: number, runAt: Date | null): TodoRecord {
  return { id, channelId: "c1", number: id, text: `t${id}`, createdAt: "", runAt: runAt ? runAt.toISOString() : null };
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function run(todos: TodoRecord[], now: Date, over: { fire?: (t: TodoRecord) => Promise<void> } = {}) {
  const log: string[] = [];
  const stop = startTodoScheduler({
    list: () => todos,
    clearRunAt: (t) => (log.push(`clear ${t.id}`), Promise.resolve()),
    fire: over.fire ?? ((t) => (log.push(`fire ${t.id}`), Promise.resolve())),
    missed: (t) => (log.push(`missed ${t.id}`), Promise.resolve()),
    now: () => now,
    intervalMs: 60_000,
    catchUpMs: 2 * HOUR,
  });
  return { log, stop };
}

Deno.test("a due todo has its time cleared first, then fires", async () => {
  const { log, stop } = run([todo(1, local(10))], local(10, 1));
  await settle();
  stop();
  assertEquals(log, ["clear 1", "fire 1"]);
});

Deno.test("a todo past the catch-up window is reported, not fired", async () => {
  const { log, stop } = run([todo(1, local(7))], local(10));
  await settle();
  stop();
  assertEquals(log, ["clear 1", "missed 1"]);
});

Deno.test("a todo that is not yet due, or has no time, is left alone", async () => {
  const { log, stop } = run([todo(1, local(11)), todo(2, null)], local(10));
  await settle();
  stop();
  assertEquals(log, []);
});

Deno.test("a failing fire is logged and does not stop the other todos", async () => {
  const log2: string[] = [];
  const { log, stop } = run([todo(1, local(10)), todo(2, local(10))], local(10, 1), {
    fire: (t) => t.id === 1 ? Promise.reject(new Error("boom")) : (log2.push(`fire ${t.id}`), Promise.resolve()),
  });
  await settle();
  stop();
  assertEquals(log, ["clear 1", "clear 2"]);
  assertEquals(log2, ["fire 2"]);
});

Deno.test("a list that throws does not escape the timer", () => {
  const stop = startTodoScheduler({
    list: () => {
      throw new Error("db closed");
    },
    clearRunAt: () => Promise.resolve(),
    fire: () => Promise.resolve(),
    missed: () => Promise.resolve(),
    intervalMs: 60_000,
  });
  stop();
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

Deno.test("a clearRunAt that rejects fires nothing and throws nothing", async () => {
  const log: string[] = [];
  const stop = startTodoScheduler({
    list: () => [todo(1, local(10))],
    clearRunAt: () => Promise.reject(new Error("db locked")),
    fire: (t) => (log.push(`fire ${t.id}`), Promise.resolve()),
    missed: (t) => (log.push(`missed ${t.id}`), Promise.resolve()),
    now: () => local(10, 1),
    intervalMs: 60_000,
  });
  await settle();
  stop();
  assertEquals(log, []);
});

Deno.test("a slow clearRunAt does not let the next tick fire the todo again", async () => {
  const log: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => release = resolve);
  const stop = startTodoScheduler({
    list: () => [todo(1, local(10))], // keeps returning the todo with its runAt while clearing is pending
    clearRunAt: () => gate,
    fire: (t) => (log.push(`fire ${t.id}`), Promise.resolve()),
    missed: (t) => (log.push(`missed ${t.id}`), Promise.resolve()),
    now: () => local(10, 1),
    intervalMs: 5,
  });
  await sleep(30);
  stop(); // the todo stays listed, so stop before a later tick can legitimately see it again
  release();
  await sleep(10);
  assertEquals(log, ["fire 1"]);
});

Deno.test("after stop no further tick runs", async () => {
  let lists = 0;
  const stop = startTodoScheduler({
    list: () => (lists++, []),
    clearRunAt: () => Promise.resolve(),
    fire: () => Promise.resolve(),
    missed: () => Promise.resolve(),
    intervalMs: 5,
  });
  await sleep(20);
  stop();
  const seen = lists;
  await sleep(30);
  assertEquals(lists, seen);
});

Deno.test("only a run that stays on the list needs a notice", () => {
  const t = todo(3, null);
  assertEquals(runNotice(t, { kind: "started", todo: t }), null);
  assertEquals(runNotice(t, { kind: "queued", todo: t }), null);
  assertEquals(runNotice(t, { kind: "not-found" }), null);
  assertEquals(runNotice(t, { kind: "unreachable", todo: t }), null);
  assertEquals(
    runNotice(t, { kind: "queue-full", todo: t }),
    "⚠️ 실행 중인 작업과 대기 작업이 이미 있어 할 일 3번을 실행하지 못했어요. 예약은 풀고 목록에 남겨 뒀어요.",
  );
  assertEquals(
    runNotice(t, { kind: "shutting-down", todo: t }),
    "⚠️ 봇이 재시작 중이라 할 일 3번을 실행하지 못했어요. 예약은 풀고 목록에 남겨 뒀어요.",
  );
  assertEquals(
    runNotice(t, { kind: "session-busy", todo: t, pending: "asking" }),
    "⚠️ 세션 확인 때문에 할 일 3번을 실행하지 못했어요. 예약은 풀고 목록에 남겨 뒀어요.",
  );
  assertEquals(
    runNotice(t, { kind: "cancelled", todo: t }),
    "⚠️ 세션 확인 때문에 할 일 3번을 실행하지 못했어요. 예약은 풀고 목록에 남겨 뒀어요.",
  );
});

Deno.test("the missed notice names the time and how to set a new one", () => {
  const t = todo(2, local(7, 30));
  assertEquals(
    missedNotice(t),
    "⚠️ 할 일 2번은 12-28 07:30 예약 시각이 지나 실행하지 않았어요. 예약만 풀고 목록에 남겨 뒀어요. 다시 정하려면 `/todo schedule`을 쓰세요.",
  );
});
