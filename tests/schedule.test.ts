import { assertEquals } from "jsr:@std/assert@1";
import { createClaudeBackend } from "../backends/claude/backend.ts";
import { BackendRegistry } from "../backends/registry.ts";
import { ChannelRegistry } from "../registry/store.ts";
import { addSchedule, listSchedules, type ManagerContext, removeSchedule } from "../manager/actions.ts";
import {
  describeDays,
  isDue,
  localDateKey,
  parseDays,
  parseHolidays,
  parseTime,
  type ScheduleRecord,
  startScheduler,
} from "../hub/schedule.ts";

const HOUR = 60 * 60 * 1000;

// 2026-12-21 is a Monday, 2026-12-26 a Saturday (local time).
function at(y: number, mo: number, d: number, h: number, mi: number): Date {
  return new Date(y, mo - 1, d, h, mi);
}

function schedule(over: Partial<ScheduleRecord> = {}): ScheduleRecord {
  return {
    id: 1,
    channelId: "c1",
    days: "mon,tue,wed,thu,fri",
    time: "08:30",
    prompt: "p",
    lastFiredOn: null,
    createdAt: at(2026, 12, 1, 0, 0).toISOString(),
    ...over,
  };
}

Deno.test("parseDays normalizes aliases and lists", () => {
  assertEquals(parseDays("weekdays"), "mon,tue,wed,thu,fri");
  assertEquals(parseDays("daily"), "sun,mon,tue,wed,thu,fri,sat");
  assertEquals(parseDays("Fri, mon ,Wednesday"), "mon,wed,fri");
  assertEquals(parseDays("weekends,mon"), "sun,mon,sat");
  assertEquals(parseDays("funday"), null);
  assertEquals(parseDays(" , "), null);
  assertEquals(describeDays("mon,tue,wed,thu,fri"), "평일");
  assertEquals(describeDays("mon,wed"), "월·수");
});

Deno.test("parseTime accepts H:MM and HH:MM only", () => {
  assertEquals(parseTime("8:30"), "08:30");
  assertEquals(parseTime("23:59"), "23:59");
  assertEquals(parseTime("24:00"), null);
  assertEquals(parseTime("8:5"), null);
  assertEquals(parseTime("0830"), null);
});

Deno.test("isDue fires within the catch-up window on a matching day, once", () => {
  const s = schedule();
  assertEquals(isDue(s, at(2026, 12, 21, 8, 29), 2 * HOUR), false); // before
  assertEquals(isDue(s, at(2026, 12, 21, 8, 30), 2 * HOUR), true); // on time
  assertEquals(isDue(s, at(2026, 12, 21, 10, 30), 2 * HOUR), true); // PC woke up late
  assertEquals(isDue(s, at(2026, 12, 21, 10, 31), 2 * HOUR), false); // too stale
  assertEquals(isDue(s, at(2026, 12, 26, 8, 30), 2 * HOUR), false); // Saturday
  assertEquals(isDue({ ...s, lastFiredOn: "2026-12-21" }, at(2026, 12, 21, 9, 0), 2 * HOUR), false);
  assertEquals(isDue({ ...s, lastFiredOn: "2026-12-18" }, at(2026, 12, 21, 9, 0), 2 * HOUR), true);
});

Deno.test("isDue skips today's slot when the schedule was created after it", () => {
  const s = schedule({ createdAt: at(2026, 12, 21, 9, 0).toISOString() });
  assertEquals(isDue(s, at(2026, 12, 21, 9, 1), 2 * HOUR), false);
  assertEquals(isDue(s, at(2026, 12, 22, 8, 30), 2 * HOUR), true);
});

Deno.test("startScheduler fires a due schedule once and marks it first", async () => {
  let s = schedule();
  const fired: number[] = [];
  const stop = startScheduler({
    list: () => [s],
    markFired: (_id, key) => (s = { ...s, lastFiredOn: key }),
    fire: (rec) => {
      fired.push(rec.id);
      return Promise.resolve();
    },
    intervalMs: 5,
    now: () => at(2026, 12, 21, 8, 31),
  });
  await new Promise((r) => setTimeout(r, 30));
  stop();
  assertEquals(fired, [1]);
  assertEquals(s.lastFiredOn, localDateKey(at(2026, 12, 21, 8, 31)));
});

Deno.test("parseHolidays reads one date per line and ignores comments", () => {
  const dates = parseHolidays("# 쉬는 날\n2026-12-25  # 크리스마스\n\n  2027-01-01\nnot a date\n2027-1-2\n");
  assertEquals([...dates], ["2026-12-25", "2027-01-01"]);
});

Deno.test("scheduler skips a holiday without marking the schedule as run", async () => {
  let s = schedule();
  const fired: number[] = [];
  const asked: string[] = [];
  const stop = startScheduler({
    list: () => [s],
    markFired: (_id, key) => (s = { ...s, lastFiredOn: key }),
    fire: (rec) => {
      fired.push(rec.id);
      return Promise.resolve();
    },
    isHoliday: (rec, dateKey) => {
      asked.push(`${rec.id}:${dateKey}`);
      return true;
    },
    intervalMs: 5,
    now: () => at(2026, 12, 21, 8, 31),
  });
  await new Promise((r) => setTimeout(r, 30));
  stop();
  assertEquals(fired, []);
  assertEquals(s.lastFiredOn, null);
  assertEquals(asked[0], "1:2026-12-21");
});

Deno.test("manager schedule actions validate input and unregister removes schedules", () => {
  const root = Deno.makeTempDirSync({ prefix: "schedule-test-" });
  Deno.mkdirSync(`${root}/todo`);
  const registry = new ChannelRegistry(":memory:", root);
  registry.register({ channelId: "m", guildId: "g", projectPath: root, role: "manager" });
  registry.register({ channelId: "c1", guildId: "g", projectPath: `${root}/todo`, role: "project" });
  const ctx: ManagerContext = {
    registry,
    backends: new BackendRegistry([createClaudeBackend()], "claude"),
    runner: { submit: () => "started", stop: () => false, status: () => ({ state: "idle", queued: false }) },
    announce: () => Promise.resolve(),
    managerChannelId: "m",
    guildId: "g",
  };

  assertEquals(addSchedule(ctx, { channel: "todo", time: "25:00", prompt: "x" }).ok, false);
  assertEquals(addSchedule(ctx, { channel: "todo", time: "8:30", days: "someday", prompt: "x" }).ok, false);
  assertEquals(addSchedule(ctx, { channel: "m", time: "8:30", prompt: "x" }).ok, false);
  assertEquals(addSchedule(ctx, { channel: "todo", time: "8:30", prompt: "  " }).ok, false);

  const added = addSchedule(ctx, { channel: "todo", time: "8:30", prompt: "오늘 할 일" });
  assertEquals(added.ok, true);
  const [rec] = registry.listSchedules();
  assertEquals([rec.channelId, rec.days, rec.time], ["c1", "mon,tue,wed,thu,fri", "08:30"]);
  assertEquals(listSchedules(ctx).text.includes(`#${rec.id} | c1`), true);

  assertEquals(removeSchedule(ctx, { id: 999 }).ok, false);
  addSchedule(ctx, { channel: "todo", time: "18:00", prompt: "y" });
  registry.unregister("c1");
  assertEquals(registry.listSchedules().length, 0);
  registry.close();
});
