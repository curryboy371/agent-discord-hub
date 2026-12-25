// Recurring per-channel jobs ("every weekday at 08:30, run this prompt in that channel").
// Times are the bot process's local time (TZ of the host).

export interface ScheduleRecord {
  id: number;
  channelId: string;
  /** Normalized day list, e.g. "mon,tue,wed,thu,fri". */
  days: string;
  /** "HH:MM", 24-hour. */
  time: string;
  prompt: string;
  /** Local date (YYYY-MM-DD) of the last run, so a day never runs twice. */
  lastFiredOn: string | null;
  createdAt: string;
}

const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
const FULL_DAY_NAMES = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const WEEKDAYS = [1, 2, 3, 4, 5];
const DAY_ALIASES: Record<string, number[]> = {
  daily: [0, 1, 2, 3, 4, 5, 6],
  everyday: [0, 1, 2, 3, 4, 5, 6],
  weekdays: WEEKDAYS,
  weekends: [0, 6],
};

/** Accepts "weekdays", "daily", "weekends" or a comma list like "mon,wed,fri". Returns null when invalid. */
export function parseDays(input: string): string | null {
  const days = new Set<number>();
  for (const raw of input.toLowerCase().split(",")) {
    const token = raw.trim();
    if (!token) continue;
    const alias = DAY_ALIASES[token];
    if (alias) {
      alias.forEach((d) => days.add(d));
      continue;
    }
    const index = DAY_NAMES.findIndex((name, i) => token === name || token === FULL_DAY_NAMES[i]);
    if (index < 0) return null;
    days.add(index);
  }
  if (days.size === 0) return null;
  return [...days].sort((a, b) => a - b).map((d) => DAY_NAMES[d]).join(",");
}

function dayIndexes(days: string): number[] {
  return days.split(",").map((d) => DAY_NAMES.indexOf(d as typeof DAY_NAMES[number])).filter((d) => d >= 0);
}

/** Human-readable (Korean) form of a normalized day list. */
export function describeDays(days: string): string {
  const set = dayIndexes(days);
  const key = set.join(",");
  if (key === "0,1,2,3,4,5,6") return "매일";
  if (key === WEEKDAYS.join(",")) return "평일";
  if (key === "0,6") return "주말";
  const korean = ["일", "월", "화", "수", "목", "금", "토"];
  return set.map((d) => korean[d]).join("·");
}

/** Accepts "8:30" or "08:30". Returns normalized "HH:MM" or null. */
export function parseTime(input: string): string | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(input.trim());
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour > 23 || minute > 59) return null;
  return `${String(hour).padStart(2, "0")}:${m[2]}`;
}

export function localDateKey(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * True when today's slot has passed by at most catchUpMs and has not run yet.
 * The catch-up window lets a run happen after the PC wakes up late, without
 * firing a stale run hours later. A schedule created after today's slot waits for the next day.
 */
export function isDue(s: ScheduleRecord, now: Date, catchUpMs: number): boolean {
  if (!dayIndexes(s.days).includes(now.getDay())) return false;
  const [hour, minute] = s.time.split(":").map(Number);
  const slot = new Date(now);
  slot.setHours(hour, minute, 0, 0);
  const late = now.getTime() - slot.getTime();
  if (late < 0 || late > catchUpMs) return false;
  if (s.lastFiredOn === localDateKey(now)) return false;
  return new Date(s.createdAt).getTime() <= slot.getTime();
}

/** Dates (YYYY-MM-DD) from a holidays file: one per line, `#` starts a comment. */
export function parseHolidays(text: string): Set<string> {
  const dates = new Set<string>();
  for (const line of text.split("\n")) {
    const value = line.split("#")[0].trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) dates.add(value);
  }
  return dates;
}

export interface SchedulerDeps {
  list(): ScheduleRecord[];
  markFired(id: number, dateKey: string): void;
  fire(s: ScheduleRecord): Promise<void>;
  /** True when the schedule must stay silent on that local date (no ping, no run). */
  isHoliday?(s: ScheduleRecord, dateKey: string): boolean;
  intervalMs?: number;
  catchUpMs?: number;
  now?: () => Date;
}

export const DEFAULT_CATCH_UP_MS = 2 * 60 * 60 * 1000;

/** Checks schedules now and then every intervalMs. Returns a stop function. */
export function startScheduler(deps: SchedulerDeps): () => void {
  const now = deps.now ?? (() => new Date());
  const catchUpMs = deps.catchUpMs ?? DEFAULT_CATCH_UP_MS;
  const tick = () => {
    // an exception thrown from a timer callback would take the whole bot (and every running job) down
    try {
      const at = now();
      for (const s of deps.list()) {
        if (!isDue(s, at, catchUpMs)) continue;
        // not marked as fired: taking the date out of the holidays file within the catch-up window still runs it
        if (deps.isHoliday?.(s, localDateKey(at))) continue;
        // mark first: a failed fire is reported, not retried every tick
        deps.markFired(s.id, localDateKey(at));
        deps.fire(s).catch((err) => console.error(`[schedule] #${s.id} failed:`, err));
      }
    } catch (err) {
      console.error("[schedule] check failed:", err);
    }
  };
  tick();
  const timer = setInterval(tick, deps.intervalMs ?? 30_000);
  return () => clearInterval(timer);
}
