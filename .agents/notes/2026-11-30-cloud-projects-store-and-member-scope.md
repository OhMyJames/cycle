# Agent Note: Projects live in the gateway store, and a member's Loop view is narrowed per request

Status: accepted
Date: 2026-11-30
Basis: CYC-610, decided with the owner on 2026-11-30 (ticket comment of that day); `docs/protocol.md` §17
Supersedes: [Loop server start and stop](2026-11-26-loop-server-start-stop-is-the-process-and-signals.md)

## Problem

Projects used to be entries in the gateway's `loop.json`. Adding one meant editing a file and restarting, and every signed-in person saw every Project. Cloud needs Projects as data: the rest of the phase-1 work (documents, runs, web access) hangs off them, and visibility must follow membership.

## Decision

- **Storage format.** A Project is a row in `gateway.db`.
  - Its identity and secrets are columns: key (the itsaplan project key, also the Loop's `project_key`, never changed), name, itsaplan URL and key, repository forge, URL, default branch and GitLab token.
  - Every other Loop setting is one `settings_json` object, written exactly like a `loop.json` entry. It is checked by `ProjectSettingsSchema` (strict, so a misspelt field is refused), and then by the same `parseConfigFile` as a file entry, through `projectConfigFile`.
  - Settings may not carry what the columns own, or the machine-local fields (`repoRoot`, `stateDir`, `workspaceMode`). A cloud Project is always `"daemon"` mode.
- **Secrets.** The itsaplan key and the repository token never leave the server. Admin tools return only `hasPlanKey` / `hasToken`. The audit log records which fields changed, not their values.
- **One Loop, live changes.** The gateway runs every stored Project and reconciles one Project at a time against the store. It never restarts the gateway.
  - Delete: the Project is hidden at once and stopped when its current step ends.
  - Settings change: the old unit keeps answering until its step ends, then the new one is built. Two units never step one Project at the same time.
  - Tuning-only change: no rebuild. The Loop reads tuning from the store before every step.
- **Member scope.** `/loop/rpc` is narrowed on the server for each request.
  - An admin sees every Project. A member sees only the Projects that list them, read on every call.
  - The scope is threaded into the Loop handler itself (`answerLoopMessage` / `LoopApiHandler.call`), not bolted on per method in the gateway. That way a new method cannot forget it.
  - A Project the caller may not see gets the same answer as one that does not exist.
- **Migration.** The Projects of an old gateway `loop.json` are imported once.
  - The file is then rewritten to keep only `maxConcurrent`, so a deleted Project does not come back.
- **No standalone Loop.** Per the owner, the standalone Loop is deleted in the same change: `cli.ts`, `runtime.ts`, `pipeline-cli.ts`, the `supervisor/` (launchd/systemd keeper and self-updater), the unix-socket server and the file loaders. The Loop runs only inside `cloud/gateway`. Moving an old machine's `loop.db` history into cloud is its own ticket (CYC-616).

## Alternatives considered

- **Only name, key and repository in the store, with the other settings left in `loop.json` by key.** Rejected by the owner: one Project's configuration would live in two places.
- **Apply new Projects only on gateway restart.** Rejected by the owner: "全局只有一个 loop,项目是管理单元,执行节点进 loop 应该天然是热的".
- **Gate membership in the gateway with a per-method table, and filter list results afterwards.** Not chosen. A method added later would be open until someone remembered the table. Narrowing the Projects the handler can see covers every method by construction. A test runs every exported `LOOP_*` method against a hidden Project.

## Consequences

- The machine that ran CYC's Loop from the standalone CLI cannot be upgraded past this change and keep running. CYC keeps running only on an older checkout until cutover, which is: stop it, import its history (CYC-616), then `create_project`.
- The supervisor's jobs are gone with it: restarting a stalled Work loop, cancelling an overdue turn, the `stuck` escalation from a stalled heartbeat, and self-update. Heartbeat-based `stuck` Notices are still computed from `loop.db`. Restarts and updates are now the gateway's deploy.
- `cloud/loop/src/supervisor/` stays in the auto-merge floor (`guard/floor.ts`). The path is empty, so the entry is inert; it was left alone so this change does not touch the trust anchor.
- `create_project` starts work at once. At cutover, the old Loop must be stopped and its history imported (CYC-616) before `infra.CYC` is created. `deploy/gateway/RUNBOOK.md` says so.
- Moving the `loop.json` file aside no longer pauses the Loop. `CYCLE_GATEWAY_LOOP=off` does.
- The unauthenticated `/health` still lists the keys and reasons of Projects that failed to start (from CYC-595). This is a known gap against "do not reveal a hidden Project", tracked as CYC-619.
- The project key is the primary key. Renaming an itsaplan project key means deleting and re-creating the Project, and its history only follows if the key is the same.
