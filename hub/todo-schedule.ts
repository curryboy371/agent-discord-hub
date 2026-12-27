// hub/todo-schedule.ts
// Runs todos at their time: a 30 s ticker that takes the time off a due or missed todo first (so it never
// fires twice), then fires it or reports it missed; and the Korean lines the channel gets about it.
import type { TodoRecord } from "../registry/store.ts";
import { DEFAULT_CATCH_UP_MS } from "./schedule.ts";
import { formatRunAt, todoTiming } from "./todo-time.ts";
import type { RunTodoResult } from "./todos.ts";

export interface TodoSchedulerDeps {
  /** Every todo that has a run time. */
  list(): TodoRecord[];
  /** Takes the time off the todo; called before `fire` or `missed`. */
  clearRunAt(todo: TodoRecord): Promise<void>;
  fire(todo: TodoRecord): Promise<void>;
  missed(todo: TodoRecord): Promise<void>;
  intervalMs?: number;
  catchUpMs?: number;
  now?: () => Date;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Checks the todos now and then every intervalMs. Returns a stop function. */
export function startTodoScheduler(deps: TodoSchedulerDeps): () => void {
  const now = deps.now ?? (() => new Date());
  const catchUpMs = deps.catchUpMs ?? DEFAULT_CATCH_UP_MS;
  const inFlight = new Set<number>();
  const handle = async (todo: TodoRecord, timing: "due" | "missed"): Promise<void> => {
    try {
      // the time goes first: a failed fire is reported, not retried every tick
      await deps.clearRunAt(todo);
      await (timing === "due" ? deps.fire(todo) : deps.missed(todo));
    } catch (err) {
      console.error(`[todo-schedule] todo ${todo.id} ${timing} failed:`, errorMessage(err));
    }
  };
  const tick = () => {
    // an exception thrown from a timer callback would take the whole bot (and every running job) down
    try {
      const at = now();
      for (const todo of deps.list()) {
        const timing = todoTiming(todo.runAt, at, catchUpMs);
        if (timing !== "due" && timing !== "missed") continue;
        // clearing the time is async: until it settles the list still shows the todo, so do not start it twice
        if (inFlight.has(todo.id)) continue;
        inFlight.add(todo.id);
        void handle(todo, timing).finally(() => inFlight.delete(todo.id));
      }
    } catch (err) {
      console.error("[todo-schedule] check failed:", errorMessage(err));
    }
  };
  tick();
  const timer = setInterval(tick, deps.intervalMs ?? 30_000);
  return () => clearInterval(timer);
}

const KEPT = "예약은 풀고 목록에 남겨 뒀어요.";

/** What the channel is told after a timed todo was run; null when the run announced itself or cannot be told. */
export function runNotice(todo: TodoRecord, result: RunTodoResult): string | null {
  const which = `할 일 ${todo.number}번`;
  switch (result.kind) {
    case "started":
    case "queued":
    case "not-found":
    case "unreachable":
      return null;
    case "queue-full":
      return `⚠️ 실행 중인 작업과 대기 작업이 이미 있어 ${which}을 실행하지 못했어요. ${KEPT}`;
    case "shutting-down":
      return `⚠️ 봇이 재시작 중이라 ${which}을 실행하지 못했어요. ${KEPT}`;
    case "session-busy":
    case "cancelled":
      return `⚠️ 세션 확인 때문에 ${which}을 실행하지 못했어요. ${KEPT}`;
    default: {
      const unreachable: never = result;
      return unreachable;
    }
  }
}

/** What the channel is told about a todo whose time passed while the bot could not run it. */
export function missedNotice(todo: TodoRecord): string {
  const when = todo.runAt ? formatRunAt(todo.runAt) : "";
  return `⚠️ 할 일 ${todo.number}번은 ${when} 예약 시각이 지나 실행하지 않았어요. 예약만 풀고 목록에 남겨 뒀어요. 다시 정하려면 \`/todo schedule\`을 쓰세요.`;
}
