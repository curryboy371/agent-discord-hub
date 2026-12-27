// registry/store.ts
import { DatabaseSync } from "node:sqlite";
import * as path from "https://deno.land/std@0.208.0/path/mod.ts";
import type { ScheduleRecord } from "../hub/schedule.ts";
import { appendRecentPrompt, parseRecentPrompts } from "../hub/session-hygiene.ts";

export type ChannelRole = "project" | "manager";

export interface ChannelRecord {
  channelId: string;
  guildId: string;
  projectPath: string;
  realPath: string;
  role: ChannelRole;
  /** Backend ID, or null for the default backend. */
  backend: string | null;
  model: string | null;
  effort: string | null;
  autoApprove: boolean;
  sessionId: string | null;
  /** The backend that created sessionId; only that backend resumes it. */
  sessionBackend: string | null;
  createdAt: string;
  /**
   * Start time (ISO) of the channel's last job sent by a person. Jobs of schedules, the manager and agent
   * bots leave it unchanged, so a daily schedule does not hide the date change from the subject check.
   */
  lastJobAt: string | null;
  /** The session's context size in tokens as the backend last reported it; null = unknown. */
  contextTokens: number | null;
  /** The last prompts people sent (oldest first), each cut to RECENT_PROMPT_MAX characters. */
  recentPrompts: string[];
  /** Until when (ISO) the size question stays silent. */
  sizeSnoozeUntil: string | null;
  /** A summary waiting to be put in front of the prompt of the next job that starts a new session. */
  carrySummary: string | null;
}

export type RegistryErrorCode =
  | "not-absolute"
  | "outside-base"
  | "path-missing"
  | "duplicate-channel"
  | "duplicate-path"
  | "not-found";

export class RegistryError extends Error {
  constructor(readonly code: RegistryErrorCode, message: string) {
    super(message);
    this.name = "RegistryError";
  }
}

export interface RegisterInput {
  channelId: string;
  guildId: string;
  projectPath: string;
  role: ChannelRole;
  model?: string | null;
  effort?: string | null;
  autoApprove?: boolean;
}

export type ChannelPatch = {
  model?: string | null;
  effort?: string | null;
  autoApprove?: boolean;
};

export type FindResult =
  | { kind: "found"; record: ChannelRecord }
  | { kind: "none" }
  | { kind: "ambiguous"; candidates: ChannelRecord[] };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS channels (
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
  session_backend TEXT,
  last_job_at  TEXT,
  context_tokens INTEGER,
  recent_prompts TEXT,
  size_snooze_until TEXT,
  carry_summary TEXT
);
CREATE TABLE IF NOT EXISTS schedules (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id    TEXT NOT NULL,
  days          TEXT NOT NULL,
  time          TEXT NOT NULL,
  prompt        TEXT NOT NULL,
  last_fired_on TEXT,
  created_at    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS todos (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id TEXT NOT NULL,
  number     INTEGER NOT NULL,
  text       TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (channel_id, number)
);
CREATE TABLE IF NOT EXISTS running_jobs (
  channel_id        TEXT PRIMARY KEY,
  status_message_id TEXT,
  started_at        TEXT NOT NULL
)`;

/** A job that a previous bot process was still running when it died. */
export interface InterruptedJob {
  channelId: string;
  /** The job's "⏳ ..." status message, when one was posted. */
  statusMessageId: string | null;
}

export interface AddScheduleInput {
  channelId: string;
  days: string;
  time: string;
  prompt: string;
}

interface ScheduleRow {
  id: number;
  channel_id: string;
  days: string;
  time: string;
  prompt: string;
  last_fired_on: string | null;
  created_at: string;
}

function toSchedule(row: ScheduleRow): ScheduleRecord {
  return {
    id: Number(row.id),
    channelId: row.channel_id,
    days: row.days,
    time: row.time,
    prompt: row.prompt,
    lastFiredOn: row.last_fired_on,
    createdAt: row.created_at,
  };
}

interface Row {
  channel_id: string;
  guild_id: string;
  project_path: string;
  real_path: string;
  role: string;
  model: string | null;
  effort: string | null;
  auto_approve: number;
  session_id: string | null;
  created_at: string;
  backend: string | null;
  session_backend: string | null;
  last_job_at: string | null;
  context_tokens: number | null;
  recent_prompts: string | null;
  size_snooze_until: string | null;
  carry_summary: string | null;
}

function toRecord(row: Row): ChannelRecord {
  return {
    channelId: row.channel_id,
    guildId: row.guild_id,
    projectPath: row.project_path,
    realPath: row.real_path,
    role: row.role === "manager" ? "manager" : "project",
    backend: row.backend,
    model: row.model,
    effort: row.effort,
    autoApprove: row.auto_approve === 1,
    sessionId: row.session_id,
    sessionBackend: row.session_backend,
    createdAt: row.created_at,
    lastJobAt: row.last_job_at,
    contextTokens: row.context_tokens === null ? null : Number(row.context_tokens),
    recentPrompts: parseRecentPrompts(row.recent_prompts),
    sizeSnoozeUntil: row.size_snooze_until,
    carrySummary: row.carry_summary,
  };
}

/** Lexical containment check (does not follow symlinks). */
export function isWithin(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  if (rel === "") return true;
  return rel !== ".." && !rel.startsWith(`..${path.SEP}`) && !path.isAbsolute(rel);
}

/**
 * Databases created before backends existed lack two columns. A session with no backend was saved
 * by that older code, when the only backend was `claude`; it is marked on every open.
 */
function addBackendColumns(db: DatabaseSync): void {
  const columns = new Set(
    (db.prepare("PRAGMA table_info(channels)").all() as unknown as { name: string }[]).map((c) => c.name),
  );
  db.exec("BEGIN");
  try {
    if (!columns.has("backend")) db.exec("ALTER TABLE channels ADD COLUMN backend TEXT");
    if (!columns.has("session_backend")) db.exec("ALTER TABLE channels ADD COLUMN session_backend TEXT");
    db.exec("UPDATE channels SET session_backend = 'claude' WHERE session_id IS NOT NULL AND session_backend IS NULL");
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** Columns of the session-hygiene feature; databases created before it lack them. */
const SESSION_HYGIENE_COLUMNS: readonly [string, string][] = [
  ["last_job_at", "TEXT"],
  ["context_tokens", "INTEGER"],
  ["recent_prompts", "TEXT"],
  ["size_snooze_until", "TEXT"],
  ["carry_summary", "TEXT"],
];

function addSessionHygieneColumns(db: DatabaseSync): void {
  const columns = new Set(
    (db.prepare("PRAGMA table_info(channels)").all() as unknown as { name: string }[]).map((c) => c.name),
  );
  for (const [name, type] of SESSION_HYGIENE_COLUMNS) {
    if (!columns.has(name)) db.exec(`ALTER TABLE channels ADD COLUMN ${name} ${type}`);
  }
}

/** The pinned todo board of a channel; databases created before todos lack the column. */
function addTodoBoardColumn(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(channels)").all() as unknown as { name: string }[];
  if (!columns.some((c) => c.name === "todo_board_message_id")) {
    db.exec("ALTER TABLE channels ADD COLUMN todo_board_message_id TEXT");
  }
}

/** When a todo runs by itself; databases created before timed todos lack the column. */
function addTodoRunAtColumn(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(todos)").all() as unknown as { name: string }[];
  if (!columns.some((c) => c.name === "run_at")) {
    db.exec("ALTER TABLE todos ADD COLUMN run_at TEXT");
  }
}

/** Work parked for a channel, to run or drop later. */
export interface TodoRecord {
  /** Unique over all channels; menus use it, so an old menu never reaches a newer todo. */
  id: number;
  channelId: string;
  /** What people see: counts from 1 in each channel. */
  number: number;
  text: string;
  createdAt: string;
  /** When the bot runs it by itself (ISO UTC text); null for a todo that only waits. */
  runAt: string | null;
}

interface TodoRow {
  id: number | bigint;
  channel_id: string;
  number: number | bigint;
  text: string;
  created_at: string;
  run_at: string | null;
}

function toTodo(row: TodoRow): TodoRecord {
  return {
    id: Number(row.id),
    channelId: row.channel_id,
    number: Number(row.number),
    text: row.text,
    createdAt: row.created_at,
    runAt: row.run_at ?? null,
  };
}

/** What clearing a session resets; carry_summary is set separately by each caller. */
const CLEARED_SESSION_SQL =
  "session_id = NULL, session_backend = NULL, context_tokens = NULL, recent_prompts = NULL, size_snooze_until = NULL";

export class ChannelRegistry {
  private readonly db: DatabaseSync;
  private readonly baseProjectDir: string;

  constructor(dbPath: string, baseProjectDir: string) {
    if (dbPath !== ":memory:") {
      Deno.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(SCHEMA);
    addBackendColumns(this.db);
    addSessionHygieneColumns(this.db);
    addTodoBoardColumn(this.db);
    addTodoRunAtColumn(this.db);
    this.baseProjectDir = path.resolve(baseProjectDir);
  }

  register(input: RegisterInput): ChannelRecord {
    if (!path.isAbsolute(input.projectPath)) {
      throw new RegistryError("not-absolute", `Path must be absolute: ${input.projectPath}`);
    }
    const projectPath = path.resolve(input.projectPath);
    if (!isWithin(projectPath, this.baseProjectDir)) {
      throw new RegistryError(
        "outside-base",
        `Path is outside BASE_PROJECT_DIR (${this.baseProjectDir}): ${projectPath}`,
      );
    }

    let realPath: string;
    try {
      if (!Deno.statSync(projectPath).isDirectory) throw new Error("not a directory");
      realPath = Deno.realPathSync(projectPath);
    } catch {
      throw new RegistryError("path-missing", `Folder does not exist: ${projectPath}`);
    }

    if (this.get(input.channelId)) {
      throw new RegistryError("duplicate-channel", `Channel ${input.channelId} is already registered`);
    }
    const clash = this.db.prepare("SELECT channel_id FROM channels WHERE real_path = ?")
      .get(realPath) as unknown as { channel_id: string } | undefined;
    if (clash) {
      throw new RegistryError(
        "duplicate-path",
        `Folder is already registered to channel ${clash.channel_id}: ${projectPath}`,
      );
    }

    this.db.prepare(
      `INSERT INTO channels
         (channel_id, guild_id, project_path, real_path, role, model, effort, auto_approve, session_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    ).run(
      input.channelId,
      input.guildId,
      projectPath,
      realPath,
      input.role,
      input.model ?? null,
      input.effort ?? null,
      input.autoApprove ? 1 : 0,
      new Date().toISOString(),
    );
    return this.get(input.channelId)!;
  }

  get(channelId: string): ChannelRecord | null {
    const row = this.db.prepare("SELECT * FROM channels WHERE channel_id = ?")
      .get(channelId) as unknown as Row | undefined;
    return row ? toRecord(row) : null;
  }

  list(): ChannelRecord[] {
    const rows = this.db.prepare("SELECT * FROM channels ORDER BY created_at, channel_id")
      .all() as unknown as Row[];
    return rows.map(toRecord);
  }

  unregister(channelId: string): boolean {
    this.db.prepare("DELETE FROM schedules WHERE channel_id = ?").run(channelId);
    this.db.prepare("DELETE FROM todos WHERE channel_id = ?").run(channelId);
    const result = this.db.prepare("DELETE FROM channels WHERE channel_id = ?").run(channelId);
    return Number(result.changes) > 0;
  }

  update(channelId: string, patch: ChannelPatch): ChannelRecord {
    const current = this.get(channelId);
    if (!current) {
      throw new RegistryError("not-found", `Channel ${channelId} is not registered`);
    }
    const model = patch.model !== undefined ? patch.model : current.model;
    const effort = patch.effort !== undefined ? patch.effort : current.effort;
    const autoApprove = patch.autoApprove ?? current.autoApprove;
    this.db.prepare("UPDATE channels SET model = ?, effort = ?, auto_approve = ? WHERE channel_id = ?")
      .run(model, effort, autoApprove ? 1 : 0, channelId);
    return this.get(channelId)!;
  }

  /** Clears the channel's session exactly like `clearSession(channelId, null)`. */
  setSessionId(channelId: string, sessionId: null): void;
  /** Stores a session together with the backend that created it. */
  setSessionId(channelId: string, sessionId: string, backendId: string): void;
  setSessionId(channelId: string, sessionId: string | null, backendId?: string): void {
    if (sessionId === null) {
      // a partial clear would leave a stale size, prompts, snooze or carried summary behind
      this.clearSession(channelId, null);
      return;
    }
    this.db.prepare("UPDATE channels SET session_id = ?, session_backend = ? WHERE channel_id = ?")
      .run(sessionId, backendId ?? null, channelId);
  }

  /**
   * Sets the channel's backend (null = the default backend). With reset, the model, effort and
   * session are cleared in the same statement: they belong to the backend being left.
   */
  setBackend(channelId: string, backend: string | null, reset: boolean): ChannelRecord {
    if (!this.get(channelId)) {
      throw new RegistryError("not-found", `Channel ${channelId} is not registered`);
    }
    const sql = reset
      ? `UPDATE channels SET backend = ?, model = NULL, effort = NULL, ${CLEARED_SESSION_SQL}, carry_summary = NULL WHERE channel_id = ?`
      : "UPDATE channels SET backend = ? WHERE channel_id = ?";
    this.db.prepare(sql).run(backend, channelId);
    return this.get(channelId)!;
  }

  /**
   * Clears the channel's session and what was recorded about it (size, recent prompts, snooze).
   * `carrySummary` is stored for the next new session: null for a plain clear, the summary for a summarizing one.
   */
  clearSession(channelId: string, carrySummary: string | null): void {
    this.db.prepare(`UPDATE channels SET ${CLEARED_SESSION_SQL}, carry_summary = ? WHERE channel_id = ?`)
      .run(carrySummary, channelId);
  }

  /**
   * A person's job started at `startedAt` (the runner calls this for people's jobs only); `humanPrompt`
   * (the person's own text, null when there is none) joins the recent prompts.
   */
  recordJobStart(channelId: string, startedAt: Date, humanPrompt: string | null): void {
    const current = this.get(channelId);
    if (!current) return;
    const prompts = humanPrompt === null ? current.recentPrompts : appendRecentPrompt(current.recentPrompts, humanPrompt);
    this.db.prepare("UPDATE channels SET last_job_at = ?, recent_prompts = ? WHERE channel_id = ?")
      .run(startedAt.toISOString(), prompts.length > 0 ? JSON.stringify(prompts) : null, channelId);
  }

  setContextTokens(channelId: string, tokens: number): void {
    this.db.prepare("UPDATE channels SET context_tokens = ? WHERE channel_id = ?").run(Math.round(tokens), channelId);
  }

  /** null lifts the snooze. */
  setSizeSnooze(channelId: string, until: Date | null): void {
    this.db.prepare("UPDATE channels SET size_snooze_until = ? WHERE channel_id = ?").run(until?.toISOString() ?? null, channelId);
  }

  setCarrySummary(channelId: string, summary: string | null): void {
    this.db.prepare("UPDATE channels SET carry_summary = ? WHERE channel_id = ?").run(summary, channelId);
  }

  find(query: string): FindResult {
    const q = query.trim();
    const byId = this.get(q);
    if (byId) return { kind: "found", record: byId };
    const name = q.toLowerCase();
    const matches = this.list().filter((r) => path.basename(r.projectPath).toLowerCase() === name);
    if (matches.length === 1) return { kind: "found", record: matches[0] };
    if (matches.length === 0) return { kind: "none" };
    return { kind: "ambiguous", candidates: matches };
  }

  addSchedule(input: AddScheduleInput): ScheduleRecord {
    if (!this.get(input.channelId)) {
      throw new RegistryError("not-found", `Channel ${input.channelId} is not registered`);
    }
    const result = this.db.prepare(
      "INSERT INTO schedules (channel_id, days, time, prompt, last_fired_on, created_at) VALUES (?, ?, ?, ?, NULL, ?)",
    ).run(input.channelId, input.days, input.time, input.prompt, new Date().toISOString());
    return this.getSchedule(Number(result.lastInsertRowid))!;
  }

  getSchedule(id: number): ScheduleRecord | null {
    const row = this.db.prepare("SELECT * FROM schedules WHERE id = ?").get(id) as unknown as ScheduleRow | undefined;
    return row ? toSchedule(row) : null;
  }

  listSchedules(): ScheduleRecord[] {
    const rows = this.db.prepare("SELECT * FROM schedules ORDER BY time, id").all() as unknown as ScheduleRow[];
    return rows.map(toSchedule);
  }

  removeSchedule(id: number): boolean {
    const result = this.db.prepare("DELETE FROM schedules WHERE id = ?").run(id);
    return Number(result.changes) > 0;
  }

  /** Adds a todo with the channel's next number (the highest one plus one). */
  addTodo(channelId: string, text: string, runAt: string | null = null): TodoRecord {
    if (!this.get(channelId)) {
      throw new RegistryError("not-found", `Channel ${channelId} is not registered`);
    }
    const result = this.db.prepare(
      "INSERT INTO todos (channel_id, number, text, created_at, run_at) " +
        "VALUES (?, (SELECT COALESCE(MAX(number), 0) + 1 FROM todos WHERE channel_id = ?), ?, ?, ?)",
    ).run(channelId, channelId, text, new Date().toISOString(), runAt);
    return this.getTodo(Number(result.lastInsertRowid))!;
  }

  getTodo(id: number): TodoRecord | null {
    const row = this.db.prepare("SELECT * FROM todos WHERE id = ?").get(id) as unknown as TodoRow | undefined;
    return row ? toTodo(row) : null;
  }

  findTodo(channelId: string, number: number): TodoRecord | null {
    const row = this.db.prepare("SELECT * FROM todos WHERE channel_id = ? AND number = ?")
      .get(channelId, number) as unknown as TodoRow | undefined;
    return row ? toTodo(row) : null;
  }

  /** One channel's todos by number, or every channel's (channels in registration order). */
  listTodos(channelId?: string): TodoRecord[] {
    const rows = channelId === undefined
      ? this.db.prepare(
        "SELECT t.* FROM todos t JOIN channels c ON c.channel_id = t.channel_id ORDER BY c.created_at, c.channel_id, t.number",
      ).all()
      : this.db.prepare("SELECT * FROM todos WHERE channel_id = ? ORDER BY number").all(channelId);
    return (rows as unknown as TodoRow[]).map(toTodo);
  }

  countTodos(channelId: string): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM todos WHERE channel_id = ?")
      .get(channelId) as unknown as { n: number | bigint };
    return Number(row.n);
  }

  removeTodo(id: number): boolean {
    const result = this.db.prepare("DELETE FROM todos WHERE id = ?").run(id);
    return Number(result.changes) > 0;
  }

  /** Sets, changes or (null) clears when the todo runs by itself; false when the todo is gone. */
  setTodoRunAt(id: number, runAt: string | null): boolean {
    const result = this.db.prepare("UPDATE todos SET run_at = ? WHERE id = ?").run(runAt, id);
    return Number(result.changes) > 0;
  }

  /** Every todo that has a run time, earliest first. */
  listTimedTodos(): TodoRecord[] {
    const rows = this.db.prepare("SELECT * FROM todos WHERE run_at IS NOT NULL ORDER BY run_at, id").all();
    return (rows as unknown as TodoRow[]).map(toTodo);
  }

  /** The message ID of the channel's pinned todo board; null when it has none. */
  getTodoBoardMessage(channelId: string): string | null {
    const row = this.db.prepare("SELECT todo_board_message_id AS id FROM channels WHERE channel_id = ?")
      .get(channelId) as unknown as { id: string | null } | undefined;
    return row?.id ?? null;
  }

  setTodoBoardMessage(channelId: string, messageId: string | null): void {
    this.db.prepare("UPDATE channels SET todo_board_message_id = ? WHERE channel_id = ?").run(messageId, channelId);
  }

  markScheduleFired(id: number, dateKey: string): void {
    this.db.prepare("UPDATE schedules SET last_fired_on = ? WHERE id = ?").run(dateKey, id);
  }

  /** A job began in the channel (one per channel). Kept until jobEnded, so a restart can tell which jobs it cut off. */
  jobStarted(channelId: string): void {
    this.db.prepare("INSERT OR REPLACE INTO running_jobs (channel_id, status_message_id, started_at) VALUES (?, NULL, ?)")
      .run(channelId, new Date().toISOString());
  }

  setJobStatusMessage(channelId: string, messageId: string): void {
    this.db.prepare("UPDATE running_jobs SET status_message_id = ? WHERE channel_id = ?").run(messageId, channelId);
  }

  jobEnded(channelId: string): void {
    this.db.prepare("DELETE FROM running_jobs WHERE channel_id = ?").run(channelId);
  }

  /**
   * Returns the jobs a previous process left running (crash, watchdog exit, kill) and forgets them.
   * Call once at startup, before any job can start.
   */
  takeInterruptedJobs(): InterruptedJob[] {
    const rows = this.db.prepare("SELECT channel_id, status_message_id FROM running_jobs")
      .all() as unknown as { channel_id: string; status_message_id: string | null }[];
    this.db.exec("DELETE FROM running_jobs");
    return rows.map((r) => ({ channelId: r.channel_id, statusMessageId: r.status_message_id }));
  }

  close(): void {
    this.db.close();
  }
}
