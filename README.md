# agent-discord-hub

Run coding agents from Discord. One bot process serves many channels: each channel is bound to a
project folder and to an agent backend, and the bot runs a task when someone it trusts @mentions it.

Korean: [README.KR.md](README.KR.md)

## What it does

- **One channel, one project.** A channel is registered to a folder. The conversation continues from
  message to message until you clear it.
- **Several AIs.** A channel runs on a backend. This version ships `claude` (Claude Code) and `codex`
  (OpenAI Codex CLI). You pick the backend, model and effort per channel.
- **Manager channel.** In a channel with the manager role you manage the others in plain words: list
  channels, change settings, send a task to another channel, stop it, schedule recurring tasks.
- **Permission prompts and questions in Discord.** A tool that needs approval shows Allow / Deny
  buttons; an agent's question shows its options as buttons. Only allowed users can press them.
- **Todos and the waiting task.** Park work per project with `/todo add`, optionally with a time (`at:`) to
  run it by itself, and run or drop it later from a pinned board. A message that has to wait can be
  cancelled, or moved to the todos, with a button.
- **Session questions.** Before a person's task the bot offers to keep, summarize and clear, or clear a
  session that grew large or looks like it moved to another subject.
- **Never billed per use.** Every backend runs on a subscription login only. The bot refuses to start
  with API keys in the environment and stops a task when it cannot rule out per-use billing. No setting
  turns this off.
- **Other bots can give tasks.** Agent bots you list may @mention the bot too.

## Requirements

- [Deno](https://deno.com/) 2.x
- A Discord application and bot ([docs/setup-discord.md](docs/setup-discord.md))
- For the `claude` backend: a Claude subscription login on the host (`claude login`)
- For the `codex` backend: Codex CLI (tested with 0.180.0) and a ChatGPT login (`codex login`)

## Quick start

```bash
cp .env.example .env      # fill in the Discord values, your user ID and the projects folder
deno task start
```

Then, in a Discord channel:

1. `/register path:<project folder>` binds the channel to a folder under `BASE_PROJECT_DIR`.
2. `@YourBot run the tests and fix what fails`

To run it as a service, see [deploy/agent-discord-hub.service](deploy/agent-discord-hub.service).

## Documents

| Document | Content |
|---|---|
| [docs/usage.md](docs/usage.md) | Commands, channel roles, the manager channel, schedules, session questions |
| [docs/configuration.md](docs/configuration.md) | Environment variables, backends, billing protection |
| [docs/setup-discord.md](docs/setup-discord.md) | Creating the Discord application and inviting the bot |
| [docs/architecture.md](docs/architecture.md) | Code layout and how to add a backend |
| [docs/codex-verification.md](docs/codex-verification.md) | Checklist for the first run of the Codex backend with a real account |
| [AGENTS.md](AGENTS.md) | Instructions for coding agents that work on this repository |

Each document has a Korean copy with `KR` in its name.

## Development

```bash
deno task check   # type-check
deno task test    # all tests
deno task lint
```

Do not run a second copy of the bot with the same token while one is running: both would answer.

## License

MIT License; see [LICENSE](LICENSE).
