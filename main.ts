// main.ts
// Entry point: one process, many channels, @mention commands.
// Must stay the first import: it replaces globalThis.WebSocket before discord.js reads it.
import "./discord/ws-close-timeout.ts";
import {
  Client,
  Events,
  GatewayIntentBits,
  type GuildTextBasedChannel,
  REST,
  Routes,
} from "discord.js";
import { BACKEND_DEFINITIONS } from "./backends/catalog.ts";
import { BackendRegistry, preflightProblems } from "./backends/registry.ts";
import { createAgentPoster } from "./discord/channel-post.ts";
import { startManagerMcpHost } from "./manager/mcp-http.ts";
import { createProgressTracker } from "./hub/progress.ts";
import { buildAdminCommands, handleAdminCommand } from "./hub/admin-commands.ts";
import { handleExpandButton } from "./hub/buttons.ts";
import { ConfigError, type HubConfig, loadHubConfig } from "./hub/config.ts";
import { createRecoveringFetch } from "./discord/discord-fetch.ts";
import { startDiscordHealthCheck } from "./discord/discord-health.ts";
import { createQuestionPrompter, createPermissionPrompter } from "./hub/interactive.ts";
import { createMessageHandler, discardSaved } from "./hub/message-handler.ts";
import { PendingAnswers } from "./hub/pending-answers.ts";
import { handleQueueButton, QueuedReplies } from "./hub/queued-replies.ts";
import { ChannelRunner } from "./hub/runner.ts";
import { describeDays, parseHolidays, type ScheduleRecord, startScheduler } from "./hub/schedule.ts";
import { SessionGate } from "./hub/session-gate.ts";
import { askSessionQuestion } from "./hub/session-question.ts";
import { openTodoBoard } from "./hub/todo-board.ts";
import { buildTodoCommand, handleTodoCommand, handleTodoMenu } from "./hub/todo-commands.ts";
import { missedNotice, runNotice, startTodoScheduler } from "./hub/todo-schedule.ts";
import { TodoService } from "./hub/todos.ts";
import { botJudge } from "./hub/topic-judge.ts";
import { ChannelRegistry, type TodoRecord } from "./registry/store.ts";
import { loadEnvFile } from "./hub/env-file.ts";

await loadEnvFile();

let config: HubConfig;
try {
  config = loadHubConfig(Deno.env.toObject(), BACKEND_DEFINITIONS);
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(`Configuration error: ${err.message}`);
    Deno.exit(1);
  }
  throw err;
}

// The enabled backends, in BACKENDS order (the config loader only accepts IDs of the catalog).
const enabledDefinitions = config.backends.map((id) => BACKEND_DEFINITIONS.find((d) => d.id === id)!);

// Backends that cannot take in-process tools reach the manager tools over this local HTTP server.
const managerMcpHost = enabledDefinitions.some((d) => d.needsManagerHost) ? startManagerMcpHost() : undefined;

const backends = new BackendRegistry(
  enabledDefinitions.map((d) => d.create(config.backendSettings[d.id], { managerHost: managerMcpHost })),
  config.defaultBackend,
);

// Each backend checks its own login and billing rules (never pay per use).
const startupProblems = await preflightProblems(backends.list(), Deno.env.toObject());
if (startupProblems.length > 0) {
  console.error(`Refusing to start:\n${startupProblems.map((p) => `  ${p}`).join("\n")}`);
  Deno.exit(1);
}

const registry = new ChannelRegistry(config.registryDbPath, config.baseProjectDir);
// Jobs the previous process was still running when it died. Taken before login, so no new job is among them.
const interruptedJobs = registry.takeInterruptedJobs();
const pendingAnswers = new PendingAnswers();
const interactiveDeps = { allowedUserIds: config.allowedUserIds, pendingAnswers };

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
  rest: { makeRequest: createRecoveringFetch() },
});

async function fetchTextChannel(channelId: string): Promise<GuildTextBasedChannel | null> {
  try {
    const channel = await client.channels.fetch(channelId);
    return channel && channel.isTextBased() && !channel.isDMBased() ? channel : null;
  } catch {
    return null;
  }
}

const runner: ChannelRunner = new ChannelRunner({
  registry,
  backends,
  openChannel: async (channelId) => {
    const channel = await fetchTextChannel(channelId);
    if (!channel) return null;
    return {
      sendMessages: createAgentPoster(channel),
      notify: async (text) => {
        await channel.send({ content: text, allowedMentions: { parse: [] } });
      },
      startProgress: (onStatusMessage) => createProgressTracker(channel, onStatusMessage),
      questionPrompter: (origin, signal) => createQuestionPrompter(channel, origin, interactiveDeps, signal),
      permissionPrompter: (origin, signal, label) => createPermissionPrompter(channel, origin, interactiveDeps, signal, label),
    };
  },
  managerTools: (record) =>
    record.role === "manager"
      ? {
        registry,
        backends,
        runner,
        announce: async (channelId, text) => {
          const channel = await fetchTextChannel(channelId);
          // dispatch_task reports this to the manager instead of claiming the task is running
          if (!channel) throw new Error("the Discord channel is not reachable (deleted, or the bot cannot see it)");
          await channel.send({ content: text, allowedMentions: { parse: [] } });
        },
        // declared below; only read when a job runs, after the bot has started
        sessionGate,
        todos,
        managerChannelId: record.channelId,
        guildId: record.guildId,
      }
      : undefined,
  timeoutMs: config.queryTimeoutMs,
  onJobEnd: (channelId) => pendingAnswers.clear(channelId),
  // declared below, like sessionGate: a waiting job only leaves the queue once jobs run
  onQueueLeave: (job, reason) => {
    if (job.kind !== "summarize-only" && job.id) void queuedReplies.left(job.id, reason);
  },
  remainingTodos: (channelId) => registry.countTodos(channelId),
});

const SCHEDULE_PROMPT_LIMIT = 1800;
const HOLIDAYS_FILE = "holidays.txt";

/** A channel's schedules stay silent on the dates listed in its project folder's holidays.txt. */
function isScheduleHoliday(s: ScheduleRecord, dateKey: string): boolean {
  const record = registry.get(s.channelId);
  if (!record) return false;
  try {
    return parseHolidays(Deno.readTextFileSync(`${record.projectPath}/${HOLIDAYS_FILE}`)).has(dateKey);
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) console.warn(`[schedule] #${s.id}: cannot read ${HOLIDAYS_FILE}:`, err);
    return false;
  }
}

/** Post the schedule's prompt (pinging the users) and run it in its channel. */
async function fireSchedule(s: ScheduleRecord): Promise<void> {
  const channel = await fetchTextChannel(s.channelId);
  if (!channel) {
    console.warn(`[schedule] #${s.id}: channel ${s.channelId} is not reachable`);
    return;
  }
  const users = [...config.allowedUserIds];
  const mention = users.map((id) => `<@${id}>`).join(" ");
  const shown = s.prompt.length > SCHEDULE_PROMPT_LIMIT ? `${s.prompt.slice(0, SCHEDULE_PROMPT_LIMIT)}…` : s.prompt;
  await channel.send({
    content: `${mention} ⏰ **예약 작업 #${s.id}** (${describeDays(s.days)} ${s.time})\n${shown}`,
    allowedMentions: { users },
  });
  const result = runner.submit({ channelId: s.channelId, prompt: s.prompt, origin: "schedule" });
  switch (result) {
    case "started":
    case "queued":
      return;
    case "queue-full":
      await channel.send({ content: "⚠️ 대기열이 가득 차서 이번 예약 작업은 건너뛰었어요.", allowedMentions: { parse: [] } });
      return;
    case "shutting-down":
      await channel.send({ content: "⚠️ 봇이 재시작 중이라 이번 예약 작업은 건너뛰었어요.", allowedMentions: { parse: [] } });
      return;
    default: {
      const unreachable: never = result;
      return unreachable;
    }
  }
}

/** Ping the users, then run a timed todo in its channel as a task of the bot (the session is judged without asking). */
async function fireTodo(todo: TodoRecord): Promise<void> {
  const channel = await fetchTextChannel(todo.channelId);
  if (!channel) {
    console.warn(`[todo-schedule] todo ${todo.id}: channel ${todo.channelId} is not reachable`);
    return;
  }
  const users = [...config.allowedUserIds];
  const mention = users.map((id) => `<@${id}>`).join(" ");
  await channel.send({
    content: `${mention} ⏰ **예약된 할 일** ${todo.number}번이 시작할 시간이에요`,
    allowedMentions: { users },
  }).catch((err) =>
    console.warn(`[todo-schedule] todo ${todo.id}: ping failed:`, err instanceof Error ? err.message : String(err))
  );
  const notice = runNotice(todo, await todos.run(todo.id, "manager"));
  if (notice) await channel.send({ content: notice, allowedMentions: { parse: [] } });
}

/** Tell the channel that a timed todo's time passed while the bot could not run it. */
async function reportMissedTodo(todo: TodoRecord): Promise<void> {
  const channel = await fetchTextChannel(todo.channelId);
  if (!channel) return;
  await channel.send({ content: missedNotice(todo), allowedMentions: { parse: [] } });
}

/** The channel as a text channel, or an error for the session gate (which then runs the job unchanged). */
async function reachableChannel(channelId: string): Promise<GuildTextBasedChannel> {
  const channel = await fetchTextChannel(channelId);
  if (!channel) throw new Error("the Discord channel is not reachable");
  return channel;
}

// The subject judge works in a folder of its own outside the bot's checkout, so it loads no project's
// instructions and not the bot repository's AGENTS.md either. The folder is worked out on the judge's
// first run, so an install with SESSION_TOPIC_CHECK=off never needs HOME or XDG_CACHE_HOME.
const sessionGate: SessionGate = new SessionGate({
  settings: config.sessionHygiene,
  registry,
  backends,
  judge: botJudge(Deno.env.toObject()),
  ask: async (channelId, view, signal) =>
    askSessionQuestion(await reachableChannel(channelId), view, { allowedUserIds: config.allowedUserIds }, signal),
  notify: async (channelId, text) => {
    await (await reachableChannel(channelId)).send({ content: text, allowedMentions: { parse: [] } });
  },
});

const todos = new TodoService({
  registry,
  runner,
  sessionGate,
  openBoard: async (channelId) => {
    const channel = await fetchTextChannel(channelId);
    return channel ? openTodoBoard(channel) : null;
  },
  announce: async (channelId, text) => {
    await (await reachableChannel(channelId)).send({ content: text, allowedMentions: { parse: [] } });
  },
});
const queuedReplies = new QueuedReplies({ runner, todos, discard: discardSaved });

const onMessage = createMessageHandler({
  config,
  registry,
  runner,
  pendingAnswers,
  botUserId: () => client.user?.id,
  sessionGate,
  queuedReplies,
});
const adminDeps = {
  registry,
  runner,
  backends,
  allowedUserIds: config.allowedUserIds,
  baseProjectDir: config.baseProjectDir,
  sessionGate,
  queuedReplies,
  askTokens: config.sessionHygiene.askTokens,
};
const todoCommandDeps = { registry, todos, allowedUserIds: config.allowedUserIds };
const adminCommands = [...buildAdminCommands(backends.list()), buildTodoCommand()];

client.on(Events.MessageCreate, (message) => {
  onMessage(message).catch((err) => console.error("[message] handler failed:", err));
});

client.on(Events.InteractionCreate, (interaction) => {
  if (interaction.isChatInputCommand()) {
    const handled = interaction.commandName === "todo"
      ? handleTodoCommand(interaction, todoCommandDeps)
      : handleAdminCommand(interaction, adminDeps);
    handled.catch((err) => console.error("[command] failed:", err));
  } else if (interaction.isButton()) {
    // Permission/question buttons are handled by their own collectors; queue and expand buttons land here.
    handleQueueButton(interaction, { allowedUserIds: config.allowedUserIds, replies: queuedReplies })
      .then((handled) => handled || handleExpandButton(interaction, config.allowedUserIds))
      .catch((err) => console.error("[button] failed:", err));
  } else if (interaction.isStringSelectMenu()) {
    handleTodoMenu(interaction, todoCommandDeps).catch((err) => console.error("[menu] failed:", err));
  }
});

/** Tell each channel whose job died with the previous process, and remove the job's stale status message. */
async function reportInterruptedJobs(): Promise<void> {
  for (const job of interruptedJobs) {
    const channel = await fetchTextChannel(job.channelId);
    if (!channel) continue;
    try {
      if (job.statusMessageId) {
        await channel.messages.delete(job.statusMessageId)
          .catch((err) => console.warn(`[startup] ${job.channelId} could not remove the old status message:`, err));
      }
      await channel.send({
        content: "🔄 봇이 재시작되어 진행 중이던 작업이 중단됐어요. 다시 요청해 주세요 (대화는 이어져요).",
        allowedMentions: { parse: [] },
      });
    } catch (err) {
      console.warn(`[startup] ${job.channelId} could not report the interrupted job:`, err);
    }
  }
}

// Connections normally recover in place (ws-close-timeout.ts, discord-fetch.ts). This is the last
// resort for when they do not: exit non-zero so systemd (Restart=on-failure) starts a fresh process.
// The gateway sends a heartbeat about every 41s and reconnects after one goes unanswered; in a real
// run the last answered heartbeat was up to 125s old while it recovered in place.
const GATEWAY_STALE_MS = 180_000;
let stopHealthCheck: (() => void) | undefined;
let stopScheduler: (() => void) | undefined;
let stopTodoScheduler: (() => void) | undefined;

client.once(Events.ClientReady, async (ready) => {
  console.log(`✓ Logged in as ${ready.user.tag}; ${registry.list().length} channel(s) registered`);
  if (interruptedJobs.length > 0) console.log(`✓ Reporting ${interruptedJobs.length} job(s) interrupted by the last shutdown`);
  reportInterruptedJobs().catch((err) => console.error("[startup] interrupted-job report failed:", err));
  const readyAt = Date.now();
  stopHealthCheck = startDiscordHealthCheck({
    probe: async () => {
      await client.rest.get(Routes.user("@me"));
      // The REST call above can work while the gateway (online status, incoming messages) is dead.
      const lastHeartbeatAt = Math.max(readyAt, ...client.ws.shards.map((shard) => shard.lastPingTimestamp));
      const silentMs = Date.now() - lastHeartbeatAt;
      if (silentMs > GATEWAY_STALE_MS) throw new Error(`no gateway heartbeat for ${Math.round(silentMs / 1000)}s`);
    },
    onDead: () => {
      console.error("[health] Discord has been unreachable for several minutes; exiting so the service restarts");
      Deno.exit(1);
    },
    intervalMs: 60_000,
    maxFailures: 3,
  });
  stopScheduler ??= startScheduler({
    list: () => registry.listSchedules(),
    markFired: (id, dateKey) => registry.markScheduleFired(id, dateKey),
    fire: fireSchedule,
    isHoliday: isScheduleHoliday,
  });
  console.log(`✓ Scheduler started; ${registry.listSchedules().length} schedule(s)`);
  stopTodoScheduler ??= startTodoScheduler({
    list: () => registry.listTimedTodos(),
    clearRunAt: async (todo) => {
      await todos.reschedule(todo.id, null);
    },
    fire: fireTodo,
    missed: reportMissedTodo,
  });
  console.log(`✓ Todo scheduler started; ${registry.listTimedTodos().length} timed todo(s)`);
  const hygiene = config.sessionHygiene;
  console.log(
    `✓ Session questions: size ${hygiene.askTokens > 0 ? `at ${hygiene.askTokens} tokens (snooze ${hygiene.snoozeHours}h)` : "off"}, ` +
      `subject check ${hygiene.topicCheck ? "on" : "off"}`,
  );
  try {
    const rest = new REST().setToken(config.discordToken);
    await rest.put(Routes.applicationGuildCommands(config.applicationId, config.guildId), { body: adminCommands });
    console.log(`✓ Registered ${adminCommands.length} slash commands`);
  } catch (err) {
    console.error("[commands] failed to register slash commands:", err);
  }
});

// Time for stopped jobs to post their restart notice before the Discord connection closes.
// An aborted agent process took ~16s to exit in a real run; systemd's default stop timeout is 90s.
const SHUTDOWN_GRACE_MS = 30_000;
let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received, shutting down`);
  stopHealthCheck?.();
  stopScheduler?.();
  stopTodoScheduler?.();
  await runner.shutdown(SHUTDOWN_GRACE_MS);
  // neither a failure nor a hang of the local MCP server may hold up the rest of the shutdown
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      managerMcpHost?.close(),
      new Promise((_, reject) => (closeTimer = setTimeout(() => reject(new Error("timed out after 5s")), 5000))),
    ]);
  } catch (err) {
    console.error("[manager-mcp] failed to close the local MCP server:", err);
  } finally {
    clearTimeout(closeTimer);
  }
  await client.destroy();
  registry.close();
  Deno.exit(0);
}
Deno.addSignalListener("SIGINT", () => shutdown("SIGINT"));
Deno.addSignalListener("SIGTERM", () => shutdown("SIGTERM"));

await client.login(config.discordToken);
