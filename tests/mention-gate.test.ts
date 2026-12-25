// tests/mention-gate.test.ts
import { assertEquals } from "jsr:@std/assert@1";
import { evaluateMessage, type GateInput } from "../discord/mention-gate.ts";

const input = (overrides: Partial<GateInput>): GateInput => ({
  botUserId: "42",
  authorId: "100",
  content: "",
  allowedUserIds: new Set(["100"]),
  agentBotIds: new Set(["900"]),
  ...overrides,
});

Deno.test("mention from an allowed user becomes a command", () => {
  assertEquals(evaluateMessage(input({ content: "<@42> run the tests" })), {
    kind: "command",
    prompt: "run the tests",
    sender: "user",
  });
});

Deno.test("nickname mention form is accepted and multiline text is kept", () => {
  assertEquals(evaluateMessage(input({ content: "<@!42> line one\nline two" })), {
    kind: "command",
    prompt: "line one\nline two",
    sender: "user",
  });
});

Deno.test("allowed agent bot gets sender=agent", () => {
  const result = evaluateMessage(input({ authorId: "900", content: "do it <@42>" }));
  assertEquals(result, { kind: "command", prompt: "do it", sender: "agent" });
});

Deno.test("messages without this bot's mention are ignored", () => {
  const cases = ["run the tests", "@everyone run", "<@&42> role mention", "<@420> other user", "<@4> prefix"];
  for (const content of cases) {
    assertEquals(evaluateMessage(input({ content })), { kind: "ignore", reason: "no-mention" }, content);
  }
});

Deno.test("own messages and unknown senders are ignored", () => {
  assertEquals(evaluateMessage(input({ authorId: "42", content: "<@42> hi" })), { kind: "ignore", reason: "self" });
  assertEquals(evaluateMessage(input({ authorId: "555", content: "<@42> hi" })), { kind: "ignore", reason: "not-allowed" });
});

Deno.test("bare mention gives an empty prompt", () => {
  assertEquals(evaluateMessage(input({ content: "  <@42>  " })), { kind: "command", prompt: "", sender: "user" });
});
