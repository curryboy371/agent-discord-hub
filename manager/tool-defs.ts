// manager/tool-defs.ts
// The manager channel's tools as data, shared by every backend: a backend either wraps them in its
// own in-process server or reaches them over local HTTP (manager/mcp-http.ts).
import { z } from "zod";
import type { AgentBackend } from "../backends/types.ts";
import {
  type ActionResult,
  addSchedule,
  dispatchTask,
  listChannels,
  listSchedules,
  type ManagerContext,
  registerChannel,
  removeSchedule,
  setChannelConfig,
  stopChannel,
  unregisterChannel,
} from "./actions.ts";

export const MANAGER_SERVER_NAME = "bot-manager";

export interface ManagerToolDef {
  name: string;
  description: string;
  /** zod raw shape of the arguments (an empty object for no arguments). */
  inputSchema: z.ZodRawShape;
  /** `args` has been validated against `inputSchema` by the MCP server before this is called. */
  handler(ctx: ManagerContext, args: Record<string, unknown>): Promise<ActionResult>;
}

function define<S extends z.ZodRawShape>(
  name: string,
  description: string,
  inputSchema: S,
  handler: (ctx: ManagerContext, args: z.infer<z.ZodObject<S>>) => ActionResult | Promise<ActionResult>,
): ManagerToolDef {
  return {
    name,
    description,
    inputSchema,
    handler: (ctx, args) => Promise.resolve(handler(ctx, args as z.infer<z.ZodObject<S>>)),
  };
}

/** MCP tool result for an action result. */
export function toToolResult(result: ActionResult): { content: { type: "text"; text: string }[]; isError?: true } {
  return {
    content: [{ type: "text" as const, text: result.text }],
    ...(result.ok ? {} : { isError: true as const }),
  };
}

const channelArg = z.string().describe("Channel ID, or the project folder name (e.g. app-a)");

/** The manager tools. Argument descriptions name the enabled backends and their values. */
export function managerToolDefs(backends: readonly AgentBackend[]): ManagerToolDef[] {
  return [
    define(
      "list_channels",
      "List registered Discord channels with folder, role, backend, model, effort, auto-approve and run state.",
      {},
      (ctx) => listChannels(ctx),
    ),
    define(
      "set_channel_config",
      "Change a channel's backend, model or effort (auto-approve is human-only). Changing to a different backend clears the channel's model, effort and session. Use \"default\" to clear a value.",
      {
        channel: channelArg,
        backend: z.string().optional().describe(`${backends.map((b) => b.id).join(" | ")} | default`),
        model: z.string().optional().describe(`${backends.map((b) => `${b.id}: ${b.modelHint}`).join("; ")}; or default`),
        effort: z.string().optional().describe(
          `${backends.map((b) => `${b.id}: ${b.effortLevels.join(" | ")}`).join("; ")}; or default`,
        ),
      },
      (ctx, args) => setChannelConfig(ctx, args),
    ),
    define(
      "dispatch_task",
      "Send a task to another channel; it runs there with that channel's settings and posts results there.",
      {
        channel: channelArg,
        prompt: z.string().describe("The full instruction for that channel's agent"),
      },
      (ctx, args) => dispatchTask(ctx, args),
    ),
    define(
      "stop_channel",
      "Stop the running job in a channel and drop its queued job.",
      { channel: channelArg },
      (ctx, args) => stopChannel(ctx, args),
    ),
    define(
      "register_channel",
      "Register a Discord channel as a project channel for a folder (absolute path, one channel per folder). Manager channels cannot be created here.",
      {
        channel_id: z.string(),
        project_path: z.string().describe("Absolute folder path under BASE_PROJECT_DIR"),
      },
      (ctx, args) => registerChannel(ctx, args),
    ),
    define(
      "add_schedule",
      "Run a prompt in a channel on a recurring schedule (bot host local time). The users are pinged when it starts.",
      {
        channel: channelArg,
        time: z.string().describe("24-hour HH:MM, e.g. 08:30"),
        days: z.string().optional().describe("weekdays (default) | daily | weekends | comma list like mon,wed,fri"),
        prompt: z.string().describe("The full instruction to run in that channel each time"),
      },
      (ctx, args) => addSchedule(ctx, args),
    ),
    define(
      "list_schedules",
      "List recurring schedules with their channel, time, last run and prompt.",
      {},
      (ctx) => listSchedules(ctx),
    ),
    define(
      "remove_schedule",
      "Delete a recurring schedule by its id (from list_schedules).",
      { id: z.number().int().describe("Schedule id, e.g. 3 for #3") },
      (ctx, args) => removeSchedule(ctx, args),
    ),
    define(
      "unregister_channel",
      "Unregister a channel (the manager cannot unregister itself).",
      { channel: channelArg },
      (ctx, args) => unregisterChannel(ctx, args),
    ),
  ];
}
