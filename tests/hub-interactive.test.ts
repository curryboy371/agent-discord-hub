import { assert, assertEquals } from "jsr:@std/assert@1";
import { PendingAnswers } from "../hub/pending-answers.ts";
import { createQuestionPrompter, type InteractiveChannel, mentionPrefix } from "../hub/interactive.ts";

Deno.test("offer without a waiter returns false", () => {
  const pending = new PendingAnswers();
  assertEquals(pending.offer("c1", "yes"), false);
  assertEquals(pending.has("c1"), false);
});

Deno.test("offer resolves the waiter once and clears it", async () => {
  const pending = new PendingAnswers();
  const { promise } = pending.wait("c1");
  assertEquals(pending.has("c1"), true);
  assertEquals(pending.offer("c1", "option A"), true);
  assertEquals(await promise, "option A");
  assertEquals(pending.has("c1"), false);
  assertEquals(pending.offer("c1", "again"), false);
});

Deno.test("cancel of an older waiter does not remove a newer one", () => {
  const pending = new PendingAnswers();
  const first = pending.wait("c1");
  pending.wait("c1");
  first.cancel();
  assertEquals(pending.has("c1"), true);
});

Deno.test("mentionPrefix pings allowed users only for non-user origins", () => {
  const users = new Set(["1", "2"]);
  assertEquals(mentionPrefix("user", users), "");
  assertEquals(mentionPrefix("agent", users), "<@1> <@2>");
  assertEquals(mentionPrefix("manager", users), "<@1> <@2>");
});

/** A channel whose question message hands its button collector to the test. */
function questionChannel() {
  type Click = { customId: string; user: { id: string }; deferUpdate(): Promise<void>; update(p: unknown): Promise<void> };
  let collect: ((i: Click) => void) | undefined;
  const sent: { embeds: { data: { footer?: { text: string }; fields?: { name: string; value: string }[] } }[] }[] = [];
  const channel = {
    id: "c1",
    send: (payload: typeof sent[number]) => {
      sent.push(payload);
      return Promise.resolve({
        createMessageComponentCollector: () => ({
          on: (event: string, fn: (i: Click) => void) => {
            if (event === "collect") collect = fn;
          },
          stop: () => {},
        }),
        edit: () => Promise.resolve(),
      });
    },
  } as unknown as InteractiveChannel;
  const click = (customId: string, ack: () => Promise<void>) =>
    collect!({ customId, user: { id: "u1" }, deferUpdate: ack, update: ack });
  return { channel, sent, click, ready: () => collect !== undefined };
}

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !condition(); i++) await new Promise((r) => setTimeout(r, 1));
}

Deno.test("a button click answers the question even when Discord rejects the acknowledgement", async () => {
  const q = questionChannel();
  const deps = { allowedUserIds: new Set(["u1"]), pendingAnswers: new PendingAnswers() };
  const ask = createQuestionPrompter(q.channel, "user", deps, new AbortController().signal);
  const answers = ask({
    questions: [{ question: "Which one?", header: "Pick", options: [{ label: "A", description: "first" }, { label: "B", description: "second" }] }],
  });
  await until(q.ready);
  q.click("pick:0:1", () => Promise.reject(new Error("Unknown interaction")));
  assertEquals(await answers, { "Which one?": "B" });
});

Deno.test("multi-select toggles options and answers on confirm", async () => {
  const q = questionChannel();
  const deps = { allowedUserIds: new Set(["u1"]), pendingAnswers: new PendingAnswers() };
  const ask = createQuestionPrompter(q.channel, "user", deps, new AbortController().signal);
  const answers = ask({
    questions: [{
      question: "Which ones?",
      header: "Pick",
      multiSelect: true,
      options: [{ label: "A", description: "" }, { label: "B", description: "second" }, { label: "C", description: "third" }],
    }],
  });
  await until(q.ready);
  const ok = () => Promise.resolve();
  for (const id of ["pick:0:0", "pick:0:1", "pick:0:0", "pick:0:2", "pick-done:0"]) q.click(id, ok);
  assertEquals(await answers, { "Which ones?": "B, C" });
  // an empty option description must not make Discord reject the whole question
  assert(q.sent[0].embeds[0].data.fields!.every((f) => f.value.length > 0));
});

Deno.test("a question without options sends no button row and is answered by an @mention message", async () => {
  const sent: { components: unknown[]; embeds: { data: { footer?: { text: string } } }[] }[] = [];
  let collectors = 0;
  const channel = {
    id: "c1",
    send: (payload: typeof sent[number]) => {
      sent.push(payload);
      return Promise.resolve({
        createMessageComponentCollector: () => {
          collectors++;
          return { on: () => {}, stop: () => {} };
        },
        edit: () => Promise.resolve(),
      });
    },
  } as unknown as InteractiveChannel;
  const pendingAnswers = new PendingAnswers();
  const ask = createQuestionPrompter(channel, "user", { allowedUserIds: new Set(["u1"]), pendingAnswers }, new AbortController().signal);
  const answers = ask({ questions: [{ question: "Which folder?", header: "Folder", options: [] }] });
  await until(() => pendingAnswers.has("c1"));
  assertEquals(sent[0].components, []);
  assertEquals(collectors, 0);
  assertEquals(sent[0].embeds[0].data.footer?.text, "봇을 @태그해 답을 글로 보내 주세요.");
  assertEquals(pendingAnswers.offer("c1", "app-b"), true);
  assertEquals(await answers, { "Which folder?": "app-b" });
});
