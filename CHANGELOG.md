# Changelog

Korean: [CHANGELOG.KR.md](CHANGELOG.KR.md)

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
