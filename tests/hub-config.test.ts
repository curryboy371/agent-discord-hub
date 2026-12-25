// tests/hub-config.test.ts
import { assert, assertEquals, assertThrows } from "jsr:@std/assert@1";
import { BACKEND_DEFINITIONS } from "../backends/catalog.ts";
import { claudeDefinition } from "../backends/claude/definition.ts";
import type { BackendDefinition } from "../backends/types.ts";
import { ConfigError, loadHubConfig } from "../hub/config.ts";

type Env = Record<string, string | undefined>;

/** The loader with this version's backends unless a test gives its own. */
function load(env: Env, definitions: readonly BackendDefinition[] = BACKEND_DEFINITIONS, log?: Pick<Console, "warn">) {
  return loadHubConfig(env, definitions, log);
}

/** A backend that records when its settings are read. */
function fake(id: string, read: string[] = []): BackendDefinition {
  return {
    id,
    needsManagerHost: false,
    readSettings: () => {
      read.push(id);
      return { from: id };
    },
    create: () => {
      throw new Error("not built in these tests");
    },
  };
}

const BASE_ENV = {
  DISCORD_TOKEN: "token",
  APPLICATION_ID: "app",
  DISCORD_GUILD_ID: "guild",
  ALLOWED_USER_IDS: "111, 222",
  BASE_PROJECT_DIR: "/srv/projects/",
};

Deno.test("loadHubConfig parses required values and defaults", () => {
  const cfg = load(BASE_ENV);
  assertEquals([...cfg.allowedUserIds], ["111", "222"]);
  assertEquals(cfg.agentBotIds.size, 0);
  assertEquals(cfg.baseProjectDir, "/srv/projects");
  assertEquals(cfg.queryTimeoutMs, 10 * 60_000);
  assertEquals(cfg.registryDbPath, ".bot-data/registry.db");
  assertEquals(cfg.backendSettings, { claude: {} });
  assertEquals([...cfg.backends], ["claude"]);
  assertEquals(cfg.defaultBackend, "claude");
  assertEquals(cfg.sessionHygiene, { askTokens: 100_000, snoozeHours: 2, topicCheck: true });
});

Deno.test("loadHubConfig reports every missing required key", () => {
  const err = assertThrows(() => load({ DISCORD_TOKEN: "t" }), ConfigError);
  assertEquals(
    err.message,
    "Missing required env: APPLICATION_ID, DISCORD_GUILD_ID, ALLOWED_USER_IDS, BASE_PROJECT_DIR",
  );
});

Deno.test("loadHubConfig reads optional values", () => {
  const cfg = load({
    ...BASE_ENV,
    AGENT_BOT_IDS: "999",
    CLAUDE_MODEL: "opus",
    CLAUDE_EFFORT: "high",
    QUERY_TIMEOUT_MINUTES: "0",
    REGISTRY_DB_PATH: "/tmp/r.db",
  });
  assertEquals([...cfg.agentBotIds], ["999"]);
  assertEquals(cfg.backendSettings, { claude: { defaultModel: "opus", defaultEffort: "high" } });
  assertEquals(cfg.queryTimeoutMs, null);
  assertEquals(cfg.registryDbPath, "/tmp/r.db");
});

Deno.test("loadHubConfig rejects bad values", () => {
  assertThrows(() => load({ ...BASE_ENV, BASE_PROJECT_DIR: "relative" }), ConfigError);
  assertThrows(() => load({ ...BASE_ENV, CLAUDE_EFFORT: "extreme" }), ConfigError);
  assertThrows(() => load({ ...BASE_ENV, CLAUDE_MODEL: "gpt-4" }), ConfigError);
  assertThrows(() => load({ ...BASE_ENV, QUERY_TIMEOUT_MINUTES: "-1" }), ConfigError);
  assertThrows(() => load({ ...BASE_ENV, ALLOWED_USER_IDS: " , " }), ConfigError);
});

Deno.test("BACKENDS lists the enabled backends and the first one is the default", () => {
  const known = [claudeDefinition, fake("other")];
  const cfg = load({ ...BASE_ENV, BACKENDS: " other , claude " }, known);
  assertEquals([[...cfg.backends], cfg.defaultBackend], [["other", "claude"], "other"]);
  assertEquals(load({ ...BASE_ENV, BACKENDS: "other,claude", DEFAULT_BACKEND: "claude" }, known).defaultBackend, "claude");
});

Deno.test("BACKENDS and DEFAULT_BACKEND reject unknown, empty and unlisted values", () => {
  const unknown = assertThrows(() => load({ ...BASE_ENV, BACKENDS: "claude,gpt" }), ConfigError);
  assertEquals(unknown.message, "Unknown backend in BACKENDS: gpt (known: claude, codex)");
  assertThrows(() => load({ ...BASE_ENV, BACKENDS: " , " }), ConfigError, "BACKENDS must list at least one backend");
  assertThrows(
    () => load({ ...BASE_ENV, DEFAULT_BACKEND: "other" }, [claudeDefinition, fake("other")]),
    ConfigError,
    "DEFAULT_BACKEND must be one of BACKENDS: other",
  );
});

Deno.test("CLAUDE_MODEL and CLAUDE_EFFORT are checked only when claude is enabled", () => {
  const cfg = load({ ...BASE_ENV, BACKENDS: "other", CLAUDE_MODEL: "gpt-4", CLAUDE_EFFORT: "extreme" }, [claudeDefinition, fake("other")]);
  assertEquals(cfg.backendSettings, { other: { from: "other" } });
});

Deno.test("BACKENDS=codex alone needs no Claude setting and reads the Codex values", () => {
  const cfg = load({
    ...BASE_ENV,
    BACKENDS: "codex",
    CODEX_PATH: "/opt/codex/bin/codex",
    CODEX_MODEL: "gpt-6.2-sol",
    CODEX_EFFORT: "xhigh",
    CLAUDE_MODEL: "not-checked",
  });
  assertEquals([[...cfg.backends], cfg.defaultBackend], [["codex"], "codex"]);
  assertEquals(cfg.backendSettings, {
    codex: { codexPath: "/opt/codex/bin/codex", defaultModel: "gpt-6.2-sol", defaultEffort: "xhigh" },
  });
});

Deno.test("the Codex values are read only when codex is enabled", () => {
  const cfg = load({ ...BASE_ENV, CODEX_MODEL: "Bad Model", CODEX_EFFORT: "x y" });
  assertEquals(cfg.backendSettings, { claude: {} });
});

Deno.test("a backend's settings are read only when it is enabled, in the catalog's order", () => {
  const read: string[] = [];
  const definitions = [fake("a", read), fake("b", read), fake("c", read)];
  const cfg = load({ ...BASE_ENV, BACKENDS: "c,a" }, definitions);
  assertEquals(read, ["a", "c"]);
  assertEquals(cfg.backendSettings, { a: { from: "a" }, c: { from: "c" } });
  assertEquals([[...cfg.backends], cfg.defaultBackend], [["c", "a"], "c"]);
});

Deno.test("without BACKENDS the first backend of the catalog is the one enabled", () => {
  const cfg = load(BASE_ENV, [fake("first"), fake("second")]);
  assertEquals([[...cfg.backends], cfg.defaultBackend], [["first"], "first"]);
});

Deno.test("a backend's setting error stops the load, after BACKENDS and before the timeout", () => {
  const broken: BackendDefinition = {
    ...fake("broken"),
    readSettings: () => {
      throw new ConfigError("Invalid BROKEN_MODEL: x");
    },
  };
  const env = { ...BASE_ENV, QUERY_TIMEOUT_MINUTES: "-1" };
  assertThrows(() => load(env, [broken]), ConfigError, "Invalid BROKEN_MODEL: x");
  assertThrows(() => load({ ...env, BACKENDS: "nope" }, [broken]), ConfigError, "Unknown backend in BACKENDS: nope (known: broken)");
});

Deno.test("CODEX_MODEL and CODEX_EFFORT reject malformed values", () => {
  assertThrows(() => load({ ...BASE_ENV, BACKENDS: "claude,codex", CODEX_MODEL: "GPT 5" }), ConfigError, "Invalid CODEX_MODEL: GPT 5");
  assertThrows(() => load({ ...BASE_ENV, BACKENDS: "claude,codex", CODEX_EFFORT: "very-high" }), ConfigError, "Invalid CODEX_EFFORT: very-high");
});

Deno.test("the session settings are read and SESSION_ASK_TOKENS=0 with SESSION_TOPIC_CHECK=off turns both questions off", () => {
  const cfg = load({ ...BASE_ENV, SESSION_ASK_TOKENS: "80000", SESSION_ASK_SNOOZE_HOURS: "1.5", SESSION_TOPIC_CHECK: "OFF" });
  assertEquals(cfg.sessionHygiene, { askTokens: 80_000, snoozeHours: 1.5, topicCheck: false });
  const off = load({ ...BASE_ENV, SESSION_ASK_TOKENS: "0", SESSION_TOPIC_CHECK: "off" });
  assertEquals(off.sessionHygiene, { askTokens: 0, snoozeHours: 2, topicCheck: false });
  // empty values mean the defaults
  const empty = load({ ...BASE_ENV, SESSION_ASK_TOKENS: "", SESSION_ASK_SNOOZE_HOURS: " ", SESSION_TOPIC_CHECK: "" });
  assertEquals(empty.sessionHygiene, { askTokens: 100_000, snoozeHours: 2, topicCheck: true });
});

Deno.test("the session settings reject malformed values", () => {
  assertThrows(() => load({ ...BASE_ENV, SESSION_ASK_TOKENS: "-1" }), ConfigError, "Invalid SESSION_ASK_TOKENS: -1");
  assertThrows(() => load({ ...BASE_ENV, SESSION_ASK_TOKENS: "15만" }), ConfigError, "Invalid SESSION_ASK_TOKENS: 15만");
  assertThrows(() => load({ ...BASE_ENV, SESSION_ASK_TOKENS: "1e5" }), ConfigError, "Invalid SESSION_ASK_TOKENS: 1e5");
  assertThrows(() => load({ ...BASE_ENV, SESSION_ASK_SNOOZE_HOURS: "-2" }), ConfigError, "Invalid SESSION_ASK_SNOOZE_HOURS: -2");
  assertThrows(() => load({ ...BASE_ENV, SESSION_ASK_SNOOZE_HOURS: "soon" }), ConfigError, "Invalid SESSION_ASK_SNOOZE_HOURS: soon");
  assertThrows(() => load({ ...BASE_ENV, SESSION_TOPIC_CHECK: "yes" }), ConfigError, "Invalid SESSION_TOPIC_CHECK: yes (use on or off)");
});

Deno.test("SESSION_ASK_SNOOZE_HOURS accepts at most one year (8760 hours)", () => {
  assertEquals(load({ ...BASE_ENV, SESSION_ASK_SNOOZE_HOURS: "8760" }).sessionHygiene.snoozeHours, 8760);
  assertThrows(() => load({ ...BASE_ENV, SESSION_ASK_SNOOZE_HOURS: "8761" }), ConfigError, "Invalid SESSION_ASK_SNOOZE_HOURS: 8761");
  assertThrows(() => load({ ...BASE_ENV, SESSION_ASK_SNOOZE_HOURS: "1e300" }), ConfigError, "Invalid SESSION_ASK_SNOOZE_HOURS: 1e300");
});

Deno.test("a SESSION_ASK_TOKENS from 1 to 9999 is accepted with one startup warning that it asks on every message", () => {
  for (const [raw, warned] of [["1", 1], ["9999", 1], ["10000", 0], ["0", 0], ["150000", 0]] as const) {
    const warnings: string[] = [];
    const cfg = load({ ...BASE_ENV, SESSION_ASK_TOKENS: raw }, BACKEND_DEFINITIONS, { warn: (...a: unknown[]) => void warnings.push(a.join(" ")) });
    assertEquals([cfg.sessionHygiene.askTokens, warnings.length], [Number(raw), warned], raw);
    if (warned) assert(warnings[0].includes("SESSION_ASK_TOKENS") && warnings[0].includes("every message"), warnings[0]);
  }
});
