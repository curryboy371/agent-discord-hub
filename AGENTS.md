# agent-discord-hub: instructions for coding agents

Korean copy for people: [AGENTS.KR.md](AGENTS.KR.md). `CLAUDE.md` only imports this file.

## What this is

A Discord bot (Deno, TypeScript) that runs coding agents in Discord channels. One process serves many
channels; each channel has a project folder and a backend (`claude`, `codex`). See
[docs/architecture.md](docs/architecture.md) for the layout and [docs/usage.md](docs/usage.md) for behavior.

## Commands

```bash
deno task check   # deno check main.ts
deno task test    # deno test --allow-all tests/
deno task lint
```

Run all three before you call a change done.

## Rules

1. **Never start the bot to try a change** (`deno task start`, `deno task dev`) unless the owner asks.
   A second process on the same bot token answers every message a second time. Ask before restarting
   the service.
2. **Billing is always prevented.** A backend runs on a subscription login only and fails closed: when
   the billing state cannot be read, the job stops. Do not add a setting that allows per-use billing
   or switches a check off. If a backend can only run billed, say so before designing it.
3. **Shared code names no backend.** `hub/`, `discord/`, `manager/`, `registry/`, `main.ts` and
   `backends/*.ts` (except `catalog.ts`) must not mention or import a specific backend.
   `tests/neutral-names.test.ts` enforces this. Backend-specific code lives in `backends/<id>/`.
4. **Add a backend through a definition.** Create `backends/<id>/` with a `definition.ts` that exports a
   `BackendDefinition`, and list it in `backends/catalog.ts`. Do not add a branch for it to `main.ts`
   or `hub/config.ts`.
5. **Keep stored data readable.** The registry (`.bot-data/registry.db`) of a running install must open
   with new code: add columns through a migration in `registry/store.ts`, never rename or drop.
6. **Text shown in Discord is Korean; code, comments, logs and tool results are English.**
7. **Documents come in pairs.** Edit the English file (`README.md`) and its Korean copy
   (`README.KR.md`) together.
8. **Tests.** Keep tests for logic with real edge cases (config, gates, billing checks, protocol
   handling). A test that mocks a boundary does not prove the boundary works: say what was and was not
   run for real.

## Style

- TypeScript strict. Imports at the top of the file. A `switch` over a union ends with a `never` check.
- A file starts with a comment giving its path and its one purpose.
- Prefer small files with one responsibility. Do not add options nobody uses.
