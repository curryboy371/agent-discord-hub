# Changelog

Korean: [CHANGELOG.KR.md](CHANGELOG.KR.md)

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
