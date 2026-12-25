// tests/hub-session-question.test.ts
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import type { InteractiveChannel } from "../hub/interactive.ts";
import {
  askSessionQuestion,
  parseSessionButtonId,
  SESSION_QUESTION_CANCELLED,
  SESSION_QUESTION_EXPIRED,
  SESSION_QUESTION_TITLE,
} from "../hub/session-question.ts";

type Click = {
  customId: string;
  user: { id: string; username: string };
  reply(p: unknown): Promise<void>;
  update(p: unknown): Promise<void>;
};
type Payload = {
  embeds: { data: { title?: string; description?: string; color?: number; footer?: { text: string } } }[];
  components: { components: { data: { custom_id: string; label: string } }[] }[];
};

/** A channel whose question message hands its collector (options and handlers) to the test. */
function questionChannel(sendFails = false, editHook?: (edits: Payload[]) => Promise<void>) {
  const handlers: Record<string, (arg?: Click) => void> = {};
  let options: { filter(i: Click): boolean; max?: number; time?: number } | undefined;
  const sent: Payload[] = [];
  const edits: Payload[] = [];
  const updates: Payload[] = [];
  const collector = {
    on: (event: string, fn: (arg?: Click) => void) => void (handlers[event] = fn),
    stop: (_reason?: string) => handlers.end?.(),
  };
  const channel = {
    id: "c1",
    send: (payload: Payload) => {
      if (sendFails) return Promise.reject(new Error("Missing Permissions"));
      sent.push(payload);
      return Promise.resolve({
        createMessageComponentCollector: (o: typeof options) => {
          options = o;
          return collector;
        },
        edit: (p: Payload) => (edits.push(p), editHook ? editHook(edits) : Promise.resolve()),
      });
    },
  } as unknown as InteractiveChannel;
  const click = (customId: string, userId = "u1"): Click => ({
    customId,
    user: { id: userId, username: `name-${userId}` },
    reply: () => Promise.resolve(),
    update: (p) => (updates.push(p as Payload), Promise.resolve()),
  });
  const buttonIds = () => sent[0].components[0].components.map((b) => b.data.custom_id);
  return {
    channel,
    sent,
    edits,
    updates,
    click,
    buttonIds,
    handlers,
    collector: () => collector,
    options: () => options,
    ready: () => "end" in handlers,
  };
}

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !condition(); i++) await new Promise((r) => setTimeout(r, 1));
  assert(condition(), "condition not reached");
}

const DEPS = { allowedUserIds: new Set(["u1"]) };
const SIZE = { kind: "size", contextTokens: 230_000 } as const;

Deno.test("the size question shows the reason and three buttons, and waits 30 minutes for one click", async () => {
  const q = questionChannel();
  const answer = askSessionQuestion(q.channel, SIZE, DEPS);
  await until(q.ready);
  const embed = q.sent[0].embeds[0].data;
  assertEquals([embed.title, embed.description], [SESSION_QUESTION_TITLE, "대화가 약 23만 토큰 쌓였어요. 메시지를 보낼 때마다 이만큼을 다시 읽습니다."]);
  assertEquals(q.sent[0].components[0].components.map((b) => b.data.label), ["이어서 진행", "요약하고 비우기", "그냥 비우기"]);
  assertEquals([q.options()?.max, q.options()?.time], [1, 1_800_000]);
  q.handlers.collect(q.click(q.buttonIds()[1]));
  assertEquals(await answer, "summarize");
});

Deno.test("the topic question shows the last date and the last prompt", async () => {
  const q = questionChannel();
  const lastJobAt = new Date(2026, 11, 24, 18, 0).toISOString();
  const answer = askSessionQuestion(q.channel, { kind: "topic", lastJobAt, lastPrompt: "fix the login bug" }, DEPS);
  await until(q.ready);
  assertEquals(q.sent[0].embeds[0].data.description, "마지막 대화(12월 24일) 이후 다른 주제로 보여요.\n마지막 요청: fix the login bug");
  q.handlers.collect(q.click(q.buttonIds()[2]));
  assertEquals(await answer, "clear");
});

Deno.test("each button gives its choice; afterwards the embed shows it and the buttons are gone", async () => {
  for (const [index, choice, label] of [[0, "continue", "이어서 진행"], [1, "summarize", "요약하고 비우기"], [2, "clear", "그냥 비우기"]] as const) {
    const q = questionChannel();
    const answer = askSessionQuestion(q.channel, SIZE, DEPS);
    await until(q.ready);
    q.handlers.collect(q.click(q.buttonIds()[index]));
    assertEquals(await answer, choice);
    assertEquals(q.updates[0].components, []);
    assertEquals(q.updates[0].embeds[0].data.footer?.text, `✅ ${label} — name-u1`);
  }
});

Deno.test("only allowed people can press the buttons", async () => {
  const q = questionChannel();
  const answer = askSessionQuestion(q.channel, SIZE, DEPS);
  await until(q.ready);
  assertEquals(q.options()!.filter(q.click(q.buttonIds()[2], "intruder")), false);
  assertEquals(q.options()!.filter(q.click(q.buttonIds()[2], "u1")), true);
  q.handlers.end();
  await answer;
});

Deno.test("no choice in time counts as continue and the embed is marked expired", async () => {
  const q = questionChannel();
  const answer = askSessionQuestion(q.channel, SIZE, { ...DEPS, waitMs: 5 });
  await until(q.ready);
  assertEquals(q.options()?.time, 5);
  q.handlers.end();
  assertEquals(await answer, "continue");
  assertEquals(q.edits[0].embeds[0].data.footer?.text, SESSION_QUESTION_EXPIRED);
  assertEquals(q.edits[0].components, []);
});

Deno.test("a cancel while the question is open closes it as cancelled, without buttons", async () => {
  const q = questionChannel();
  const controller = new AbortController();
  const answer = askSessionQuestion(q.channel, SIZE, DEPS, controller.signal);
  await until(q.ready);
  let stopReason: string | undefined;
  // the real collector ends with the reason it was stopped with
  const collector = q.collector();
  collector.stop = (reason?: string) => {
    stopReason = reason;
    q.handlers.end();
  };
  controller.abort();
  assertEquals(await answer, "cancelled");
  assertEquals(stopReason, "cancelled");
  assertEquals(q.edits[0].embeds[0].data.footer?.text, SESSION_QUESTION_CANCELLED);
  assertEquals(q.edits[0].components, []);
});

Deno.test("a click that arrives after the cancel shows the cancel, not the choice", async () => {
  const q = questionChannel();
  const controller = new AbortController();
  const answer = askSessionQuestion(q.channel, SIZE, DEPS, controller.signal);
  await until(q.ready);
  q.collector().stop = () => {};
  controller.abort();
  q.handlers.collect(q.click(q.buttonIds()[2]));
  assertEquals(await answer, "cancelled");
  assertEquals(q.updates[0].embeds[0].data.footer?.text, SESSION_QUESTION_CANCELLED);
  assertEquals(q.updates[0].components, []);
});

Deno.test("a question cancelled before it is posted is not posted", async () => {
  const q = questionChannel();
  const controller = new AbortController();
  controller.abort();
  assertEquals(await askSessionQuestion(q.channel, SIZE, DEPS, controller.signal), "cancelled");
  assertEquals(q.sent.length, 0);
});

Deno.test("a question cancelled while it is being posted is closed as soon as it is up", async () => {
  const q = questionChannel();
  const controller = new AbortController();
  const answer = askSessionQuestion(q.channel, SIZE, DEPS, controller.signal);
  controller.abort();
  assertEquals(await answer, "cancelled");
  assertEquals([q.sent.length, q.edits[0].embeds[0].data.footer?.text, q.edits[0].components], [1, SESSION_QUESTION_CANCELLED, []]);
});

Deno.test("a question that cannot be posted rejects", async () => {
  const q = questionChannel(true);
  await assertRejects(() => askSessionQuestion(q.channel, SIZE, DEPS), Error, "Missing Permissions");
});

Deno.test("button IDs of another question are not taken for this one", () => {
  assertEquals(parseSessionButtonId("session:abc:clear", "abc"), "clear");
  assertEquals(parseSessionButtonId("session:xyz:clear", "abc"), null);
  assertEquals(parseSessionButtonId("session:abc:delete", "abc"), null);
  assertEquals(parseSessionButtonId("perm-req:abc:allow", "abc"), null);
});

Deno.test("a cancel while the button press is being acknowledged shows the cancel, not the choice", async () => {
  const q = questionChannel();
  const controller = new AbortController();
  const answer = askSessionQuestion(q.channel, SIZE, DEPS, controller.signal);
  await until(q.ready);
  const click = q.click(q.buttonIds()[2]);
  const shown: Payload[] = [];
  let release!: () => void;
  click.update = (p) => {
    shown.push(p as Payload);
    // the first acknowledgement is held; the cancelled state goes out through the same interaction
    return shown.length === 1 ? new Promise<void>((r) => (release = r)) : Promise.resolve();
  };
  q.handlers.collect(click);
  await until(() => shown.length === 1);
  controller.abort();
  release();
  assertEquals(await answer, "cancelled");
  // the press is already acknowledged, so the cancelled state goes out as an edit of the message
  assertEquals(shown.length, 1);
  assertEquals(q.edits.length, 1);
  assertEquals(q.edits[0].embeds[0].data.footer?.text, SESSION_QUESTION_CANCELLED);
  assertEquals(q.edits[0].components, []);
});

Deno.test("a cancel while the expired mark is being posted shows the cancel, not the expiry", async () => {
  let release!: () => void;
  const q = questionChannel(false, (edits) => (edits.length === 1 ? new Promise<void>((r) => (release = r)) : Promise.resolve()));
  const controller = new AbortController();
  const answer = askSessionQuestion(q.channel, SIZE, { ...DEPS, waitMs: 5 }, controller.signal);
  await until(q.ready);
  q.handlers.end();
  await until(() => q.edits.length === 1);
  assertEquals(q.edits[0].embeds[0].data.footer?.text, SESSION_QUESTION_EXPIRED);
  controller.abort();
  release();
  assertEquals(await answer, "cancelled");
  assertEquals(q.edits.at(-1)?.embeds[0].data.footer?.text, SESSION_QUESTION_CANCELLED);
  assertEquals(q.edits.at(-1)?.components, []);
});
