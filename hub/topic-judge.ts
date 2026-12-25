// hub/topic-judge.ts
// The subject judge: one short job through the channel's own backend, with no session and
// nothing saved, that tells whether a new message is on the same subject as the channel's recent ones.
// Every failure counts as "same": the bot then does not ask and the job runs as without this feature.
import * as path from "https://deno.land/std@0.208.0/path/mod.ts";
import type { AgentBackend } from "../backends/types.ts";
import { buildJudgePrompt, JUDGE_TIMEOUT_MS, parseJudgeAnswer, type TopicVerdict } from "./session-hygiene.ts";

export interface JudgeInput {
  channelId: string;
  /** The channel's recent prompts of people, oldest first. */
  recentPrompts: readonly string[];
  /** The new message. */
  message: string;
}

export interface JudgeOptions {
  /** The judge's working folder (absolute); created when missing. */
  workDir: string;
  /** Default JUDGE_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Aborts the judge's run when the check it belongs to is cancelled (`/stop`). */
  signal?: AbortSignal;
  log?: Pick<Console, "log" | "warn">;
  /** Creates the working folder (recursive); default Deno.mkdir. Injectable for tests. */
  mkdir?: (dir: string) => Promise<unknown>;
}

/**
 * The judge's working folder: `<cache folder>/agent-discord-hub/judge`, where the cache folder is
 * XDG_CACHE_HOME when set (absolute), else `$HOME/.cache` (USERPROFILE on Windows). Outside the bot's
 * checkout, so neither a project's instructions nor the bot repository's AGENTS.md are loaded.
 */
export function judgeWorkDir(env: Record<string, string | undefined>): string {
  const xdg = env.XDG_CACHE_HOME;
  if (xdg && path.isAbsolute(xdg)) return path.join(xdg, "agent-discord-hub", "judge");
  const home = env.HOME || env.USERPROFILE;
  if (!home) throw new Error("cannot place the subject judge's folder: set HOME or XDG_CACHE_HOME");
  return path.join(home, ".cache", "agent-discord-hub", "judge");
}

/** A backend may key state by channel ID; the judge's run must not overwrite the channel's own. */
function judgeChannelId(channelId: string): string {
  return `${channelId}:judge`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

/** Runs the judge on `backend`: its cheapest model, its lowest effort level, every permission denied. */
export async function judgeTopic(backend: AgentBackend, input: JudgeInput, opts: JudgeOptions): Promise<TopicVerdict> {
  const log = opts.log ?? console;
  const timeoutMs = opts.timeoutMs ?? JUDGE_TIMEOUT_MS;
  const prompt = buildJudgePrompt(input.recentPrompts, input.message);
  const controller = new AbortController();
  const effort = backend.effortLevels[0];
  let text = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onCancel = () => controller.abort();
  opts.signal?.addEventListener("abort", onCancel, { once: true });
  try {
    if (opts.signal?.aborted) throw new Error("the judge was cancelled");
    await (opts.mkdir ?? ((dir: string) => Deno.mkdir(dir, { recursive: true })))(opts.workDir);
    // cancelled while the folder was being created: the backend is not run with an aborted controller
    if (opts.signal?.aborted) throw new Error("the judge was cancelled");
    const run = backend.run({
      channelId: judgeChannelId(input.channelId),
      workDir: opts.workDir,
      prompt,
      controller,
      ...(backend.cheapModel && { model: backend.cheapModel }),
      ...(effort && { effort }),
      timeoutMs,
      onSessionId: () => {},
      onMessages: (messages) => {
        for (const m of messages) if (m.type === "text") text += `${m.content}\n`;
      },
      onQuestion: () => Promise.resolve({}),
      onPermissionRequest: () => Promise.resolve(false),
    });
    // the run may settle after the time limit; its result no longer matters then
    run.catch(() => {});
    const limit = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // rejected before the abort, so the reason given is the time limit
        reject(new Error(`the judge did not answer within ${timeoutMs / 1000}s`));
        controller.abort();
      }, timeoutMs);
      // a cancelled check does not wait for a backend that is slow to end
      controller.signal.addEventListener("abort", () => reject(new Error("the judge was stopped")), { once: true });
    });
    await Promise.race([run, limit]);
    if (controller.signal.aborted) throw new Error("the judge was stopped");
  } catch (err) {
    if (opts.signal?.aborted) log.warn(`[judge] ${input.channelId} cancelled; treating the message as the same subject`);
    else log.warn(`[judge] ${input.channelId} failed; treating the message as the same subject: ${errorMessage(err)}`);
    return "same";
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onCancel);
  }
  const verdict = parseJudgeAnswer(text);
  log.log(
    `[judge] ${input.channelId} backend=${backend.id} model=${backend.cheapModel ?? "(default)"} prompt=${JSON.stringify(prompt)} ` +
      `answer=${JSON.stringify(text.trim().slice(0, 200))} verdict=${verdict}`,
  );
  return verdict;
}

/**
 * The judge as the bot uses it. Its folder is worked out on the first run, not when the bot starts: an
 * install with the subject check off never needs it, and a missing HOME then fails only the judge (counted
 * as "same", so the job runs) instead of the bot's start.
 */
export function botJudge(
  env: Record<string, string | undefined>,
  opts: Omit<JudgeOptions, "workDir" | "signal"> = {},
): (backend: AgentBackend, input: JudgeInput, signal: AbortSignal) => Promise<TopicVerdict> {
  let workDir: string | undefined;
  return (backend, input, signal) => {
    try {
      workDir ??= judgeWorkDir(env);
    } catch (err) {
      (opts.log ?? console).warn(`[judge] ${input.channelId} cannot run; treating the message as the same subject: ${errorMessage(err)}`);
      return Promise.resolve("same");
    }
    return judgeTopic(backend, input, { ...opts, workDir, signal });
  };
}
