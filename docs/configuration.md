# Configuration

This document describes the values in the `.env` file and the rules for backends and billing protection. For how to use the bot, see [Usage](usage.md).

## Getting started

1. Copy `.env.example` to `.env` and fill in the values.
2. In the Discord developer portal, turn on the bot's **Message Content Intent**. ([Creating a Discord bot](setup-discord.md))
3. `deno task start`

When you run the bot as a service (systemd and so on), set `WorkingDirectory` to the repository folder. `.env` and the default registry path are relative to the current working folder. An example unit is in [`deploy/agent-discord-hub.service`](../deploy/agent-discord-hub.service).

## Environment variables

Required:

| Variable | Meaning |
|---|---|
| `DISCORD_TOKEN` | Bot token |
| `APPLICATION_ID` | Discord application ID |
| `DISCORD_GUILD_ID` | ID of the server the bot works in |
| `ALLOWED_USER_IDS` | User IDs of the people who can give the bot tasks (comma-separated, at least one) |
| `BASE_PROJECT_DIR` | Parent folder that the project folders must be in (absolute path; symbolic links inside it are allowed) |

Optional:

| Variable | Default | Meaning |
|---|---|---|
| `AGENT_BOT_IDS` | none | User IDs of other agent bots that can give the bot tasks (comma-separated) |
| `BACKENDS` | `claude` | Backends to turn on (comma-separated). Supported: `claude`, `codex` |
| `DEFAULT_BACKEND` | first item of `BACKENDS` | Backend used by a channel that has no backend set |
| `CLAUDE_MODEL` · `CLAUDE_EFFORT` | Claude default | Claude default for a channel that has no model or effort set |
| `CODEX_PATH` | `codex` | Codex CLI executable |
| `CODEX_MODEL` · `CODEX_EFFORT` | Codex default | Codex default for a channel that has no model or effort set |
| `QUERY_TIMEOUT_MINUTES` | `10` | Time limit for one task (minutes). `0` means no limit |
| `REGISTRY_DB_PATH` | `.bot-data/registry.db` | Location of the channel registry (SQLite) |
| `SESSION_ASK_TOKENS` · `SESSION_ASK_SNOOZE_HOURS` · `SESSION_TOPIC_CHECK` | see below | [Session question settings](#session-question-settings) |
| `CLAUDE_CODE_AUTO_COMPACT_WINDOW` · `CLAUDE_CODE_MCP_STARTUP_WAIT_MS` | see below | [Token-saving settings for Claude](#token-saving-settings-for-claude) |

Each backend reads only its own variables. The variables of a backend that is off are neither read nor checked.

## Backends

The engine that runs a task is called a backend. There are two: `claude` (Claude Code) and `codex` (OpenAI Codex CLI).

- List the backends to turn on in `BACKENDS` in `.env`, separated by commas (default `claude`). `DEFAULT_BACKEND` is the value used by a channel that has no backend set (the default is the first item of `BACKENDS`).
- Change it per channel with `/backend`. Only the backend that created a session can continue it, so when the backend changes, the channel starts a new conversation.
- At startup the bot checks the login and billing settings of each backend that is on, and it does not start if there is a problem.

## Codex backend

This backend uses GPT models through a ChatGPT subscription. You can start the bot with only `BACKENDS=codex`, without installing Claude Code or logging in to it.

- Preparation: install the Codex CLI (verified with 0.180.0) on the bot host and log in to a **ChatGPT account** with `codex login`. `codex login status` must show `Logged in using ChatGPT`.
- Settings: add `codex` to `BACKENDS`. `CODEX_PATH` (default `codex`) is the path of the executable, and `CODEX_MODEL` and `CODEX_EFFORT` are the defaults for a channel that has no model or effort set (if empty, the Codex defaults).
- At startup the bot reads Codex's model list and uses it to check `/model` and `/effort` values. If it cannot read the list, it accepts model names made of lowercase letters, digits, `.`, `-` and `_`, and Codex rejects a wrong name when the task runs.
- For each task the bot starts one `codex app-server` process and closes it when the task ends. The conversation (thread) continues in the next message.
- Instruction file: Codex reads `AGENTS.md` in the project folder, and reads `CLAUDE.md` instead when there is no `AGENTS.md`.
- Permissions: commands run inside the Codex sandbox. They can write only to the project folder and `/tmp`, and the network is blocked. An approval request comes only when something outside that is needed, so even in a channel with auto-approve off, commands inside the sandbox run without asking (this differs from Claude).
- Questions that ask for a secret value (`isSecret`) are not shown in Discord and are passed on with an empty answer.
- Manager channel: Codex uses the same manager tools. The bot starts a local MCP server on a random port of `127.0.0.1` and issues a separate token for each task. These tools do not ask for approval.
- It has not been verified with a real OpenAI account yet. On an installation that has an account, run the [Codex verification checklist](codex-verification.md) first.

## Session question settings

The behavior is described in [Session questions in Usage](usage.md#session-questions).

| Variable | Default | Meaning |
|---|---|---|
| `SESSION_ASK_TOKENS` | `100000` | Session size (tokens) at which the size question is shown. `0` turns it off. A very low value (1 to 9999, smaller than a new session's own size) makes the bot ask on every message (a warning is logged at startup) |
| `SESSION_ASK_SNOOZE_HOURS` | `2` | Hours the size question rests after `이어서 진행` ("continue") (0 to 8760). `0` means no rest: the bot asks again on the next message |
| `SESSION_TOPIC_CHECK` | `on` | `off` turns off the topic check |

The defaults are set for plans with a small usage limit (for example Claude Pro). After the prompt cache goes cold, every message reads the whole session again, so the larger the session, the faster the limit is used up. A new session is already about 25,000 to 65,000 tokens before it does anything (instruction files, plugins, tool descriptions). Set `SESSION_ASK_TOKENS` well above the size that `/status` shows right after `/clear`. On a plan with a generous limit, you can raise the value.

To turn the feature off, set both `SESSION_ASK_TOKENS=0` and `SESSION_TOPIC_CHECK=off`. Then there is no judgment task and no question, and messages run exactly as before. `/clear mode:요약하고 비우기` (the "summarize and clear" mode) can still be used in that case. The `세션 크기` ("session size") line of `/status` is shown once the backend has reported the size (before that it shows `알 수 없음` ("unknown")). The judgment and the summary also run on the channel's backend, so the billing protection checks apply to them in the same way.

## Token-saving settings for Claude

The bot passes its own environment to Claude Code, and sets two of Claude Code's variables when `.env` does not. They apply to tasks the bot runs, not to Claude Code in a terminal or an editor.

| Variable | Default | Meaning |
|---|---|---|
| `CLAUDE_CODE_AUTO_COMPACT_WINDOW` | `200000` | Session size (tokens) at which Claude Code summarizes the session by itself. At least `100000`. Without it a session grows to the model's full window (up to 1,000,000 tokens), and every request reads the whole session again |
| `CLAUDE_CODE_MCP_STARTUP_WAIT_MS` | `10000` | Longest time (milliseconds) a task waits for MCP servers before its first turn. Each message starts a new process; a server that connects after the first turn adds its tool list and instructions to the session again on every message (about 9,000 tokens in a setup with 9 servers). Waiting added about 1 second per message there. `0` does not wait |

Both were tried for real with Claude Code 2.1.353: with the wait, a second and third message in a session added no tool list; with a window of `100000`, a session of 170,000 tokens was summarized at the next message and kept its session ID.

## Billing protection

Every backend runs only with a subscription login and never uses per-use billing. If the billing state cannot be confirmed, the bot stops the task. There is no setting that turns these checks off.

### Claude

- If `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, or `CLAUDE_CODE_USE_BEDROCK`/`VERTEX`/`FOUNDRY` is set, the bot does not start. These values are also removed from the environment that Claude runs in.
- If the authentication at the start of a run is not a subscription login (`apiKeySource: none`), for example because of `apiKeyHelper` in the project settings, the bot stops right away.
- When the subscription usage limit is reached (`rate_limit_event` status `rejected`) or extra usage (overage) starts to be used, the bot stops and reports it in the channel with `🛑 과금 방지` ("billing protection"). It does not retry with Haiku in this case.
- Extra usage is known only after a response arrives, so code alone cannot block that first request. Turn off extra usage in the claude.ai settings.

### Codex

Codex runs only with a ChatGPT subscription login. There is no API key mode.

- If `OPENAI_API_KEY` or `CODEX_API_KEY` is set, or `codex login status` is not a ChatGPT login, the bot does not start. In the Codex process environment, the bot removes `DISCORD_TOKEN` and every variable whose name starts with `OPENAI_`, `AZURE_OPENAI_`, `ANTHROPIC_` or `CODEX_` (only `CODEX_HOME` is kept).
- **Model provider check**: `config.toml` in `CODEX_HOME` can select a per-use billing API provider with `model_provider`, so the bot always sends `modelProvider: "openai"` when it opens a thread. If `modelProvider` in the response is not `openai`, it does not start the turn and stops with `🛑 과금 방지`. If `requiresOpenaiAuth` from `account/read` is not `true` (a provider that does not use the ChatGPT login), it also stops at that point.
- **Base URL check**: before opening a thread, the bot reads the Codex configuration (`config/read`) relative to the working folder. If `openai_base_url` is set or the configuration cannot be read, requests could go somewhere other than OpenAI, so the bot stops with `🛑 과금 방지`.
- Before opening a thread for each task, the bot checks the account and the usage. With no login it fails right away. With an API key login, a per-use billing plan, usage that cannot be read, or a usage limit or spend limit that has been reached, it stops with `🛑 과금 방지`.
- **Plan classification**: the bot looks at both the account's plan and the plan written in the usage response, and if the two differ it follows the stricter one.
  - Billed plans, always stopped: `unknown`, and plans whose name contains `usage_based`, `consumption` or `cbp` (currently `self_serve_business_usage_based`, `enterprise_cbp_usage_based`, `enterprise_cbp_automation`, `hc_consumption`).
  - Personal plans: `free`, `go`, `plus`, `pro`, `prolite`, `promax`. They run even when `credits`, `spendControlReached` and `ordinaryUsageAllowed` are null (unknown).
  - Workspace plans: every other plan (`team`, `business`, `enterprise`, `edu` and so on). They run only when the usage response gives all of `hasCredits: false` and `unlimited: false` in `credits`, `spendControlReached: false`, and `ordinaryUsageAllowed: true`. If any of them is null, the bot stops because "크레딧·지출 한도 상태를 확인할 수 없어" ("the credit and spend limit state cannot be confirmed").
  - All plans: the bot stops when `ordinaryUsageAllowed` is false. It stops when a value is missing or has a different format.
- **The bot does not run on an account that has credits** (even when `hasCredits` is false, a `balance` greater than 0 counts as having credits). Plus and Pro accounts automatically use purchased credits once the usage limit is used up, and no setting that turns this off was found. Without credits, OpenAI rejects requests beyond the limit, so nothing is billed.
- During a run as well, if a usage notification reports that a limit was reached, credits, or a switch to billed authentication or to another plan, the bot stops the turn and reports it with `🛑 과금 방지`. Notifications that arrive before the usage is read are not discarded and are applied too. If a turn fails with a usage limit or spend limit error, the bot also reports it with `🛑 과금 방지`.
