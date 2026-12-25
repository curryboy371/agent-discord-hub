// tests/registry-store.test.ts
import { assertEquals, assertThrows } from "jsr:@std/assert@1";
import { DatabaseSync } from "node:sqlite";
import { ChannelRegistry, isWithin, RegistryError } from "../registry/store.ts";

function fixture() {
  const root = Deno.makeTempDirSync({ prefix: "registry-test-" });
  const base = `${root}/base`;
  const outside = `${root}/outside`;
  for (const dir of [base, `${base}/app-a`, `${base}/app-b`, `${base}/x/app-c`, `${base}/y/app-c`, outside]) {
    Deno.mkdirSync(dir, { recursive: true });
  }
  Deno.symlinkSync(`${base}/app-a`, `${base}/alias-a`);
  Deno.symlinkSync(outside, `${base}/linked-outside`);
  const registry = new ChannelRegistry(`${root}/data/registry.db`, base);
  return { root, base, outside, registry };
}

function errorCode(fn: () => unknown): string {
  const err = assertThrows(fn, RegistryError);
  return err.code;
}

Deno.test("isWithin compares lexical paths", () => {
  assertEquals(isWithin("/srv/p", "/srv/p"), true);
  assertEquals(isWithin("/srv/p/a", "/srv/p"), true);
  assertEquals(isWithin("/srv/pa", "/srv/p"), false);
  assertEquals(isWithin("/srv", "/srv/p"), false);
});

Deno.test("register stores a record with defaults", () => {
  const { base, registry } = fixture();
  const rec = registry.register({ channelId: "c1", guildId: "g", projectPath: `${base}/app-a/`, role: "project" });
  assertEquals(rec.projectPath, `${base}/app-a`);
  assertEquals(rec.role, "project");
  assertEquals(rec.model, null);
  assertEquals(rec.autoApprove, false);
  assertEquals(rec.sessionId, null);
  assertEquals(registry.list().length, 1);
  registry.close();
});

Deno.test("register enforces path rules", () => {
  const { base, outside, registry } = fixture();
  assertEquals(errorCode(() => registry.register({ channelId: "c", guildId: "g", projectPath: "app-a", role: "project" })), "not-absolute");
  assertEquals(errorCode(() => registry.register({ channelId: "c", guildId: "g", projectPath: outside, role: "project" })), "outside-base");
  assertEquals(errorCode(() => registry.register({ channelId: "c", guildId: "g", projectPath: `${base}/nope`, role: "project" })), "path-missing");
  registry.close();
});

Deno.test("register rejects duplicate channel and duplicate folder (also via symlink)", () => {
  const { base, registry } = fixture();
  registry.register({ channelId: "c1", guildId: "g", projectPath: `${base}/app-a`, role: "project" });
  assertEquals(errorCode(() => registry.register({ channelId: "c1", guildId: "g", projectPath: `${base}/app-b`, role: "project" })), "duplicate-channel");
  assertEquals(errorCode(() => registry.register({ channelId: "c2", guildId: "g", projectPath: `${base}/app-a`, role: "project" })), "duplicate-path");
  assertEquals(errorCode(() => registry.register({ channelId: "c3", guildId: "g", projectPath: `${base}/alias-a`, role: "project" })), "duplicate-path");
  registry.close();
});

Deno.test("a symlink inside base may point outside base", () => {
  const { base, outside, registry } = fixture();
  const rec = registry.register({ channelId: "c1", guildId: "g", projectPath: `${base}/linked-outside`, role: "project" });
  assertEquals(rec.realPath, Deno.realPathSync(outside));
  registry.close();
});

Deno.test("base folder itself can be registered as manager", () => {
  const { base, registry } = fixture();
  const rec = registry.register({ channelId: "m", guildId: "g", projectPath: base, role: "manager" });
  assertEquals(rec.role, "manager");
  registry.close();
});

Deno.test("update, setSessionId and unregister", () => {
  const { base, registry } = fixture();
  registry.register({ channelId: "c1", guildId: "g", projectPath: `${base}/app-a`, role: "project" });
  const updated = registry.update("c1", { model: "sonnet", effort: "high", autoApprove: true });
  assertEquals([updated.model, updated.effort, updated.autoApprove], ["sonnet", "high", true]);
  const cleared = registry.update("c1", { model: null });
  assertEquals([cleared.model, cleared.effort], [null, "high"]);
  registry.setSessionId("c1", "s-1", "claude");
  assertEquals([registry.get("c1")?.sessionId, registry.get("c1")?.sessionBackend], ["s-1", "claude"]);
  registry.setSessionId("c1", null);
  assertEquals([registry.get("c1")?.sessionId, registry.get("c1")?.sessionBackend], [null, null]);
  assertEquals(errorCode(() => registry.update("missing", { model: "opus" })), "not-found");
  assertEquals(registry.unregister("c1"), true);
  assertEquals(registry.unregister("c1"), false);
  registry.close();
});

Deno.test("find by id, by folder name (case-insensitive), and ambiguous names", () => {
  const { base, registry } = fixture();
  registry.register({ channelId: "c1", guildId: "g", projectPath: `${base}/app-a`, role: "project" });
  registry.register({ channelId: "c2", guildId: "g", projectPath: `${base}/x/app-c`, role: "project" });
  registry.register({ channelId: "c3", guildId: "g", projectPath: `${base}/y/app-c`, role: "project" });
  const byId = registry.find("c1");
  assertEquals(byId.kind === "found" && byId.record.channelId, "c1");
  const byName = registry.find("APP-A");
  assertEquals(byName.kind === "found" && byName.record.channelId, "c1");
  const ambiguous = registry.find("app-c");
  assertEquals(ambiguous.kind === "ambiguous" && ambiguous.candidates.map((r) => r.channelId), ["c2", "c3"]);
  assertEquals(registry.find("zzz").kind, "none");
  registry.close();
});

Deno.test("records persist across reopen", () => {
  const { root, base, registry } = fixture();
  registry.register({ channelId: "c1", guildId: "g", projectPath: `${base}/app-a`, role: "project" });
  registry.close();
  const reopened = new ChannelRegistry(`${root}/data/registry.db`, base);
  assertEquals(reopened.get("c1")?.projectPath, `${base}/app-a`);
  reopened.close();
});

const OLD_SCHEMA = `
CREATE TABLE channels (
  channel_id   TEXT PRIMARY KEY,
  guild_id     TEXT NOT NULL,
  project_path TEXT NOT NULL,
  real_path    TEXT NOT NULL UNIQUE,
  role         TEXT NOT NULL CHECK (role IN ('project', 'manager')),
  model        TEXT,
  effort       TEXT,
  auto_approve INTEGER NOT NULL DEFAULT 0,
  session_id   TEXT,
  created_at   TEXT NOT NULL
)`;

Deno.test("a database with the old schema gains the backend columns and keeps its sessions as claude", () => {
  const root = Deno.makeTempDirSync({ prefix: "registry-migrate-" });
  const dbPath = `${root}/registry.db`;
  const old = new DatabaseSync(dbPath);
  old.exec(OLD_SCHEMA);
  const insert = old.prepare(
    "INSERT INTO channels VALUES (?, 'g', ?, ?, 'project', 'opus', 'high', 0, ?, '2026-12-01T00:00:00.000Z')",
  );
  insert.run("c1", `${root}/a`, `${root}/a`, "s-old");
  insert.run("c2", `${root}/b`, `${root}/b`, null);
  old.close();

  const registry = new ChannelRegistry(dbPath, root);
  const c1 = registry.get("c1")!;
  assertEquals([c1.backend, c1.sessionId, c1.sessionBackend, c1.model, c1.effort], [null, "s-old", "claude", "opus", "high"]);
  assertEquals(registry.get("c2")!.sessionBackend, null);
  registry.setSessionId("c1", "s-new", "other");
  registry.close();

  // opening again adds nothing and does not re-mark sessions
  const reopened = new ChannelRegistry(dbPath, root);
  assertEquals(reopened.get("c1")!.sessionBackend, "other");
  reopened.close();
});

Deno.test("a new channel has no backend and no session backend", () => {
  const { base, registry } = fixture();
  const rec = registry.register({ channelId: "c1", guildId: "g", projectPath: `${base}/app-a`, role: "project" });
  assertEquals([rec.backend, rec.sessionBackend], [null, null]);
  registry.close();
});

Deno.test("effort is stored as given; the backend decides whether it is valid", () => {
  const { base, registry } = fixture();
  registry.register({ channelId: "c1", guildId: "g", projectPath: `${base}/app-a`, role: "project" });
  assertEquals(registry.update("c1", { effort: "xhigh" }).effort, "xhigh");
  registry.close();
});

Deno.test("setBackend keeps the channel's settings unless reset is asked for", () => {
  const { base, registry } = fixture();
  registry.register({ channelId: "c1", guildId: "g", projectPath: `${base}/app-a`, role: "project" });
  registry.update("c1", { model: "sonnet", effort: "high", autoApprove: true });
  registry.setSessionId("c1", "s-1", "claude");

  const kept = registry.setBackend("c1", "claude", false);
  assertEquals([kept.backend, kept.model, kept.effort, kept.sessionId, kept.sessionBackend], ["claude", "sonnet", "high", "s-1", "claude"]);

  const reset = registry.setBackend("c1", "other", true);
  assertEquals([reset.backend, reset.model, reset.effort, reset.sessionId, reset.sessionBackend], ["other", null, null, null, null]);
  assertEquals(reset.autoApprove, true);

  assertEquals(registry.setBackend("c1", null, false).backend, null);
  assertEquals(errorCode(() => registry.setBackend("missing", null, false)), "not-found");
  registry.close();
});

Deno.test("a session saved without a backend (by older code after a rollback) is marked claude on the next open", () => {
  const { root, base, registry } = fixture();
  registry.register({ channelId: "c1", guildId: "g", projectPath: `${base}/app-a`, role: "project" });
  registry.register({ channelId: "c2", guildId: "g", projectPath: `${base}/app-b`, role: "project" });
  registry.setSessionId("c2", "s-other", "other");
  registry.close();

  // what the previous version of the bot does: it knows session_id only
  const older = new DatabaseSync(`${root}/data/registry.db`);
  older.prepare("UPDATE channels SET session_id = ? WHERE channel_id = ?").run("s-rolled-back", "c1");
  older.close();

  const reopened = new ChannelRegistry(`${root}/data/registry.db`, base);
  assertEquals([reopened.get("c1")!.sessionId, reopened.get("c1")!.sessionBackend], ["s-rolled-back", "claude"]);
  assertEquals(reopened.get("c2")!.sessionBackend, "other");
  reopened.close();
});

/** The channels table as the backend version of the bot created it (before session hygiene). */
const BACKEND_SCHEMA = `
CREATE TABLE channels (
  channel_id   TEXT PRIMARY KEY,
  guild_id     TEXT NOT NULL,
  project_path TEXT NOT NULL,
  real_path    TEXT NOT NULL UNIQUE,
  role         TEXT NOT NULL CHECK (role IN ('project', 'manager')),
  model        TEXT,
  effort       TEXT,
  auto_approve INTEGER NOT NULL DEFAULT 0,
  session_id   TEXT,
  created_at   TEXT NOT NULL,
  backend      TEXT,
  session_backend TEXT
)`;

Deno.test("an older database gains the session-hygiene columns, empty, and keeps its data", () => {
  for (const schema of [OLD_SCHEMA, BACKEND_SCHEMA]) {
    const root = Deno.makeTempDirSync({ prefix: "registry-hygiene-" });
    const dbPath = `${root}/registry.db`;
    const old = new DatabaseSync(dbPath);
    old.exec(schema);
    old.prepare("INSERT INTO channels (channel_id, guild_id, project_path, real_path, role, session_id, created_at) VALUES ('c1', 'g', ?, ?, 'project', 's-old', '2026-12-01T00:00:00.000Z')")
      .run(`${root}/a`, `${root}/a`);
    old.close();

    const registry = new ChannelRegistry(dbPath, root);
    const c1 = registry.get("c1")!;
    assertEquals(
      [c1.sessionId, c1.lastJobAt, c1.contextTokens, c1.recentPrompts, c1.sizeSnoozeUntil, c1.carrySummary],
      ["s-old", null, null, [], null, null],
    );
    registry.setContextTokens("c1", 1234);
    registry.close();
    // opening again adds nothing and keeps the values
    const reopened = new ChannelRegistry(dbPath, root);
    assertEquals(reopened.get("c1")!.contextTokens, 1234);
    reopened.close();
  }
});

Deno.test("recordJobStart stores the start time and keeps the last 3 prompts of people, cut to 300", () => {
  const { base, registry } = fixture();
  registry.register({ channelId: "c1", guildId: "g", projectPath: `${base}/app-a`, role: "project" });
  const at = new Date("2026-12-25T01:02:03.000Z");
  registry.recordJobStart("c1", at, "one");
  registry.recordJobStart("c1", at, null);
  assertEquals([registry.get("c1")!.lastJobAt, registry.get("c1")!.recentPrompts], ["2026-12-25T01:02:03.000Z", ["one"]]);
  for (const p of ["two", "three", "x".repeat(400)]) registry.recordJobStart("c1", at, p);
  assertEquals(registry.get("c1")!.recentPrompts, ["two", "three", "x".repeat(300)]);
  registry.recordJobStart("missing", at, "ignored");
  registry.close();
});

Deno.test("size, snooze and carried summary are stored and read back", () => {
  const { base, registry } = fixture();
  registry.register({ channelId: "c1", guildId: "g", projectPath: `${base}/app-a`, role: "project" });
  registry.setContextTokens("c1", 230_000.4);
  registry.setSizeSnooze("c1", new Date("2026-12-25T07:00:00.000Z"));
  registry.setCarrySummary("c1", "did X");
  const r = registry.get("c1")!;
  assertEquals([r.contextTokens, r.sizeSnoozeUntil, r.carrySummary], [230_000, "2026-12-25T07:00:00.000Z", "did X"]);
  registry.setSizeSnooze("c1", null);
  registry.setCarrySummary("c1", null);
  assertEquals([registry.get("c1")!.sizeSnoozeUntil, registry.get("c1")!.carrySummary], [null, null]);
  registry.close();
});

/** A channel with a session and every recorded value set. */
function filledChannel() {
  const f = fixture();
  f.registry.register({ channelId: "c1", guildId: "g", projectPath: `${f.base}/app-a`, role: "project" });
  f.registry.update("c1", { model: "sonnet", effort: "high" });
  f.registry.setSessionId("c1", "s-1", "claude");
  f.registry.recordJobStart("c1", new Date("2026-12-24T13:00:00.000Z"), "fix the bug");
  f.registry.setContextTokens("c1", 200_000);
  f.registry.setSizeSnooze("c1", new Date("2026-12-25T07:00:00.000Z"));
  f.registry.setCarrySummary("c1", "old summary");
  return f;
}

Deno.test("clearing rules: a plain clear also drops the carried summary, a summarizing clear stores its own", () => {
  const plain = filledChannel();
  plain.registry.clearSession("c1", null);
  let r = plain.registry.get("c1")!;
  assertEquals(
    [r.sessionId, r.sessionBackend, r.contextTokens, r.recentPrompts, r.sizeSnoozeUntil, r.carrySummary],
    [null, null, null, [], null, null],
  );
  // the last job's time and the channel's settings stay
  assertEquals([r.lastJobAt, r.model, r.effort], ["2026-12-24T13:00:00.000Z", "sonnet", "high"]);
  plain.registry.close();

  const summarizing = filledChannel();
  summarizing.registry.clearSession("c1", "new summary");
  r = summarizing.registry.get("c1")!;
  assertEquals([r.sessionId, r.contextTokens, r.recentPrompts, r.sizeSnoozeUntil, r.carrySummary], [null, null, [], null, "new summary"]);
  summarizing.registry.close();
});

Deno.test("setSessionId(null) clears like a plain clear: no stale size, prompts, snooze or carried summary", () => {
  const f = filledChannel();
  f.registry.setSessionId("c1", null);
  const r = f.registry.get("c1")!;
  assertEquals(
    [r.sessionId, r.sessionBackend, r.contextTokens, r.recentPrompts, r.sizeSnoozeUntil, r.carrySummary, r.lastJobAt],
    [null, null, null, [], null, null, "2026-12-24T13:00:00.000Z"],
  );
  f.registry.close();
});

Deno.test("a backend change with reset clears the recorded values and the carried summary; without reset it keeps them", () => {
  const kept = filledChannel();
  let r = kept.registry.setBackend("c1", "claude", false);
  assertEquals([r.sessionId, r.contextTokens, r.recentPrompts, r.carrySummary], ["s-1", 200_000, ["fix the bug"], "old summary"]);
  kept.registry.close();

  const reset = filledChannel();
  r = reset.registry.setBackend("c1", "other", true);
  assertEquals(
    [r.backend, r.sessionId, r.contextTokens, r.recentPrompts, r.sizeSnoozeUntil, r.carrySummary, r.lastJobAt],
    ["other", null, null, [], null, null, "2026-12-24T13:00:00.000Z"],
  );
  reset.registry.close();
});
