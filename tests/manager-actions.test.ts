import { assert, assertEquals } from "jsr:@std/assert@1";
import { createClaudeBackend } from "../backends/claude/backend.ts";
import { BackendRegistry } from "../backends/registry.ts";
import type { AgentBackend } from "../backends/types.ts";
import { ChannelRegistry } from "../registry/store.ts";
import type { RunJob, SubmitResult } from "../hub/runner.ts";
import {
  dispatchTask,
  listChannels,
  type ManagerContext,
  registerChannel,
  setChannelConfig,
  stopChannel,
  unregisterChannel,
} from "../manager/actions.ts";

/** A second backend whose models start with "x-". */
const other: AgentBackend = {
  id: "other",
  label: "Other",
  effortLevels: ["low", "xhigh"],
  modelHint: "x-*",
  isValidModel: (value) => value.startsWith("x-"),
  preflight: () => Promise.resolve([]),
  isResumeFailure: () => false,
  run: () => Promise.resolve({}),
};

function fixture(opts: { queuedFull?: boolean; running?: boolean } = {}) {
  const root = Deno.makeTempDirSync({ prefix: "manager-test-" });
  for (const d of ["app-a", "x/app-c", "y/app-c"]) Deno.mkdirSync(`${root}/${d}`, { recursive: true });
  const registry = new ChannelRegistry(":memory:", root);
  registry.register({ channelId: "m", guildId: "g", projectPath: root, role: "manager" });
  registry.register({ channelId: "c1", guildId: "g", projectPath: `${root}/app-a`, role: "project" });
  registry.register({ channelId: "c2", guildId: "g", projectPath: `${root}/x/app-c`, role: "project" });
  registry.register({ channelId: "c3", guildId: "g", projectPath: `${root}/y/app-c`, role: "project" });
  const submitted: RunJob[] = [];
  const announced: Array<[string, string]> = [];
  const ctx: ManagerContext = {
    registry,
    backends: new BackendRegistry([createClaudeBackend(), other], "claude"),
    runner: {
      submit: (job): SubmitResult => {
        submitted.push(job);
        return "started";
      },
      stop: () => false,
      status: () =>
        opts.queuedFull
          ? { state: "running", queued: true }
          : opts.running
          ? { state: "running", queued: false }
          : { state: "idle", queued: false },
    },
    announce: (channelId, text) => {
      announced.push([channelId, text]);
      return Promise.resolve();
    },
    managerChannelId: "m",
    guildId: "g",
  };
  return { root, registry, ctx, submitted, announced };
}

Deno.test("listChannels shows every channel with role and state", () => {
  const { ctx } = fixture();
  const result = listChannels(ctx);
  assertEquals(result.ok, true);
  assert(result.text.includes("c1 | project"));
  assert(result.text.includes("m | manager"));
  assert(result.text.includes("idle"));
});

Deno.test("ambiguous folder names ask for a channel ID", () => {
  const { ctx } = fixture();
  const result = setChannelConfig(ctx, { channel: "app-c", model: "opus" });
  assertEquals(result.ok, false);
  assert(result.text.includes("c2") && result.text.includes("c3"));
});

Deno.test("setChannelConfig validates and updates", () => {
  const { ctx, registry } = fixture();
  assertEquals(setChannelConfig(ctx, { channel: "app-a", model: "gpt-4" }).ok, false);
  assertEquals(setChannelConfig(ctx, { channel: "app-a", effort: "xhigh" }).ok, false);
  assertEquals(setChannelConfig(ctx, { channel: "app-a" }).ok, false);
  assertEquals(setChannelConfig(ctx, { channel: "app-a", model: "sonnet", effort: "high" }).ok, true);
  const rec = registry.get("c1")!;
  assertEquals([rec.model, rec.effort, rec.autoApprove], ["sonnet", "high", false]);
  assertEquals(setChannelConfig(ctx, { channel: "c1", model: "default" }).ok, true);
  assertEquals(registry.get("c1")!.model, null);
});

Deno.test("dispatchTask announces then submits with origin=manager", async () => {
  const { ctx, submitted, announced } = fixture();
  const result = await dispatchTask(ctx, { channel: "app-a", prompt: "run tests" });
  assertEquals(result.ok, true);
  assertEquals(announced[0][0], "c1");
  assert(announced[0][1].includes("run tests"));
  assertEquals(submitted, [{ channelId: "c1", prompt: "run tests", origin: "manager" }]);
});

Deno.test("dispatchTask lets the session gate decide for an idle channel, after the announcement", async () => {
  const { ctx, submitted, announced } = fixture();
  const checks: string[] = [];
  const gate = {
    cancel: () => false,
    check: (id: string, prompt: string, origin: string) => {
      checks.push(`${id} ${prompt} ${origin} after ${announced.length} announcement(s)`);
      return Promise.resolve({ fresh: "clear" as const });
    },
  };
  assertEquals((await dispatchTask({ ...ctx, sessionGate: gate }, { channel: "app-a", prompt: "new work" })).ok, true);
  assertEquals(checks, ["c1 new work manager after 1 announcement(s)"]);
  assertEquals(submitted, [{ channelId: "c1", prompt: "new work", origin: "manager", fresh: "clear" }]);
});

Deno.test("dispatchTask to a busy channel queues without a session check", async () => {
  const { ctx, submitted } = fixture({ running: true });
  let checked = false;
  const gate = { cancel: () => false, check: () => ((checked = true), Promise.resolve({ fresh: "clear" as const })) };
  assertEquals((await dispatchTask({ ...ctx, sessionGate: gate }, { channel: "app-a", prompt: "more" })).ok, true);
  assertEquals(checked, false);
  assertEquals(submitted, [{ channelId: "c1", prompt: "more", origin: "manager" }]);
});

Deno.test("dispatchTask refuses self, empty prompt and full queues", async () => {
  const { ctx, submitted } = fixture();
  assertEquals((await dispatchTask(ctx, { channel: "m", prompt: "x" })).ok, false);
  assertEquals((await dispatchTask(ctx, { channel: "c1", prompt: "  " })).ok, false);
  const busy = fixture({ queuedFull: true });
  assertEquals((await dispatchTask(busy.ctx, { channel: "c1", prompt: "x" })).ok, false);
  assertEquals(busy.announced.length, 0);
  assertEquals(submitted.length, 0);
});

Deno.test("register reports registry errors; unregister refuses the manager itself", () => {
  const { ctx, root } = fixture();
  const dup = registerChannel(ctx, { channel_id: "c9", project_path: `${root}/app-a` });
  assertEquals(dup.ok, false);
  assert(dup.text.startsWith("duplicate-path"));
  assertEquals(unregisterChannel(ctx, { channel: "m" }).ok, false);
  assertEquals(unregisterChannel(ctx, { channel: "c1" }).ok, true);
});

Deno.test("dispatchTask returns an error when the announcement fails", async () => {
  const { ctx, submitted } = fixture();
  ctx.announce = () => Promise.reject(new Error("Missing Permissions"));
  const warn = console.warn;
  console.warn = () => {};
  try {
    const result = await dispatchTask(ctx, { channel: "c1", prompt: "x" });
    assertEquals(result.ok, false);
    assert(result.text.includes("Missing Permissions"));
  } finally {
    console.warn = warn;
  }
  assertEquals(submitted.length, 0);
});

Deno.test("listChannels shows each channel's backend", () => {
  const { ctx, registry } = fixture();
  registry.setBackend("c1", "other", true);
  const text = listChannels(ctx).text;
  assert(text.includes("| backend |"));
  assert(text.includes("backend=other"));
  assert(text.includes("backend=default"));
});

Deno.test("setChannelConfig switches the backend and clears what belonged to the old one", () => {
  const { ctx, registry } = fixture();
  registry.update("c1", { model: "sonnet", effort: "high" });
  registry.setSessionId("c1", "s-1", "claude");
  const result = setChannelConfig(ctx, { channel: "c1", backend: "other" });
  assertEquals(result.ok, true);
  assert(result.text.includes("cleared"));
  const rec = registry.get("c1")!;
  assertEquals([rec.backend, rec.model, rec.effort, rec.sessionId], ["other", null, null, null]);
});

Deno.test("setChannelConfig keeps settings when the same backend is named", () => {
  const { ctx, registry } = fixture();
  registry.update("c1", { model: "sonnet" });
  const result = setChannelConfig(ctx, { channel: "c1", backend: "claude" });
  assertEquals(result.ok, true);
  assert(!result.text.includes("cleared"));
  assertEquals([registry.get("c1")!.backend, registry.get("c1")!.model], ["claude", "sonnet"]);
});

Deno.test("setChannelConfig validates model and effort against the new backend before changing anything", () => {
  const { ctx, registry } = fixture();
  const bad = setChannelConfig(ctx, { channel: "c1", backend: "other", model: "sonnet" });
  assertEquals(bad.ok, false);
  assert(bad.text.includes("x-*"));
  assertEquals(registry.get("c1")!.backend, null);

  assertEquals(setChannelConfig(ctx, { channel: "c1", backend: "other", model: "x-1", effort: "xhigh" }).ok, true);
  const rec = registry.get("c1")!;
  assertEquals([rec.backend, rec.model, rec.effort], ["other", "x-1", "xhigh"]);
  // the channel is on "other" now, so Claude's values are rejected
  assertEquals(setChannelConfig(ctx, { channel: "c1", model: "sonnet" }).ok, false);
});

Deno.test("setChannelConfig refuses an unknown backend and a channel with a running job", () => {
  const { ctx } = fixture();
  const unknown = setChannelConfig(ctx, { channel: "c1", backend: "gpt" });
  assertEquals(unknown.ok, false);
  assert(unknown.text.includes("claude, other"));
  const busy = fixture({ running: true });
  const refused = setChannelConfig(busy.ctx, { channel: "c1", backend: "other" });
  assertEquals(refused.ok, false);
  assert(refused.text.includes("running job"));
  assertEquals(busy.registry.get("c1")!.backend, null);
});

Deno.test("setChannelConfig refuses to change the manager channel's own backend and points to /backend", () => {
  const { ctx, registry } = fixture();
  const result = setChannelConfig(ctx, { channel: "m", backend: "other" });
  assertEquals(result.ok, false);
  assert(result.text.includes("/backend"));
  assertEquals(registry.get("m")!.backend, null);
  // model and effort of the manager channel can still be changed
  assertEquals(setChannelConfig(ctx, { channel: "m", model: "sonnet" }).ok, true);
});

Deno.test("stopChannel also cancels a person's request whose session check is open", () => {
  for (const [stopped, cancelled, text] of [
    [true, false, "Stopped the job in c1."],
    [false, true, "Closed the open session question in c1 and cancelled the request waiting on it."],
    [true, true, "Stopped the job in c1. Closed the open session question in c1 and cancelled the request waiting on it."],
    [false, false, "Nothing was running in c1."],
  ] as const) {
    const { ctx } = fixture();
    const cancels: string[] = [];
    const result = stopChannel(
      { ...ctx, runner: { ...ctx.runner, stop: () => stopped }, sessionGate: { cancel: (id) => (cancels.push(id), cancelled), check: () => Promise.resolve({}) } },
      { channel: "c1" },
    );
    assertEquals([result, cancels], [{ ok: true, text }, ["c1"]]);
  }
  // without a session gate (as before this feature) only the job is stopped
  assertEquals(stopChannel(fixture().ctx, { channel: "c1" }).text, "Nothing was running in c1.");
});
