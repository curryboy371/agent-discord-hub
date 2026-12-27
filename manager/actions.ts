// Logic behind the manager channel's tools. Results are read by the agent, so text is English.
import type { BackendRegistry } from "../backends/registry.ts";
import { type BackendSwitchPlan, planBackendSwitch } from "../backends/switch.ts";
import type { ChannelRunner } from "../hub/runner.ts";
import type { SessionGate } from "../hub/session-gate.ts";
import { describeDays, parseDays, parseTime, type ScheduleRecord } from "../hub/schedule.ts";
import { formatRunAt, parseRunAt } from "../hub/todo-time.ts";
import { MAX_TODO_TEXT, MAX_TODOS, type TodoService } from "../hub/todos.ts";
import {
  type ChannelPatch,
  type ChannelRecord,
  type ChannelRegistry,
  RegistryError,
  type TodoRecord,
} from "../registry/store.ts";

export interface ManagerContext {
  registry: Pick<
    ChannelRegistry,
    | "list"
    | "find"
    | "update"
    | "setBackend"
    | "register"
    | "unregister"
    | "addSchedule"
    | "listSchedules"
    | "removeSchedule"
  >;
  backends: Pick<BackendRegistry, "get" | "default" | "list" | "resolve">;
  runner: Pick<ChannelRunner, "submit" | "stop" | "status">;
  /**
   * stop_channel also cancels a person's request whose session check is open; dispatch_task lets it
   * decide about the target's session (absent = nothing to cancel, no check).
   */
  sessionGate?: Pick<SessionGate, "cancel" | "check">;
  /** The todos of every channel (absent = the todo tools answer that todos are not available). */
  todos?: Pick<TodoService, "list" | "find" | "add" | "drop" | "run" | "reschedule">;
  announce: (channelId: string, text: string) => Promise<void>;
  managerChannelId: string;
  guildId: string;
}

export interface ActionResult {
  ok: boolean;
  text: string;
}

const ok = (text: string): ActionResult => ({ ok: true, text });
const fail = (text: string): ActionResult => ({ ok: false, text });
const ANNOUNCE_PROMPT_LIMIT = 1800;

function describe(ctx: ManagerContext, r: ChannelRecord): string {
  const s = ctx.runner.status(r.channelId);
  return [
    r.channelId,
    r.role,
    r.projectPath,
    `backend=${r.backend ?? "default"}`,
    `model=${r.model ?? "default"}`,
    `effort=${r.effort ?? "default"}`,
    `auto_approve=${r.autoApprove}`,
    `${s.state}${s.queued ? " (+1 queued)" : ""}`,
  ].join(" | ");
}

function resolveChannel(ctx: ManagerContext, query: string): { record: ChannelRecord } | { error: ActionResult } {
  const found = ctx.registry.find(query);
  switch (found.kind) {
    case "found":
      return { record: found.record };
    case "none":
      return { error: fail(`No registered channel matches "${query}". Call list_channels to see channels.`) };
    case "ambiguous":
      return {
        error: fail(
          `"${query}" matches several channels. Retry with a channel ID:\n` +
            found.candidates.map((r) => `- ${describe(ctx, r)}`).join("\n"),
        ),
      };
    default: {
      const unreachable: never = found;
      return unreachable;
    }
  }
}

export function listChannels(ctx: ManagerContext): ActionResult {
  const records = ctx.registry.list();
  if (records.length === 0) return ok("No channels are registered.");
  return ok(
    "channel_id | role | folder | backend | model | effort | auto_approve | state\n" +
      records.map((r) => describe(ctx, r)).join("\n"),
  );
}

export function setChannelConfig(
  ctx: ManagerContext,
  input: { channel: string; backend?: string; model?: string; effort?: string },
): ActionResult {
  const resolved = resolveChannel(ctx, input.channel);
  if ("error" in resolved) return resolved.error;
  const record = resolved.record;
  if (input.backend !== undefined && record.channelId === ctx.managerChannelId) {
    return fail("The manager channel's backend cannot be changed from inside it. Ask a person to use /backend in the manager channel.");
  }

  // Everything is checked before anything is written, so a bad model cannot leave a half-applied switch.
  let plan: Extract<BackendSwitchPlan, { ok: true }> | undefined;
  if (input.backend !== undefined) {
    const running = ctx.runner.status(record.channelId).state === "running";
    const result = planBackendSwitch(ctx.backends, running, record, input.backend);
    if (!result.ok) {
      return fail(
        result.reason === "busy"
          ? `Channel ${record.channelId} has a running job. Call stop_channel or wait before changing its backend.`
          : `Backend "${input.backend}" is not enabled. Use ${ctx.backends.list().map((b) => b.id).join(", ")} or "default".`,
      );
    }
    plan = result;
  }
  const backend = plan?.target ?? ctx.backends.resolve(record);
  if (!backend) {
    return fail(`The channel's backend "${record.backend}" is not enabled. Pass backend to change it first.`);
  }

  const patch: ChannelPatch = {};
  if (input.model !== undefined) {
    if (input.model === "default") patch.model = null;
    else if (backend.isValidModel(input.model)) patch.model = input.model;
    else return fail(`Invalid model "${input.model}" for backend ${backend.id}. Use ${backend.modelHint}, or "default".`);
  }
  if (input.effort !== undefined) {
    if (input.effort === "default") patch.effort = null;
    else if (backend.effortLevels.includes(input.effort)) patch.effort = input.effort;
    else return fail(`Invalid effort "${input.effort}" for backend ${backend.id}. Use ${backend.effortLevels.join(", ")} or "default".`);
  }
  const hasPatch = Object.keys(patch).length > 0;
  if (!plan && !hasPatch) return fail("Nothing to change: pass backend, model or effort.");

  let updated = record;
  if (plan) updated = ctx.registry.setBackend(record.channelId, plan.backendId, plan.reset);
  if (hasPatch) updated = ctx.registry.update(record.channelId, patch);
  const cleared = plan?.reset ? " Model, effort and session were cleared because the backend changed." : "";
  return ok(`Updated (applies from the next job): ${describe(ctx, updated)}.${cleared}`);
}

export async function dispatchTask(
  ctx: ManagerContext,
  input: { channel: string; prompt: string },
): Promise<ActionResult> {
  const resolved = resolveChannel(ctx, input.channel);
  if ("error" in resolved) return resolved.error;
  const target = resolved.record;
  if (target.channelId === ctx.managerChannelId) return fail("The manager cannot dispatch a task to itself.");
  const prompt = input.prompt.trim();
  if (!prompt) return fail("Prompt is empty.");
  const status = ctx.runner.status(target.channelId);
  if (status.state === "running" && status.queued) {
    return fail(`Channel ${target.channelId} is busy and its queue is full. Try later or call stop_channel first.`);
  }

  const shown = prompt.length > ANNOUNCE_PROMPT_LIMIT ? `${prompt.slice(0, ANNOUNCE_PROMPT_LIMIT)}…` : prompt;
  try {
    await ctx.announce(target.channelId, `📨 **매니저가 전달한 작업**\n${shown}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`dispatch_task: announce to ${target.channelId} failed: ${message}`);
    return fail(`Could not post to channel ${target.channelId}: ${message}`);
  }
  // An idle target's session is checked like a bot's message (large: summarize, other subject: clear);
  // a queued task runs right after the current work, as a person's queued message does.
  const checked = ctx.sessionGate && ctx.runner.status(target.channelId).state === "idle"
    ? await ctx.sessionGate.check(target.channelId, prompt, "manager")
    : {};
  const result = ctx.runner.submit({ channelId: target.channelId, prompt, origin: "manager", ...(checked.fresh && { fresh: checked.fresh }) });
  switch (result) {
    case "started":
      return ok(`Dispatched to ${target.channelId} (${target.projectPath}); it is running there. Results are posted in that channel.`);
    case "queued":
      return ok(`Dispatched to ${target.channelId}; it will run after the current job.`);
    case "queue-full":
      // The queue filled between the status check and submit; tell the channel the announced task was dropped.
      try {
        await ctx.announce(target.channelId, "⚠️ 대기열이 가득 차서 위 작업은 전달되지 않았어요.");
      } catch { /* best effort */ }
      return fail(`Channel ${target.channelId} became busy; the task was not queued.`);
    case "shutting-down":
      try {
        await ctx.announce(target.channelId, "⚠️ 봇이 재시작 중이라 위 작업은 전달되지 않았어요.");
      } catch { /* best effort */ }
      return fail("The bot is restarting; the task was not dispatched. Try again after it is back.");
    default: {
      const unreachable: never = result;
      return unreachable;
    }
  }
}

export function stopChannel(ctx: ManagerContext, input: { channel: string }): ActionResult {
  const resolved = resolveChannel(ctx, input.channel);
  if ("error" in resolved) return resolved.error;
  const id = resolved.record.channelId;
  const cancelled = ctx.sessionGate?.cancel(id) ?? false;
  const stopped = ctx.runner.stop(id);
  const parts = [
    ...(stopped ? [`Stopped the job in ${id}.`] : []),
    ...(cancelled ? [`Closed the open session question in ${id} and cancelled the request waiting on it.`] : []),
  ];
  return ok(parts.length > 0 ? parts.join(" ") : `Nothing was running in ${id}.`);
}

export function registerChannel(
  ctx: ManagerContext,
  input: { channel_id: string; project_path: string },
): ActionResult {
  try {
    const record = ctx.registry.register({
      channelId: input.channel_id.trim(),
      guildId: ctx.guildId,
      projectPath: input.project_path.trim(),
      role: "project",
    });
    return ok(`Registered: ${describe(ctx, record)}`);
  } catch (err) {
    if (err instanceof RegistryError) return fail(`${err.code}: ${err.message}`);
    throw err;
  }
}

export function unregisterChannel(ctx: ManagerContext, input: { channel: string }): ActionResult {
  const resolved = resolveChannel(ctx, input.channel);
  if ("error" in resolved) return resolved.error;
  const id = resolved.record.channelId;
  if (id === ctx.managerChannelId) return fail("The manager channel cannot unregister itself.");
  ctx.runner.stop(id);
  ctx.registry.unregister(id);
  return ok(`Unregistered ${id} (${resolved.record.projectPath}).`);
}

function describeSchedule(ctx: ManagerContext, s: ScheduleRecord): string {
  const folder = ctx.registry.list().find((r) => r.channelId === s.channelId)?.projectPath ?? "(unregistered)";
  const prompt = s.prompt.length > 120 ? `${s.prompt.slice(0, 119)}…` : s.prompt;
  return [`#${s.id}`, s.channelId, folder, `${s.days} ${s.time}`, `last_run=${s.lastFiredOn ?? "never"}`, prompt]
    .join(" | ");
}

export function addSchedule(
  ctx: ManagerContext,
  input: { channel: string; time: string; days?: string; prompt: string },
): ActionResult {
  const resolved = resolveChannel(ctx, input.channel);
  if ("error" in resolved) return resolved.error;
  const target = resolved.record;
  if (target.channelId === ctx.managerChannelId) return fail("Schedules cannot target the manager channel.");
  const time = parseTime(input.time);
  if (!time) return fail(`Invalid time "${input.time}". Use 24-hour HH:MM, e.g. 08:30.`);
  const days = parseDays(input.days ?? "weekdays");
  if (!days) return fail(`Invalid days "${input.days}". Use weekdays, daily, weekends or a list like mon,wed,fri.`);
  const prompt = input.prompt.trim();
  if (!prompt) return fail("Prompt is empty.");
  const schedule = ctx.registry.addSchedule({ channelId: target.channelId, days, time, prompt });
  return ok(
    `Scheduled (${describeDays(days)} ${time}, bot host local time): ${describeSchedule(ctx, schedule)}. ` +
      "The prompt runs in that channel with its settings and the users are pinged when it starts.",
  );
}

export function listSchedules(ctx: ManagerContext): ActionResult {
  const schedules = ctx.registry.listSchedules();
  if (schedules.length === 0) return ok("No schedules.");
  return ok(
    "id | channel_id | folder | when | last_run | prompt\n" + schedules.map((s) => describeSchedule(ctx, s)).join("\n"),
  );
}

export function removeSchedule(ctx: ManagerContext, input: { id: number }): ActionResult {
  return ctx.registry.removeSchedule(input.id) ? ok(`Removed schedule #${input.id}.`) : fail(`No schedule #${input.id}.`);
}

const NO_TODOS = fail("Todos are not available in this bot.");

function folderName(record: ChannelRecord): string {
  return record.projectPath.split("/").filter(Boolean).pop() ?? record.projectPath;
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

const TIME_FORMAT_HELP = "Use `YYYY-MM-DD HH:MM` or `HH:MM` (24-hour, the bot host's local time).";

/** The `at` argument as a time: null when it is empty; a failure when it cannot be used. */
function readRunAt(text: string | undefined): { at: Date | null } | { error: ActionResult } {
  if (text === undefined || text.trim() === "") return { at: null };
  const parsed = parseRunAt(text, new Date());
  if (parsed.ok) return { at: parsed.at };
  return {
    error: fail(parsed.reason === "past" ? `That time is already past. ${TIME_FORMAT_HELP}` : `Cannot read that time. ${TIME_FORMAT_HELP}`),
  };
}

export function listTodos(ctx: ManagerContext, input: { channel?: string }): ActionResult {
  if (!ctx.todos) return NO_TODOS;
  let channelId: string | undefined;
  if (input.channel) {
    const resolved = resolveChannel(ctx, input.channel);
    if ("error" in resolved) return resolved.error;
    channelId = resolved.record.channelId;
  }
  const todos = ctx.todos.list(channelId);
  if (todos.length === 0) return ok(channelId ? `Channel ${channelId} has no todos.` : "No todos.");
  const folders = new Map(ctx.registry.list().map((r) => [r.channelId, folderName(r)]));
  return ok(
    "channel_id | folder | number | run_at | text\n" +
      todos.map((t) =>
        [t.channelId, folders.get(t.channelId) ?? "(unregistered)", t.number, t.runAt ? formatRunAt(t.runAt) : "-", oneLine(t.text, 200)].join(" | ")
      ).join("\n"),
  );
}

export async function addTodo(ctx: ManagerContext, input: { channel: string; text: string; at?: string }): Promise<ActionResult> {
  if (!ctx.todos) return NO_TODOS;
  const resolved = resolveChannel(ctx, input.channel);
  if ("error" in resolved) return resolved.error;
  const target = resolved.record;
  const time = readRunAt(input.at);
  if ("error" in time) return time.error;
  const added = await ctx.todos.add(target.channelId, input.text, time.at);
  if (added.ok) {
    const when = added.todo.runAt ? ` It runs at ${formatRunAt(added.todo.runAt)}.` : "";
    return ok(`Added todo #${added.todo.number} to ${target.channelId} (${folderName(target)}): ${oneLine(added.todo.text, 200)}${when}`);
  }
  switch (added.reason) {
    case "empty":
      return fail("The todo text is empty.");
    case "too-long":
      return fail(`The todo is too long (limit ${MAX_TODO_TEXT} characters).`);
    case "full":
      return fail(`Channel ${target.channelId} already has ${MAX_TODOS} todos (the limit). Run or drop one first.`);
    case "not-registered":
      return fail(`Channel ${target.channelId} is not registered.`);
    case "manager-channel":
      return fail("A todo of the manager channel cannot have a run time.");
    default: {
      const unreachable: never = added.reason;
      return unreachable;
    }
  }
}

/** The channel's todo with that number, or why there is none. */
function resolveTodo(
  ctx: ManagerContext,
  input: { channel: string; number: number },
): { target: ChannelRecord; todo: TodoRecord } | { error: ActionResult } {
  const resolved = resolveChannel(ctx, input.channel);
  if ("error" in resolved) return { error: resolved.error };
  const target = resolved.record;
  const todo = ctx.todos?.find(target.channelId, input.number);
  if (!todo) return { error: fail(`Channel ${target.channelId} has no todo #${input.number}. Call list_todos to see its todos.`) };
  return { target, todo };
}

export async function runTodo(ctx: ManagerContext, input: { channel: string; number: number }): Promise<ActionResult> {
  if (!ctx.todos) return NO_TODOS;
  const resolved = resolveTodo(ctx, input);
  if ("error" in resolved) return resolved.error;
  const { target, todo } = resolved;
  if (target.channelId === ctx.managerChannelId) return fail("The manager cannot run a todo of the manager channel itself.");
  const which = `todo #${todo.number} of ${target.channelId}`;
  const result = await ctx.todos.run(todo.id, "manager");
  switch (result.kind) {
    case "started":
      return ok(`Todo #${todo.number} of ${target.channelId} is running there; it left the todo list. Results are posted in that channel.`);
    case "queued":
      return ok(`Todo #${todo.number} of ${target.channelId} will run after the current job; it left the todo list.`);
    case "not-found":
      return fail(`Channel ${target.channelId} has no todo #${todo.number} any more.`);
    case "queue-full":
      return fail(`Channel ${target.channelId} is busy and its queue is full; ${which} was not run and stays on the list.`);
    case "shutting-down":
      return fail(`The bot is restarting; ${which} was not run and stays on the list.`);
    case "unreachable":
      return fail(`Could not post to channel ${target.channelId}; ${which} was not run and stays on the list.`);
    case "session-busy":
    case "cancelled":
      return fail(`The channel's session check did not finish; ${which} was not run and stays on the list.`);
    default: {
      const unreachable: never = result;
      return unreachable;
    }
  }
}

export async function dropTodo(ctx: ManagerContext, input: { channel: string; number: number }): Promise<ActionResult> {
  if (!ctx.todos) return NO_TODOS;
  const resolved = resolveTodo(ctx, input);
  if ("error" in resolved) return resolved.error;
  const dropped = await ctx.todos.drop(resolved.todo.id);
  return dropped
    ? ok(`Dropped todo #${dropped.number} of ${dropped.channelId}: ${oneLine(dropped.text, 200)}`)
    : fail(`Channel ${resolved.target.channelId} has no todo #${input.number} any more.`);
}

export async function scheduleTodo(ctx: ManagerContext, input: { channel: string; number: number; at?: string }): Promise<ActionResult> {
  if (!ctx.todos) return NO_TODOS;
  const resolved = resolveTodo(ctx, input);
  if ("error" in resolved) return resolved.error;
  const { target, todo } = resolved;
  const time = readRunAt(input.at);
  if ("error" in time) return time.error;
  const result = await ctx.todos.reschedule(todo.id, time.at);
  if (!result.ok) {
    return result.reason === "manager-channel"
      ? fail("A todo of the manager channel cannot have a run time.")
      : fail(`Channel ${target.channelId} has no todo #${todo.number} any more.`);
  }
  return ok(
    result.todo.runAt
      ? `Todo #${todo.number} of ${target.channelId} will run at ${formatRunAt(result.todo.runAt)}.`
      : `Todo #${todo.number} of ${target.channelId} has no run time any more; it stays in the list.`,
  );
}
