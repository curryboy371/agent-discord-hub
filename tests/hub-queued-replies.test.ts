// tests/hub-queued-replies.test.ts
import { assertEquals } from "jsr:@std/assert@1";
import { parseQueueButtonId, queueButtonId, QueuedReplies } from "../hub/queued-replies.ts";
import type { RunJob, SubmitResult } from "../hub/runner.ts";
import type { AddTodoResult } from "../hub/todos.ts";

function setup(options: { add?: AddTodoResult } = {}) {
  /** The job waiting in channel c1, if any. */
  let waiting: RunJob | undefined;
  const resubmitted: RunJob[] = [];
  const discarded: string[][] = [];
  const todoTexts: string[] = [];
  const replyLog: string[] = [];
  const replies = new QueuedReplies({
    runner: {
      cancelQueued: (_channelId, id) => {
        const job = waiting;
        if (!job || (id !== undefined && (job.kind === "summarize-only" || job.id !== id))) return undefined;
        waiting = undefined;
        return job;
      },
      submit: (job): SubmitResult => {
        resubmitted.push(job);
        waiting = job;
        return "queued";
      },
    },
    todos: {
      add: (_channelId, text) => {
        todoTexts.push(text);
        return Promise.resolve(
          options.add ?? { ok: true, todo: { id: 7, channelId: "c1", number: 3, text, createdAt: "", runAt: null }, pinned: null },
        );
      },
    },
    discard: (files) => {
      discarded.push(files);
      return Promise.resolve();
    },
  });
  /** Queues a job the way the message handler does and tracks its reply. */
  const queue = (id: string, files: string[] = []) => {
    waiting = { channelId: "c1", prompt: `job ${id}`, origin: "user", id };
    replies.track(id, { settle: (text) => (replyLog.push(`${id}: ${text ?? "(buttons removed)"}`), Promise.resolve()), savedFiles: files });
  };
  return { replies, queue, resubmitted, discarded, todoTexts, replyLog, waiting: () => waiting };
}

Deno.test("a queue button's ID names the action and the waiting job", () => {
  assertEquals(queueButtonId("cancel", "q-1"), "queue:cancel:q-1");
  assertEquals(parseQueueButtonId("queue:todo:q-1"), { action: "todo", id: "q-1" });
  assertEquals(parseQueueButtonId("queue:cancel:"), null);
  assertEquals(parseQueueButtonId("queue:other:q-1"), null);
  assertEquals(parseQueueButtonId("expand:q-1"), null);
});

Deno.test("cancel removes the waiting job and the files saved for it", async () => {
  const t = setup();
  t.queue("q-1", ["/p/.agent-uploads/a.png"]);
  assertEquals(await t.replies.press("c1", "q-1", "cancel"), { settled: true, text: "대기 작업을 취소했어요." });
  assertEquals(t.waiting(), undefined);
  assertEquals(t.discarded, [["/p/.agent-uploads/a.png"]]);
});

Deno.test("moving to the todos stores the prompt and keeps its files", async () => {
  const t = setup();
  t.queue("q-1", ["/p/.agent-uploads/a.png"]);
  assertEquals(await t.replies.press("c1", "q-1", "todo"), { settled: true, text: "할 일 3번으로 옮겼어요." });
  assertEquals(t.todoTexts, ["job q-1"]);
  assertEquals([t.waiting(), t.discarded.length], [undefined, 0]);
});

Deno.test("when the todo list cannot take it, the job goes back to waiting", async () => {
  const full = setup({ add: { ok: false, reason: "full" } });
  full.queue("q-1");
  assertEquals(await full.replies.press("c1", "q-1", "todo"), {
    settled: false,
    text: "할 일이 가득 차서(최대 25개) 옮기지 못했어요. 대기 작업은 그대로예요.",
  });
  assertEquals(full.resubmitted.map((j) => j.kind === "summarize-only" ? "" : j.id), ["q-1"]);
  // still tracked: its buttons keep working
  assertEquals((await full.replies.press("c1", "q-1", "cancel")).settled, true);

  const long = setup({ add: { ok: false, reason: "too-long" } });
  long.queue("q-2");
  assertEquals((await long.replies.press("c1", "q-2", "todo")).text, "내용이 너무 길어 할 일로 옮기지 못했어요. 대기 작업은 그대로예요.");
});

Deno.test("a press for a job that already started or was cancelled does nothing", async () => {
  const t = setup();
  t.queue("q-1");
  await t.replies.press("c1", "q-1", "cancel");
  assertEquals(await t.replies.press("c1", "q-1", "cancel"), { settled: true, late: true, text: "이미 시작했거나 취소된 작업이에요." });
  // a button of an older reply cannot reach the job that waits now
  t.queue("q-2");
  assertEquals((await t.replies.press("c1", "q-1", "todo")).late, true);
  assertEquals(t.waiting()?.channelId, "c1");
});

Deno.test("when the waiting job starts its buttons go and its files stay", async () => {
  const t = setup();
  t.queue("q-1", ["/p/a.png"]);
  await t.replies.left("q-1", "started");
  assertEquals(t.replyLog, ["q-1: (buttons removed)"]);
  assertEquals(t.discarded, []);
  // settled once: a second report changes nothing
  await t.replies.left("q-1", "started");
  assertEquals(t.replyLog.length, 1);
});

Deno.test("when a stop or a restart drops the waiting job its reply says so and its files go", async () => {
  const t = setup();
  t.queue("q-1", ["/p/a.png"]);
  await t.replies.left("q-1", "dropped");
  assertEquals(t.replyLog, ["q-1: 대기 작업이 취소됐어요."]);
  assertEquals(t.discarded, [["/p/a.png"]]);
});

Deno.test("cancelWaiting (the stop option) cancels whatever waits and settles its reply", async () => {
  const t = setup();
  assertEquals(await t.replies.cancelWaiting("c1"), false);
  t.queue("q-1", ["/p/a.png"]);
  assertEquals(await t.replies.cancelWaiting("c1"), true);
  assertEquals(t.replyLog, ["q-1: 대기 작업이 취소됐어요."]);
  assertEquals([t.waiting(), t.discarded.length], [undefined, 1]);
});

Deno.test("a reply that cannot be edited does not fail the cancel", async () => {
  const t = setup();
  t.queue("q-1");
  t.replies.track("q-1", { settle: () => Promise.reject(new Error("Unknown Message")), savedFiles: [] });
  assertEquals(await t.replies.cancelWaiting("c1"), true);
});
