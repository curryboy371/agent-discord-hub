# Changelog

Korean: [CHANGELOG.KR.md](CHANGELOG.KR.md)

## 0.3.1 (2026-12-28)

- Lower token use with Claude, with no change in what the bot does: a session is summarized by Claude
  Code at 200,000 tokens instead of at the model's full window, and a task waits for MCP servers
  before its first turn, so their tool lists are not added to the session again on every message.
  Both are defaults for `CLAUDE_CODE_AUTO_COMPACT_WINDOW` and `CLAUDE_CODE_MCP_STARTUP_WAIT_MS`,
  which `.env` can change.

## 0.3.0 (2026-12-28)

- Timed todos: `/todo add … at:2026-12-30 09:00` (or `09:00`) runs the todo once at that time, pings the
  allowed users and removes it from the list. `/todo schedule` sets, changes or clears the time; the
  manager does the same in plain words (`add_todo` with `at`, new `schedule_todo`).
- A timed todo whose time passed while the bot was off still runs within 2 hours; later, its time is
  cleared and the channel is told. It does not ask about the session: a large session or another subject
  is cleared like a task from an agent bot, and a failed check keeps the session.
- The registry gains `todos.run_at`; an existing database is upgraded when it opens.

## 0.2.0 (2026-12-27)

- Cancel only the waiting task: the reply to a queued message has the buttons `대기 취소` and
  `할 일로 옮기기`, and `/stop` takes `target:대기만`. The running task goes on.
- Todos: park work per project with `/todo add`, see it on a pinned board or with `/todo list`, and
  run or drop each todo from a menu. A manager channel sees and handles the todos of every channel,
  also in plain words through four new tools (`list_todos`, `add_todo`, `run_todo`, `drop_todo`).
- After a task a person started, the channel is reminded of the todos that remain.
- The registry gains a `todos` table and one column; an existing database is upgraded when it opens.

## 0.1.0 (2026-12-26)

First release.

- Channels bound to project folders, with one continuing session per channel.
- Backends `claude` (Claude Code) and `codex` (Codex CLI), with backend, model and effort per channel.
- A manager channel that manages the others in plain words and sends project work to the right
  channel with `dispatch_task`.
- Permission prompts and agent questions as Discord buttons; attachments; recurring schedules.
- Session questions: before a person's task the bot offers to continue, summarize and clear, or clear
  a large or stale session. Tasks from agent bots and the manager decide this by themselves.
- Agent bots listed in `AGENT_BOT_IDS` can give tasks.
- Never billed per use: subscription logins only, and a task stops when per-use billing cannot be
  ruled out.
