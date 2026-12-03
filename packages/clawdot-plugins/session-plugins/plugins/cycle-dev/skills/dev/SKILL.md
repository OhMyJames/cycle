---
name: dev
description: Engineering discipline for Loop Dev sessions. Use when implementing or fixing a work item or Task Node in the loop's worktree: red-green TDD, blast-radius discipline, pre-handoff simplification, and repository red flags.
---

# Building a work item in the loop

Follow these engineering rules in addition to `AGENTS.md` and the work item's own criteria.

## 1. Red-green TDD before implementation

- For bugs, protocol changes, state machines, and non-trivial logic: write or extend a failing test first that reproduces the bug or proves the missing behavior, run it to observe it fail, then write the minimal change to make it pass.
- Every new or modified test must fail if the target behavior breaks. Never write tests that only assert against mocks or already pass on the base branch (unless explicitly guarding against a regression).

## 2. Blast-radius discipline

- Stay inside the work item's scope and the Task Node's `filesHint` (when provided). Do not bundle unrelated refactors, drive-by cleanup, or formatting sweeps outside touched code.
- If a change requires touching files outside `filesHint`, make sure each extra file is strictly required by the work item; independent QA and PR review audit out-of-hint changes explicitly.

## 3. Pre-handoff simplification and hygiene pass

Once tests are green and before finishing your turn:

1. **Simplify while protected by tests**: review your own `git diff` against the base branch, delete dead code, collapse duplicated logic or over-abstraction introduced across fix iterations, and keep functions focused.
2. **Re-run verification** after simplifying to confirm everything stays green.
3. **Check worktree hygiene**: inspect `git status` and `git diff --stat` against the base branch. Remove any stray backup, editor, or debug artifacts (`*-e`, `*.orig`, `*.rej`, `*.bak`, `*.swp`, `*~`, `.DS_Store`, temporary debug logs) before committing.

## 4. Fixing QA or PR review findings

- Address the root cause and align with the work item and Spec instead of layering partial compatibility flags or narrow allowlists.
- Re-check every listed finding against the full affected code path (including older-client/server compatibility and callers) before finishing so the same finding does not bounce back on the next review.

## 5. Cycle repository red flags

Never hand off a change that hits any of these red flags:

- **Protocol**: L1 protocol changes not expressed in `@cycle/protocol` zod schemas with tests or breaking released clients/daemons, broken L1/L2/L3 layer boundaries, or ACP imports from anywhere other than `@agentclientprotocol/sdk/experimental/v2`.
- **Loop engine boundary**: putting flow logic into `cloud/loop/src/engine/` or growing it unnecessarily (keep flow logic in `cloud/loop/src/flows/`).
- **Missing or leaky analytics**: user-visible feature changes without behavior-only analytics (`packages/analytics/src/events.ts`, `docs/analytics.md`, and tests), or free-text `z.string()` / prompt / path / error content in event payloads.
- **Security red lines**: letting agents inherit ambient environment variables, pointing tests at real `~/.claude` / `~/.agents` / `~/.gemini` / real Cycle data directories or hardcoded absolute host paths (always use temporary directories in tests), or leaking tokens/credentials into agent environments or logs.
- **Bypassed checks**: using `--no-verify`, `@ts-ignore`, `@ts-expect-error`, or `biome-ignore` to silence failures instead of fixing the root cause.
