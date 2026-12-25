// tests/discord-agent-posts.test.ts
import { assert, assertEquals } from "jsr:@std/assert@1";
import { chunkText, fullTexts, postsFor, preview } from "../discord/agent-posts.ts";
import { createAgentPoster, payloadOf } from "../discord/channel-post.ts";

Deno.test("chunkText never splits a surrogate pair and keeps every character", () => {
  const text = "a😀".repeat(5);
  const pieces = chunkText(text, 4);
  assertEquals(pieces.join(""), text);
  assert(pieces.every((p) => p.length <= 4 && !/[\uD800-\uDBFF]$/.test(p)));
  assertEquals(chunkText("", 10), []);
});

Deno.test("preview cuts by lines and by characters", () => {
  assertEquals(preview("1\n2\n3", 2), { shown: "1\n2", cut: true });
  assertEquals(preview("short"), { shown: "short", cut: false });
  assertEquals(preview("x".repeat(20), 5, 10), { shown: "x".repeat(10) + "…", cut: true });
});

Deno.test("long text becomes numbered posts", () => {
  const posts = postsFor({ type: "text", content: "y".repeat(9000) });
  assertEquals(posts.map((p) => p.embed.title), ["💬 답변 1/3", "💬 답변 2/3", "💬 답변 3/3"]);
  assertEquals(posts.map((p) => p.embed.description).join(""), "y".repeat(9000));
});

Deno.test("a cut tool result keeps its full text for the expand button; reminders are hidden", () => {
  const body = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n");
  const [post] = postsFor({ type: "tool_result", content: `<system-reminder>model only</system-reminder>${body}` });
  assert(post.expandId?.startsWith("result-"));
  assertEquals(fullTexts.get(post.expandId!), body);
  assert(!post.embed.description!.includes("model only"));
  assertEquals(postsFor({ type: "tool_result", content: "<system-reminder>x</system-reminder>\n" }), []);
});

Deno.test("only the end of a run is posted among system messages; short tool progress is not", () => {
  assertEquals(postsFor({ type: "system", content: "", metadata: { subtype: "init" } }), []);
  assertEquals(postsFor({ type: "system", content: "", metadata: { subtype: "completion", duration_ms: 2500 } })[0].embed.fields, [
    { name: "걸린 시간", value: "2.5초", inline: true },
  ]);
  assertEquals(postsFor({ type: "tool_progress", content: "", metadata: { toolName: "Bash", elapsedSeconds: 2 } }), []);
  assertEquals(postsFor({ type: "tool_progress", content: "", metadata: { toolName: "Bash", elapsedSeconds: 9 } }).length, 1);
});

Deno.test("a denied tool names the tool and previews its input", () => {
  const [post] = postsFor({ type: "permission_denied", content: "", metadata: { toolName: "Bash", toolInput: { command: "ls" } } });
  assertEquals(post.embed.title, "⛔ 거부됨 · Bash");
  assert(post.embed.fields![0].value.includes('"command": "ls"'));
});

Deno.test("the poster sends one message per post, with an expand button when the post was cut", async () => {
  const sent: unknown[] = [];
  const poster = createAgentPoster({ send: (p) => (sent.push(p), Promise.resolve()) });
  await poster([
    { type: "text", content: "hi" },
    { type: "tool_use", content: "", metadata: { name: "Read", input: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, i])) } },
  ]);
  assertEquals(sent.length, 2);
  const [first, second] = sent as Array<ReturnType<typeof payloadOf>>;
  assertEquals([first.components, first.allowedMentions], [undefined, { parse: [] }]);
  const button = second.components![0].components[0] as { custom_id: string; label: string };
  assert(button.custom_id.startsWith("expand:tool-"));
  assertEquals(button.label, "전체 보기");
});
