// tests/manager-routing-prompt.test.ts
import { assert, assertEquals } from "jsr:@std/assert@1";
import { MANAGER_ROUTING_PROMPT, withManagerRouting } from "../manager/routing-prompt.ts";

Deno.test("the routing text is added only for a manager channel", () => {
  assertEquals(withManagerRouting("BASE", false), "BASE");
  assertEquals(withManagerRouting("BASE", true), `BASE\n\n${MANAGER_ROUTING_PROMPT}`);
});

Deno.test("the routing text names the tools it relies on and the bot-sender rule", () => {
  for (
    const word of ["list_channels", "dispatch_task", "[sender: agent bot]", "[sender: person]"]
  ) {
    assert(MANAGER_ROUTING_PROMPT.includes(word), word);
  }
});
