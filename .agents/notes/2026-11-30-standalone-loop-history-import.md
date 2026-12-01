# Agent Note: A standalone Loop's history comes into cloud by an offline import that takes settled work only

Status: accepted
Date: 2026-11-30
Basis: CYC-616; the owner's 2026-11-30 decision in CYC-610 to delete the standalone Loop and move its data in a separate ticket; [Projects live in the gateway store](2026-11-30-cloud-projects-store-and-member-scope.md)

## Problem

A standalone Loop wrote its `loop.db` unscoped. Every row has an empty `project_key`, and the values the shared store prefixes (`<key>:` on dedupes, heartbeats, waits, signals, plan ids, plan memory and the plan index) carry no prefix. If that file is copied into the cloud `loop.db`, no Project can read it.

A run also points at things that exist only on the old machine:

- its worktree path and local branch;
- its agent sessions;
- the leases and slots of its compute pool.

## Decision

- **How it runs.** The import is `import-loop-db <old loop.db> <project key> [<target loop dir>]`.
  - It is a subcommand of the gateway, because the gateway image ships only the gateway's bundle.
  - The logic lives in `cloud/loop` (`importProjectDb`).
  - It runs with the gateway stopped, before `create_project`. It refuses if that Project already exists in `gateway.db`.
- **Where it works.** The old file is copied next to the target, migrated there and normalised. It is never opened in place.
- **The transaction.** One transaction on the target does three things:
  - It copies every Project table with the scoping `StoreOps` would have written.
  - It reads the Project back through the store on both sides: runs, events, stats, criteria, progress, graphs, CI state, planning, intents, notices, actions, heartbeats and waits.
  - It rolls everything back if any of these differ.
- **Settled work only.** Every run must be `done` or `blocked`, and every planning round finished or abandoned. Otherwise the import refuses and names them, and the person lets them finish or block on the old machine first.
- **Blocked runs come over detached** (`detachBlockedRun`).
  - Cleared: worktree, local branch, sessions, findings, and the dev flow's review session, PR link and active node.
  - `resumeFrom` is set to `claimed`.
  - These are the fields `removeWorktree` clears, with the same `resumeFrom`, when it removes a run's worktree.
  - Put back, the run is claimed again: a new session, a new worktree, dependencies installed, the graph planned. `pipeline.test.ts` covers this path.
  - Leaving `resumeFrom` empty would not work, because a dev run's first phase is `dev`, and that phase needs a worktree.
- **Ids are given anew.** Autoincrement ids are given anew in the old order. The one stored value that names another row's id, an `intent_retry` action's `intentId`, is pointed at the new intent.
- **Leases and claims end.** Graph nodes a lease had started go back to `pending`, and `scheduled_by` is cleared. Review tasks a claimer held go back to `pending`.
- **What is left out.** The compute pool's tables are not imported: `daemons`, `node_leases`, `node_slots`, `node_pending_signals`, `node_signal_acks`. The scheduler rebuilds slots from `graph_nodes`.
- **Every table is classified.** A test fails if a table added later is neither copied nor left out.
- **The target is untouched on refusal.** The import refuses if any key it would write is already there, whether the Project's own rows or run keys, review tasks or PR review counts held by any Project. The target is then unchanged.

## Alternatives considered

- **Copy the file into place.** Rejected: nothing in it is readable under a Project, and the RUNBOOK's earlier advice to do this would have lost the history.
- **Import on gateway start.** This was a non-goal in the ticket. An import is a one-time act by a person who has stopped the old Loop. Doing it at start would make an unstopped old Loop and a cloud one work on the same tickets.
- **Carry in-flight runs over as they are.** Rejected. Their worktrees and sessions are on another machine, and resuming them in cloud would act on paths that do not exist there. Refusing keeps the import a copy, not a second resume path.
- **Copy the planning-body files too.** Not needed. Only an unfinished planning round's sessions read them, and those rounds are refused.

## Consequences

- At cutover the old Loop has to be drained or its work blocked first. The refusal says what is left.
- A blocked run imported this way loses its PR link in the run record, as it does after a worktree cleanup. The PR itself and the branch stay on the forge.
- Inbox items are named from notice and intent ids, so a desktop that was open across the cutover sees them under new ids after reloading.
- The target is migrated to the current schema when it is opened, even if the import is then refused. Its data is unchanged.
- How `docker compose run` behaves on `infra-sgp` with this compose file (container name, read-only root, mounts) is written in the RUNBOOK but was not run there in this change.
