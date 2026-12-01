import type { CriteriaBook } from "../../criteria.ts";
import { verifyOutcome } from "../../criteria.ts";
import { summarizeFailure } from "../../failure.ts";
import { findStrayArtifacts } from "../../hygiene.ts";
import { testLayers } from "../../layers.ts";
import { type DevRun, type FlowHost, type Save, where } from "./context.ts";
import { restoreNodeModules } from "./node-modules.ts";
import { verificationPass } from "./verification.ts";

export type WholeVerifyOutcome = { ok: true } | { ok: false; failures: string[] };

/** The whole-item acceptance: branch has changes, test layers, every criterion. Saves criteria, ci and the verify event. */
export async function runWholeVerify(
  h: FlowHost,
  run: DevRun,
  book: CriteriaBook,
  save: Save,
): Promise<WholeVerifyOutcome> {
  const { config, store, clock } = h.d;
  const worktree = h.need(run.worktree ?? undefined);
  // Every way into verify (after Dev, a clean conflict merge, a resume) passes here.
  await restoreNodeModules(h, run, worktree, save);
  const files = await h.d.workspace.changedFiles(where(h, worktree), config.baseRef);
  const failures: string[] = [];
  if (files.length === 0) failures.push("There is no change on the branch.");
  const strayCandidates = findStrayArtifacts(files);
  if (strayCandidates.length > 0) {
    // Only flag stray artifacts still present in HEAD (ACMR), so a cleanup PR that deletes a stray file passes.
    const present = await h.d.workspace.changedFiles(where(h, worktree), config.baseRef, "ACMR");
    const stray = findStrayArtifacts(present);
    if (stray.length > 0) {
      failures.push(
        `Stray backup or editor artifact(s) committed on the branch: ${stray.join(", ")}. Remove them, check \`git status\` for other unintended files, and commit.`,
      );
    }
  }

  const { exec, options } = verificationPass(h, run, worktree);
  const checks: { command: string; passed: boolean }[] = [];
  if (files.length > 0 && failures.length === 0) {
    for (const argv of testLayers(files, config.verification)) {
      const done = await exec(argv, options);
      // A gate covered by a pytest shape must also show a passed test (D14); bun layers go by the exit code.
      const { failed, note } = verifyOutcome(argv, done, config.verification);
      const passed = config.verification ? !failed : done.code === 0 && !done.timedOut;
      checks.push({ command: argv.join(" "), passed });
      if (!passed) {
        const why =
          done.code === 0 && !done.timedOut
            ? `did not pass: ${note.trim()}`
            : done.timedOut
              ? "timed out"
              : `failed (exit ${done.code})`;
        failures.push(`\`${argv.join(" ")}\` ${why}:\n${summarizeFailure(done.output).trim()}`);
        break;
      }
    }
  }

  book.reset();
  if (failures.length === 0) {
    for (const criterion of book.items) {
      const done = await book.verify(criterion.id, {
        exec,
        ...options,
        now: () => clock.now(),
        verification: config.verification,
      });
      if (done.status !== "passed")
        failures.push(
          `Criterion ${done.id} (${done.text}) did not pass:\n${summarizeFailure(done.evidence ?? "").trim()}`,
        );
    }
  }
  await store.saveCriteria(run.key, book);
  await h.d.store.saveCi(run.key, { checks });
  await store.event(run.key, "verify", {
    round: run.round,
    checks: checks.length,
    criteria: book.items.length,
    passed: book.items.filter((c) => c.status === "passed").length,
  });
  return failures.length > 0 ? { ok: false, failures } : { ok: true };
}
