// tests/backend-definitions.test.ts
import { assertEquals, assertThrows } from "jsr:@std/assert@1";
import { BACKEND_DEFINITIONS, KNOWN_BACKEND_IDS } from "../backends/catalog.ts";
import { claudeDefinition } from "../backends/claude/definition.ts";
import { codexDefinition } from "../backends/codex/definition.ts";
import { ConfigError } from "../backends/errors.ts";

Deno.test("this version knows the claude and codex backends, claude first", () => {
  assertEquals(BACKEND_DEFINITIONS.map((d) => d.id), ["claude", "codex"]);
  assertEquals([...KNOWN_BACKEND_IDS], ["claude", "codex"]);
});

Deno.test("claude reads CLAUDE_MODEL and CLAUDE_EFFORT", () => {
  assertEquals(claudeDefinition.readSettings({}), {});
  assertEquals(claudeDefinition.readSettings({ CLAUDE_MODEL: " ", CLAUDE_EFFORT: "" }), {});
  assertEquals(claudeDefinition.readSettings({ CLAUDE_MODEL: " opus ", CLAUDE_EFFORT: "high" }), {
    defaultModel: "opus",
    defaultEffort: "high",
  });
});

Deno.test("claude rejects a malformed model or effort with the variable's name", () => {
  assertThrows(() => claudeDefinition.readSettings({ CLAUDE_MODEL: "gpt-5" }), ConfigError, "Invalid CLAUDE_MODEL: gpt-5");
  assertThrows(
    () => claudeDefinition.readSettings({ CLAUDE_EFFORT: "extreme" }),
    ConfigError,
    "Invalid CLAUDE_EFFORT: extreme (use low/medium/high/max)",
  );
});

Deno.test("codex reads CODEX_PATH, CODEX_MODEL and CODEX_EFFORT; the path defaults to codex", () => {
  assertEquals(codexDefinition.readSettings({}), { codexPath: "codex" });
  assertEquals(codexDefinition.readSettings({ CODEX_PATH: "/opt/codex", CODEX_MODEL: "gpt-5.5", CODEX_EFFORT: "high" }), {
    codexPath: "/opt/codex",
    defaultModel: "gpt-5.5",
    defaultEffort: "high",
  });
});

Deno.test("codex rejects a malformed model or effort with the variable's name", () => {
  assertThrows(() => codexDefinition.readSettings({ CODEX_MODEL: "GPT 5" }), ConfigError, "Invalid CODEX_MODEL: GPT 5");
  assertThrows(() => codexDefinition.readSettings({ CODEX_EFFORT: "High" }), ConfigError, "Invalid CODEX_EFFORT: High");
});

Deno.test("only a backend that cannot take in-process tools asks for the manager host", () => {
  assertEquals([claudeDefinition.needsManagerHost, codexDefinition.needsManagerHost], [false, true]);
});

Deno.test("create builds the backend with the settings it read", () => {
  const claude = claudeDefinition.create({ defaultModel: "opus", defaultEffort: "high" }, {});
  assertEquals([claude.id, claude.defaultModel, claude.defaultEffort], ["claude", "opus", "high"]);
  const codex = codexDefinition.create({ codexPath: "codex", defaultModel: "gpt-5.5" }, {});
  assertEquals([codex.id, codex.defaultModel, codex.defaultEffort], ["codex", "gpt-5.5", undefined]);
});
