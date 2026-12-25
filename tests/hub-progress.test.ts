// tests/hub-progress.test.ts
// The final answer must be a new Discord message: an edit does not mark the channel unread.
import { assert, assertEquals } from "jsr:@std/assert@1";
import type { GuildTextBasedChannel } from "discord.js";
import { createProgressTracker, splitMarkdown } from "../hub/progress.ts";

function fakeChannel(opts: { failAnswer?: boolean } = {}) {
  const log: string[] = [];
  let nextId = 1;
  const label = (p: { content?: string; embeds?: { title: string }[] }) => p.embeds?.[0]?.title ?? p.content ?? "";
  const channel = {
    send: (payload: { content?: string; embeds?: { title: string }[] }) => {
      if (opts.failAnswer && payload.embeds) return Promise.reject(new Error("send failed"));
      const id = nextId++;
      log.push(`send ${id} ${label(payload)}`);
      return Promise.resolve({
        edit: (p: { content?: string; embeds?: { title: string }[] }) => {
          log.push(`edit ${id} ${label(p)}`);
          return Promise.resolve();
        },
        delete: () => {
          log.push(`delete ${id}`);
          return Promise.resolve();
        },
      });
    },
  };
  return { channel: channel as unknown as GuildTextBasedChannel, log };
}

Deno.test("finish posts the answer as a new message, then removes the status message", async () => {
  const { channel, log } = fakeChannel();
  await createProgressTracker(channel).finish("done");
  assertEquals(log.slice(1), ["send 2 ✅ Task Complete", "delete 1"]);
});

Deno.test("finish posts every part of a long answer before removing the status message", async () => {
  const { channel, log } = fakeChannel();
  await createProgressTracker(channel).finish("a".repeat(5000));
  assertEquals(log.slice(1), ["send 2 ✅ Task Complete (1/2)", "send 3 ✅ Task Complete (2/2)", "delete 1"]);
});

Deno.test("the status message stays when the answer could not be posted", async () => {
  const { channel, log } = fakeChannel({ failAnswer: true });
  assertEquals(await createProgressTracker(channel).finish("done"), false);
  assert(!log.some((l) => l.startsWith("delete")));
});

Deno.test("status updates do not pile up while Discord is slow", async () => {
  // the first send hangs (a dead connection); meanwhile the activity changes many times
  let release!: () => void;
  const hung = new Promise<void>((r) => (release = r));
  const log: string[] = [];
  const status = {
    edit: (p: { content: string }) => (log.push(`edit ${p.content.split(" (")[0]}`), Promise.resolve()),
    delete: () => (log.push("delete"), Promise.resolve()),
  };
  const channel = {
    send: (p: { content?: string; embeds?: unknown[] }) => {
      if (p.embeds) return (log.push("answer"), Promise.resolve({}));
      return hung.then(() => (log.push("status"), status));
    },
  } as unknown as GuildTextBasedChannel;
  const tracker = createProgressTracker(channel);
  await new Promise((r) => setTimeout(r, 0)); // the first send is now in flight
  for (let i = 0; i < 20; i++) tracker.update(`step ${i}`);
  release();
  assertEquals(await tracker.finish("done"), true);
  assertEquals(log, ["status", "edit ⏳ step 19", "answer", "delete"]);
});

Deno.test("splitMarkdown cuts at line ends and keeps every part within the limit", () => {
  const text = Array.from({ length: 40 }, (_, i) => `line ${i} ${"x".repeat(20)}`).join("\n");
  const parts = splitMarkdown(text, 200);
  assert(parts.length > 1);
  assert(parts.every((part) => part.length <= 200));
  assert(parts.every((part) => /^line \d+ x{20}/.test(part) && part.endsWith("x")));
  assertEquals(parts.join("\n"), text);
});

Deno.test("splitMarkdown closes a code block at a cut and reopens it with its language", () => {
  const code = Array.from({ length: 30 }, (_, i) => `const v${i} = ${i};`).join("\n");
  const parts = splitMarkdown(`intro\n\`\`\`ts\n${code}\n\`\`\`\noutro`, 200);
  assert(parts.length > 2);
  for (const part of parts) {
    assert(part.length <= 200);
    assertEquals((part.match(/^\`\`\`/gm) ?? []).length % 2, 0, `unbalanced fences in: ${part}`);
  }
  assert(parts[1].startsWith("\`\`\`ts\n"));
  assert(parts.at(-1)!.endsWith("outro"));
});

Deno.test("splitMarkdown hard-cuts text without line breaks and never splits a surrogate pair", () => {
  const parts = splitMarkdown("😀".repeat(300), 101);
  assert(parts.every((part) => part.length <= 101 && part.length % 2 === 0));
  assertEquals(parts.join(""), "😀".repeat(300));
  assertEquals(splitMarkdown("short", 100), ["short"]);
});
