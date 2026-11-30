# Agent Note: Loop delegates worktree execution to daemon over L1 and transfers code via credential-free git bundles

Status: accepted
Date: 2026-11-30
Basis: Ticket CYC-594 (`[CYC-594] Spec`, `[CYC-594] Design`, independent QA reviews #1–#5); code in `docs/protocol.md` §19, `packages/protocol/src/worktree-exec.ts`, `apps/daemon/src/worktree-exec.ts`, `harness/claude/src/loop-guard.ts`, and `cloud/loop/src/ports/daemon-workspace.ts`.

## Problem

Loop's control plane still read and wrote `repoRoot`, installed dependencies, staged planning/operator files on shared local disk, and spawned `bun test` directly on the control-plane host. That blocked moving the control plane away from the executor host (`CYC-595`) while keeping remote push credentials (`GH_TOKEN` / GitLab token) off the executor daemon. Separately, Claude `dev` sessions running in `auto` mode bypassed `canUseTool`, leaving worktree `git push` and `.git/config` writes unchecked at the tool-call layer.

## Decision

1. **Control-plane `delivery.git` + credential-free `git bundle` boundary**:
   - In `workspaceMode: "daemon"` (opt-in rollback switch; `"local"` stays the default), Loop initializes `<stateDir>/delivery.git` directly from `repo.url` and never touches `repoRoot` on local disk.
   - All remote-authenticated `git fetch` and `git push` commands run exclusively inside `<stateDir>/delivery.git` on the control plane; the daemon receives zero remote write credentials and its `_cycle/worktree/git` primitive forbids network git operations.
   - Code objects move between `delivery.git` and the daemon repository strictly as verified incremental `git bundle` payloads (capped at 32 MiB) over the existing L1 stream via `_cycle/worktree/{verify,git,context}`, so a future WebSocket transport (`CYC-595`) needs no protocol redesign.
   - The daemon tracks live `_cycle/worktree/verify` and `_cycle/worktree/git` process groups in `activity()`, `quietForUpdate()`, and `drainedForUpdate()`, reaps them on client disconnect or daemon close with a retryable `CycleErrorCode.DaemonStopped` (`-32018`) error, and isolates its own internal git/install homes under `<dataDir>/executor-internal/` away from client `runKey` directories under `<dataDir>/executor-home/`. Loop detects transport loss positively (`DaemonUnavailableError` from `DaemonSessions.worktreeClient` or `CycleErrorCode.DaemonStopped`) and translates it into retryable `NetworkWait` across `DaemonWorkspace` operations (with `disconnected: true` on `verify` and bundle sync), while non-transport errors without a numeric JSON-RPC code (e.g., `"daemon too old"`, `ENOENT`, schema mismatches) fail visibly without waiting.

2. **Why the Claude `PreToolUse` guard and push-time floor check are defense-in-depth / advisory rather than hard isolation or push-blocking**:
   - **Claude `loop-guard.ts`**: Registered as an in-memory SDK `PreToolUse` hook inside `@cycle/harness-claude` (out of reach of workspace edits) to close the `auto`-mode `canUseTool` blind spot against `git push`, `git remote` / `git config` tampering, `.git/config` / `.git/hooks` access, and sensitive credential files (including `cd`/`pushd`/`env -C` path resolution, `env -S`/`--split-string` re-parsing, and shell script file inspection for `sh`/`bash`/`source`). Loop origins without an explicit `role` (`"unknown"`) keep all Loop-wide protections without restricting `Write`/`Edit`. Because shell parsing cannot substitute for an OS sandbox on a same-user host (e.g., `bun run <package-script>` or compiled binaries), it is best-effort defense-in-depth; the hard credential boundary is that the daemon has no remote push credentials and `delivery.git` lives on the control plane.
   - **Push-time `floor.ts` check**: In `DaemonWorkspace.push`, Loop inspects changed paths inside `delivery.git` against `guard/floor.ts` before pushing and emits a `push_floor_hit` event + deduplicated supervisor notice. It intentionally alerts rather than blocking `git push`: PRs touching floor paths (`supervisor/`, `guard/`, `REVIEW.md`, `.github/`) must still be pushed and opened for human review, while the hard enforcement gate remains blocking auto-merge in `review.ts` (per [2026-11-27-loop-path-floor](2026-11-27-loop-path-floor.md)).

3. **Recorded implementation alignments against the locked `[CYC-594] Design` and `[CYC-594] Spec`**:
   - Remote verify and context staging are exposed as optional methods on `Workspace` (`verify`, `stageContext`, `cleanContext`, `readText`, `checkPaths`) rather than a separate remote `Exec` adapter.
   - `_cycle/worktree/verify` checks only the executable allowlist (`argv[0] === "bun"`) on the daemon so the daemon binary stays decoupled from repository-specific script names, while Loop's `parseVerify` enforces the tighter subcommand grammar (`bun test <safe-path>`, `bun run check|test:browser|test:integration`).
   - PR branch sync writes to `refs/loop-pr/<name>` (instead of `refs/heads/loop-pr/<n>`) to avoid collisions with checked-out branches.
   - `DaemonWorkspace.push` stages `refs/loop/<branch>` in `delivery.git` and pushes `<headSha>:refs/heads/<branch>`.
   - `_cycle/worktree/verify` preserves `LC_ALL`, `TMPDIR`, and `TZ` in its cleaned environment alongside `PATH`, `LANG`, `TERM`, `CI=1`, and isolated `HOME` / cache paths.
   - `import_bundle.bundleBase64` is optional to permit zero-byte ref updates when the daemon already holds the target commit; additional protocol fields (`has_commit.isAncestor`, `remove.force/runKey/contextScope`, `read_text.maxBytes`, and `truncated` flags on diff/log/changed_files/commit_subjects) support anti-rewind, cleanup, and bounded output reporting.
   - `DaemonSessions.create` retains the local `git rev-parse`/`existsSync` fallback solely for `workspaceMode: "local"` compatibility with older daemons; `workspaceMode: "daemon"` requires `worktreeExec` and refuses cleanly without touching local disk.
   - `cloud/loop/src/runner.ts` clears the command timeout timer on `proc.exited` (matching `apps/daemon/src/worktree-exec.ts`) so a grandchild holding stdout/stderr open during the post-exit grace period cannot flip `timedOut` to `true` after a clean exit.
   - Because the adopted `[CYC-594] Spec` is locked in itsaplan, test coverage for Criterion 4's Codex `read-only` mode lives in `cloud/loop/test/sessions.test.ts` (keeping `harness/claude` decoupled from `cloud/loop`), while Criterion 6's `cloud/loop/test/config-file.test.ts` directly exercises both PlanFlow and Operator context staging alongside `daemon-workspace.test.ts` and `e2e-isolation.test.ts`.

## Alternatives considered

- **Static agent shell hooks (`WorktreeCreate` / `PreToolUse` / `Stop`, Design 方案 A)**: rejected; `agy` and `codex` do not share Claude's hook model, verification commands vary per work item, and workspace hook files can be edited by a `dev` session.
- **Dedicated `LoopExecutor` RPC embedding Loop orchestration inside `daemon` (Design 方案 B)**: rejected; couples fast-iterating Loop prompts, Role Profiles, and `policy.ts` to three-platform daemon releases and duplicates the L1 session stream.

## Consequences

- **Benefits**: Loop control plane is physically decoupled from `repoRoot` and local `bun test` execution, zero remote write tokens reach the daemon, and switching `workspaceMode` between `"daemon"` and `"local"` rolls back cleanly over the same `stateDir`.
- **Costs and limitations**: Bundle payloads are capped at 32 MiB; Codex's native `read-only` sandbox blocks all writes (QA/Review rely on `_cycle/worktree/verify` output); same-user OS residual risk on the daemon host remains until container isolation (`CYC-490`).

## Related

- [2026-11-27-loop-delivery-repo-and-clean-env](2026-11-27-loop-delivery-repo-and-clean-env.md) — baseline `delivery.git`, `GIT_SAFE`, and isolated verify `HOME` boundary that this note extends across the L1 daemon split.
- [2026-11-27-loop-path-floor](2026-11-27-loop-path-floor.md) — defines the hard auto-merge floor enforced at merge time (complemented by the advisory push-time alert here).
- [2026-11-28-daemon-switches-between-turns-and-drains-instead-of-waiting-for-idle](2026-11-28-daemon-switches-between-turns-and-drains-instead-of-waiting-for-idle.md) — daemon self-update draining lifecycle, now also aware of live worktree-exec process groups.
