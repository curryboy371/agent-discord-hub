// hub/todo-time.ts
// Run times of todos: reading what a person types, showing a stored time, and deciding whether a todo
// is waiting, due or missed. Times are the bot host's local time; stored as ISO text.
import { parseTime } from "./schedule.ts";

export type ParsedRunAt = { ok: true; at: Date } | { ok: false; reason: "format" | "past" };

const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})$/;
const FORMAT_ERROR: ParsedRunAt = { ok: false, reason: "format" };

/** "YYYY-MM-DD HH:MM", or "HH:MM" (today; tomorrow when already past). A time not after `now` is refused. */
export function parseRunAt(input: string, now: Date): ParsedRunAt {
  const text = input.trim();
  const full = DATE_TIME.exec(text);
  let at: Date;
  if (full) {
    const [year, month, day, hour, minute] = full.slice(1).map(Number);
    if (hour > 23 || minute > 59) return FORMAT_ERROR;
    at = new Date(year, month - 1, day, hour, minute, 0, 0);
    // a date that does not exist (02-30) would roll over to the next month
    if (at.getFullYear() !== year || at.getMonth() !== month - 1 || at.getDate() !== day) return FORMAT_ERROR;
  } else {
    const time = parseTime(text);
    if (!time) return FORMAT_ERROR;
    const [hour, minute] = time.split(":").map(Number);
    at = new Date(now);
    at.setHours(hour, minute, 0, 0);
    if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
  }
  if (at.getTime() <= now.getTime()) return { ok: false, reason: "past" };
  return { ok: true, at };
}

/** A stored time as local "MM-DD HH:MM". */
export function formatRunAt(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export type TodoTiming = "none" | "wait" | "due" | "missed";

/** none: no time. wait: not yet. due: the time came, at most `catchUpMs` ago. missed: later than that. */
export function todoTiming(runAt: string | null, now: Date, catchUpMs: number): TodoTiming {
  if (!runAt) return "none";
  const late = now.getTime() - new Date(runAt).getTime();
  if (late < 0) return "wait";
  return late <= catchUpMs ? "due" : "missed";
}
