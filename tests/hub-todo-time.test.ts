// tests/hub-todo-time.test.ts
import { assertEquals } from "jsr:@std/assert@1";
import { formatRunAt, parseRunAt, todoTiming } from "../hub/todo-time.ts";

const HOUR = 60 * 60 * 1000;

function local(y: number, mo: number, d: number, h: number, mi: number): Date {
  return new Date(y, mo - 1, d, h, mi);
}

const NOW = local(2026, 12, 28, 10, 0);

Deno.test("a full date and time is taken as local time", () => {
  assertEquals(parseRunAt("2026-12-30 09:00", NOW), { ok: true, at: local(2026, 12, 30, 9, 0) });
  assertEquals(parseRunAt("  2026-12-30 9:05 ", NOW), { ok: true, at: local(2026, 12, 30, 9, 5) });
});

Deno.test("a bare time means today, or tomorrow when it has passed", () => {
  assertEquals(parseRunAt("11:30", NOW), { ok: true, at: local(2026, 12, 28, 11, 30) });
  assertEquals(parseRunAt("09:00", NOW), { ok: true, at: local(2026, 12, 29, 9, 0) });
  assertEquals(parseRunAt("10:00", NOW), { ok: true, at: local(2026, 12, 29, 10, 0) });
  assertEquals(parseRunAt("00:00", NOW), { ok: true, at: local(2026, 12, 29, 0, 0) });
});

Deno.test("a past or present full date is refused", () => {
  assertEquals(parseRunAt("2026-12-28 09:59", NOW), { ok: false, reason: "past" });
  assertEquals(parseRunAt("2026-12-28 10:00", NOW), { ok: false, reason: "past" });
  assertEquals(parseRunAt("2025-01-01 09:00", NOW), { ok: false, reason: "past" });
});

Deno.test("text that is not a time is refused, also dates that do not exist", () => {
  for (const bad of ["", "tomorrow", "25:00", "09:60", "2026-02-30 09:00", "2026-12-30 24:00", "2026-13-01 09:00", "2026-12-30"]) {
    assertEquals(parseRunAt(bad, NOW), { ok: false, reason: "format" }, bad);
  }
});

Deno.test("the shown time is local month, day and time", () => {
  assertEquals(formatRunAt(local(2026, 12, 30, 9, 5).toISOString()), "12-30 09:05");
});

Deno.test("a todo waits, is due, or is missed by the catch-up window", () => {
  const runAt = local(2026, 12, 28, 10, 0).toISOString();
  assertEquals(todoTiming(null, NOW, 2 * HOUR), "none");
  assertEquals(todoTiming(runAt, local(2026, 12, 28, 9, 59), 2 * HOUR), "wait");
  assertEquals(todoTiming(runAt, NOW, 2 * HOUR), "due");
  assertEquals(todoTiming(runAt, local(2026, 12, 28, 12, 0), 2 * HOUR), "due");
  assertEquals(todoTiming(runAt, local(2026, 12, 28, 12, 1), 2 * HOUR), "missed");
});
