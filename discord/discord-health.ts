// discord/discord-health.ts
// Detects a dead connection to Discord. After a network change (VPN, Wi-Fi switch,
// sleep/resume) the kept-alive connection can stay "established" while every request times out,
// and new requests keep reusing it. A periodic probe through the same REST client notices that.
import { DiscordAPIError, HTTPError, RateLimitError } from "discord.js";

export interface DiscordHealthOptions {
  /** One request through the bot's own REST client (same connection pool as real traffic). */
  probe: () => Promise<unknown>;
  /** Called once after `maxFailures` probes in a row could not reach Discord. */
  onDead: (lastError: unknown) => void;
  intervalMs: number;
  maxFailures: number;
}

/** Discord answered (even with an error status), so the connection works. */
function isDiscordResponse(err: unknown): boolean {
  return err instanceof DiscordAPIError || err instanceof HTTPError || err instanceof RateLimitError;
}

/** Starts probing; returns a function that stops it. */
export function startDiscordHealthCheck(opts: DiscordHealthOptions): () => void {
  let failures = 0;
  let running = false;
  const timer = setInterval(async () => {
    if (running) return; // a probe can take up to the REST timeout
    running = true;
    try {
      await opts.probe();
      failures = 0;
    } catch (err) {
      if (isDiscordResponse(err)) {
        failures = 0;
      } else {
        failures++;
        console.warn(`[health] Discord unreachable (${failures}/${opts.maxFailures}):`, err instanceof Error ? err.message : err);
        if (failures >= opts.maxFailures) {
          clearInterval(timer);
          opts.onDead(err);
        }
      }
    } finally {
      running = false;
    }
  }, opts.intervalMs);
  return () => clearInterval(timer);
}
