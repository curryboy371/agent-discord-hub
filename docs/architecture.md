# Architecture

Korean: [architecture.KR.md](architecture.KR.md)

## Layout

```
main.ts            entry point: loads the config, builds the enabled backends, connects to Discord
hub/               what happens to a message: gates, the job runner, sessions, schedules, commands
backends/          the contract every backend follows, the list of backends, one folder per backend
  types.ts         AgentBackend, BackendDefinition, RunRequest, AgentMessage, prompt callbacks
  catalog.ts       the backends this version can build
  registry.ts      the enabled backends and which one a channel uses
  switch.ts        the rule for changing a channel's backend
  errors.ts        BillingGuardError, ConfigError
  claude/          Claude Code through the Agent SDK
  codex/           OpenAI Codex through `codex app-server`
discord/           turning agent messages into embeds, sending, the mention gate, connection recovery
manager/           the manager channel's actions, their tool definitions, the local HTTP MCP host
registry/          the channel registry (SQLite): channels, sessions, schedules, running jobs
tests/
deploy/            systemd unit example
```

Dependencies point one way: `main.ts` builds the backends from the catalog and wires them into `hub/`; `hub/` uses the contract in `backends/types.ts`,
`manager/`, `registry/` and `discord/`. Only `backends/catalog.ts` imports a backend's folder, and one
backend never imports another. `tests/neutral-names.test.ts` checks both rules, and also that shared
code does not mention a backend by name.

## A message's path

1. `hub/message-handler.ts` receives the Discord message. `discord/mention-gate.ts` decides whether it
   is a command: the bot must be mentioned, and the sender must be an allowed user or a listed agent bot.
2. Attachments are saved into the channel's project folder.
3. `hub/session-gate.ts` may ask a session question first (size or subject) and waits for the choice.
4. `hub/runner.ts` queues the job (one running and one waiting per channel), resolves the channel's
   backend, model and effort, and calls `backend.run(request)`.
5. The backend runs the agent. It reports the session ID, messages and context size through the
   request's callbacks, and asks for permissions and answers through `onPermissionRequest` and
   `onQuestion`, which `hub/interactive.ts` shows as buttons.
6. `hub/progress.ts` keeps one status message up to date; the last text is posted as the answer.
7. The registry stores the session ID so the next message resumes the conversation.

Schedules (`hub/schedule.ts`) and the manager's `dispatch_task` enter at step 4.

## Backends

A backend is an `AgentBackend`: an ID, a label, its model and effort rules, a `preflight` that reports
what makes it unusable (no login, billed credentials), and `run`.

The hub learns about a backend through its `BackendDefinition`:

```ts
export interface BackendDefinition<S = unknown> {
  readonly id: string;                 // written in BACKENDS, stored in the registry
  readonly needsManagerHost: boolean;  // true: it reaches the manager tools over local HTTP
  readSettings(env): S;                // reads and validates its own env variables
  create(settings: S, deps): AgentBackend;
}
```

At startup `hub/config.ts` validates `BACKENDS` against the catalog and calls `readSettings` for each
enabled backend. `main.ts` builds them with `create`, runs every `preflight`, and refuses to start when
one reports a problem.

### Adding a backend

1. Create `backends/<id>/`. Implement `AgentBackend` (see `backends/codex/backend.ts` for one built on
   a CLI's own protocol, `backends/claude/backend.ts` for one built on an SDK).
2. Enforce the billing rule inside the backend: subscription login only, checked in `preflight` and
   again during a run, failing closed. Throw `BillingGuardError` to stop a job.
3. Write `backends/<id>/definition.ts`. Name the env variables with the backend's prefix
   (`<ID>_MODEL`, `<ID>_EFFORT`) and throw `ConfigError` for a bad value.
4. Add the definition to `BACKEND_DEFINITIONS` in `backends/catalog.ts`.
5. Manager tools: wrap `managerToolDefs()` in an in-process server if the agent runtime allows it
   (`backends/claude/manager-tools.ts`), otherwise set `needsManagerHost: true` and connect the agent
   to `deps.managerHost` (`backends/codex/turn.ts`).
6. Document its variables and billing checks in `docs/configuration.md` and `.env.example`.

Nothing in `main.ts`, `hub/`, `manager/` or `registry/` changes.

## Stored data

`registry/store.ts` owns `.bot-data/registry.db`. A channel row holds its folder, role, backend, model,
effort, auto-approve flag, session ID and the backend that created the session, plus what the session
questions need (context size, last job time, recent prompts, a carried summary). New columns are added
by migrations that run on every open, so an older database keeps working.
