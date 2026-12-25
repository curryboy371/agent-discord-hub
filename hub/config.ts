// hub/config.ts
import * as path from "https://deno.land/std@0.208.0/path/mod.ts";
import { ConfigError } from "../backends/errors.ts";
import type { BackendDefinition } from "../backends/types.ts";
import { DEFAULT_ASK_TOKENS, DEFAULT_SNOOZE_HOURS, type SessionHygieneSettings } from "./session-hygiene.ts";

export { ConfigError };

export interface HubConfig {
  discordToken: string;
  applicationId: string;
  guildId: string;
  allowedUserIds: ReadonlySet<string>;
  agentBotIds: ReadonlySet<string>;
  baseProjectDir: string;
  /** Enabled backend IDs, in BACKENDS order. */
  backends: readonly string[];
  defaultBackend: string;
  /** What each enabled backend read from the env (its definition's readSettings), by backend ID. */
  backendSettings: Readonly<Record<string, unknown>>;
  /** null = no timeout */
  queryTimeoutMs: number | null;
  registryDbPath: string;
  /** SESSION_ASK_TOKENS, SESSION_ASK_SNOOZE_HOURS, SESSION_TOPIC_CHECK. */
  sessionHygiene: SessionHygieneSettings;
}

const REQUIRED_KEYS = [
  "DISCORD_TOKEN",
  "APPLICATION_ID",
  "DISCORD_GUILD_ID",
  "ALLOWED_USER_IDS",
  "BASE_PROJECT_DIR",
] as const;

const DEFAULT_TIMEOUT_MINUTES = 10;
/** A SESSION_ASK_TOKENS below this is under a new session's own size, so the size question comes every time. */
const LOW_ASK_TOKENS = 10_000;
/** SESSION_ASK_SNOOZE_HOURS above this (one year) would make the snooze date unreadable. */
const MAX_SNOOZE_HOURS = 8760;

function parseIdList(raw: string | undefined): Set<string> {
  return new Set((raw ?? "").split(",").map((s) => s.trim()).filter((s) => s.length > 0));
}

/** `definitions` are the backends this version can build; the first one runs an install without BACKENDS. */
export function loadHubConfig(
  env: Record<string, string | undefined>,
  definitions: readonly BackendDefinition[],
  log: Pick<Console, "warn"> = console,
): HubConfig {
  const value = (key: string): string | undefined => env[key]?.trim() || undefined;

  const missing = REQUIRED_KEYS.filter((key) => !value(key));
  if (missing.length > 0) {
    throw new ConfigError(`Missing required env: ${missing.join(", ")}`);
  }

  const allowedUserIds = parseIdList(value("ALLOWED_USER_IDS"));
  if (allowedUserIds.size === 0) {
    throw new ConfigError("ALLOWED_USER_IDS must list at least one user ID");
  }

  const baseRaw = value("BASE_PROJECT_DIR")!;
  if (!path.isAbsolute(baseRaw)) {
    throw new ConfigError(`BASE_PROJECT_DIR must be an absolute path: ${baseRaw}`);
  }

  const knownBackendIds = definitions.map((d) => d.id);
  const backends = [...parseIdList(value("BACKENDS") ?? knownBackendIds[0])];
  if (backends.length === 0) {
    throw new ConfigError("BACKENDS must list at least one backend");
  }
  const unknownBackends = backends.filter((id) => !knownBackendIds.includes(id));
  if (unknownBackends.length > 0) {
    throw new ConfigError(`Unknown backend in BACKENDS: ${unknownBackends.join(", ")} (known: ${knownBackendIds.join(", ")})`);
  }
  const defaultBackend = value("DEFAULT_BACKEND") ?? backends[0];
  if (!backends.includes(defaultBackend)) {
    throw new ConfigError(`DEFAULT_BACKEND must be one of BACKENDS: ${defaultBackend}`);
  }

  const backendSettings: Record<string, unknown> = {};
  for (const definition of definitions) {
    if (backends.includes(definition.id)) backendSettings[definition.id] = definition.readSettings(env);
  }

  let queryTimeoutMs: number | null = DEFAULT_TIMEOUT_MINUTES * 60_000;
  const timeoutRaw = value("QUERY_TIMEOUT_MINUTES");
  if (timeoutRaw) {
    const minutes = Number(timeoutRaw);
    if (!Number.isFinite(minutes) || minutes < 0) {
      throw new ConfigError(`Invalid QUERY_TIMEOUT_MINUTES: ${timeoutRaw}`);
    }
    queryTimeoutMs = minutes === 0 ? null : minutes * 60_000;
  }

  let askTokens = DEFAULT_ASK_TOKENS;
  const askRaw = value("SESSION_ASK_TOKENS");
  if (askRaw) {
    if (!/^\d+$/.test(askRaw)) {
      throw new ConfigError(`Invalid SESSION_ASK_TOKENS: ${askRaw} (use a whole number of tokens, 0 = off)`);
    }
    askTokens = Number(askRaw);
    if (askTokens > 0 && askTokens < LOW_ASK_TOKENS) {
      log.warn(
        `SESSION_ASK_TOKENS=${askTokens} is below a new session's own size: the size question will be asked on every message ` +
          "outside its snooze, even right after a clear",
      );
    }
  }
  let snoozeHours = DEFAULT_SNOOZE_HOURS;
  const snoozeRaw = value("SESSION_ASK_SNOOZE_HOURS");
  if (snoozeRaw) {
    snoozeHours = Number(snoozeRaw);
    if (!Number.isFinite(snoozeHours) || snoozeHours < 0 || snoozeHours > MAX_SNOOZE_HOURS) {
      throw new ConfigError(`Invalid SESSION_ASK_SNOOZE_HOURS: ${snoozeRaw} (use 0 to ${MAX_SNOOZE_HOURS} hours)`);
    }
  }
  const topicRaw = value("SESSION_TOPIC_CHECK")?.toLowerCase() ?? "on";
  if (topicRaw !== "on" && topicRaw !== "off") {
    throw new ConfigError(`Invalid SESSION_TOPIC_CHECK: ${value("SESSION_TOPIC_CHECK")} (use on or off)`);
  }

  return {
    discordToken: value("DISCORD_TOKEN")!,
    applicationId: value("APPLICATION_ID")!,
    guildId: value("DISCORD_GUILD_ID")!,
    allowedUserIds,
    agentBotIds: parseIdList(value("AGENT_BOT_IDS")),
    baseProjectDir: path.resolve(baseRaw),
    backends,
    defaultBackend,
    backendSettings,
    queryTimeoutMs,
    registryDbPath: value("REGISTRY_DB_PATH") ?? ".bot-data/registry.db",
    sessionHygiene: { askTokens, snoozeHours, topicCheck: topicRaw === "on" },
  };
}
