import type { StoreOps } from "../../db/store.ts";
import * as F from "../../engine/flow.ts";
import { recordHeartbeat } from "../../engine/waiting.ts";
import { mayMerge } from "../../guard/floor.ts";
import type { At, OpenPr, PrState } from "../../ports/forge.ts";
import { commentOnce, type ReviewInput, reviewTask } from "../review/index.ts";

const BRANCH_OF_LOOP = /^auto\/cyc-/;
const WRITE = new Set(["write", "maintain", "admin"]);
export const prKey = (repo: string, pr: number) => `pr:${repo}#${pr}`;
const prNumberOf = (key: string) => Number(key.slice(key.lastIndexOf("#") + 1));
const baseBranchOf = (baseRef: string) => baseRef.replace(/^(?:refs\/remotes\/)?origin\//, "");
export function eligible(prs: OpenPr[], base: string): OpenPr[] {
  return prs.filter(
    (p) =>
      !p.crossRepository &&
      !p.isDraft &&
      p.baseBranch === base &&
      !BRANCH_OF_LOOP.test(p.headBranch),
  );
}

export class PrFlow {
  readonly #host: F.FlowHost;
  #lastPoll = 0;
  #open = new Map<number, OpenPr>();
  readonly #settled = new Set<string>();
  constructor(host: F.FlowHost) {
    this.#host = host;
  }
  get #d() {
    return this.#host.d;
  }
  #at = (): At => ({ cwd: this.#d.config.repoRoot, timeoutMs: this.#d.config.commandTimeoutMs });
  #slug = () => (this.#d.config.prReview === null ? null : this.#d.config.repoSlug);
  #tx = <R>(fn: (tx: StoreOps) => R): R => this.#d.store.transaction(fn);
  #read<T extends { ok: boolean }>(key: string, cmd: string, fn: () => Promise<T>): Promise<T> {
    return this.#host.net(key, cmd, fn, (r) =>
      r.ok ? undefined : (r as unknown as { error: string }).error,
    );
  }
  #park(key: string, subject: string, outcome: string): F.StepResult {
    const until = new Date(
      this.#d.clock.now().getTime() + this.#d.config.ciPollIntervalMs,
    ).toISOString();
    this.#tx((tx) => tx.wait(key, subject, until));
    return { status: "pr_step", key, outcome };
  }

  intake(): F.Intake {
    return {
      want: async (held) => {
        const slug = this.#slug();
        if (slug === null) return { idle: "pr review is off" };
        const now = this.#d.clock.now().getTime();
        if (this.#lastPoll === 0 || now - this.#lastPoll >= this.#d.config.ciPollIntervalMs) {
          this.#lastPoll = now;
          await this.#poll(slug);
        }
        const [due, waiting] = this.#tx((tx) => [
          new Set(tx.dueWaits().map((w) => w.owner)),
          new Set(tx.waits().map((w) => w.owner)),
        ]);
        for (const p of [...this.#open.values()].sort((a, b) => a.number - b.number)) {
          const key = prKey(slug, p.number);
          if (held.has(key)) continue;
          const done =
            this.#tx((tx) => tx.findReviewTask(slug, p.number, p.headSha))?.status === "done";
          if (
            due.has(key) ||
            (!waiting.has(key) && !this.#settled.has(`${key}@${p.headSha}`) && !done)
          )
            return { begin: this.#run(slug, key, p.number) };
        }
        return { idle: "no pull request of a person has anything to do" };
      },
      reject: async () => {},
    };
  }

  async #poll(slug: string): Promise<void> {
    const { config, log, forge } = this.#d;
    const read = await forge.openPrs(this.#at());
    if (!read.ok) return log(`pr review: cannot read the open pull requests: ${read.error}`);
    const prs = eligible(read.prs, baseBranchOf(config.baseRef));
    this.#open = new Map(prs.map((p) => [p.number, p]));
    const heads = new Set(prs.map((p) => `${prKey(slug, p.number)}@${p.headSha}`));
    for (const m of this.#settled) if (!heads.has(m)) this.#settled.delete(m);
    for (const p of prs)
      this.#tx((tx) =>
        tx.signal(`${prKey(slug, p.number)}@${p.headSha}`, prKey(slug, p.number), "poll"),
      );
    for (const w of this.#tx((tx) => tx.waits())) {
      if (!w.owner.startsWith(`pr:${slug}#`)) continue;
      const [p, sha] = [
        this.#open.get(prNumberOf(w.owner)),
        w.subject.slice(w.subject.lastIndexOf("@") + 1),
      ];
      if (!p || p.headSha !== sha) {
        this.#tx((tx) => tx.clearWaits(w.owner));
        continue;
      }
      if (w.subject.startsWith("ci:")) {
        const ci = await forge.ciStatus(this.#at(), String(p.number), sha, config.ciChecks);
        if (ci.ok && ci.status.state === "passed")
          this.#tx((tx) => tx.signal(`${w.subject}:settled:${w.createdAt}`, w.subject, "poll"));
      }
    }
  }

  #run(slug: string, key: string, number: number): F.OwnRun {
    return {
      key,
      open: async () => this.#d.store.event(key, "pr_review_started", {}),
      go: () => this.#go(slug, key, number),
      fail: async (err) => {
        this.#d.store.event(key, "pr_review_failed", {
          reason: (err instanceof Error ? err.message : String(err)).slice(0, 300),
        });
        return this.#park(
          key,
          `retry:${key}@${this.#open.get(prNumberOf(key))?.headSha ?? "error"}`,
          "failed",
        );
      },
    };
  }

  async #go(slug: string, key: string, number: number): Promise<F.StepResult> {
    const { config, store, forge } = this.#d;
    const [at, max, ref] = [this.#at(), config.prReview?.maxReviewsPerPr ?? 5, String(number)];
    const done = (outcome: string): F.StepResult => ({ status: "pr_step", key, outcome });
    const readHead = () => this.#read(key, "gh pr view", () => forge.prHead(at, ref));
    const head0 = await readHead();
    if (!head0.ok) throw new Error(`cannot read the pull request: ${head0.error}`);
    this.#tx((tx) => tx.clearWaits(key));
    const sha = head0.sha;
    const settle = (outcome: string): F.StepResult => {
      this.#settled.add(`${key}@${sha}`);
      return done(outcome);
    };
    const retry = (outcome: string) => this.#park(key, `retry:${key}@${sha}`, outcome);
    const waitCi = (repo = slug, beat = false): F.StepResult => {
      if (beat) {
        recordHeartbeat(store, key, { phase: "pr_waiting_ci", waitingOn: "ci", deadline: null });
        store.event(key, "pr_waiting_ci", { sha });
      }
      return this.#park(key, `ci:${repo}@${sha}`, "waiting-ci");
    };
    const ciFailed = (): F.StepResult => {
      store.event(key, "pr_ci_failed", { sha });
      return this.#park(key, `ci:${slug}@${sha}`, "ci-failed");
    };
    const settleOutside = (headSha: string, state: PrState): F.StepResult => {
      this.#tx((tx) => tx.clearWaits(key));
      if (state === "MERGED") store.event(key, "pr_merged", { sha: headSha, outside: true });
      return settle(state === "MERGED" ? "merged" : "closed");
    };
    if (head0.state !== "OPEN") return settle("closed");
    const info = this.#open.get(number);
    if (!info) return settle("gone");
    const readPerm = () =>
      this.#read(key, "gh api permission", () => forge.authorPermission(at, info.author));
    const readCi = () =>
      this.#read(key, "gh pr view", () => forge.ciStatus(at, ref, sha, config.ciChecks));
    const perm0 = await readPerm();
    if (!perm0.ok) return retry("permission-unreadable");
    if (!WRITE.has(perm0.permission)) {
      store.event(key, "pr_author_no_write", {});
      return settle("no-write-access");
    }
    const context = { kind: "pr" as const, title: info.title, body: info.body };
    const input: ReviewInput = {
      repo: slug,
      pr: number,
      headSha: sha,
      prRef: ref,
      key,
      origin: "pr",
      branch: info.headBranch,
      context,
    };
    const say = (what: string, msg: string) =>
      commentOnce(this.#host, input, config.repoRoot, what, msg);
    const reviewed = this.#tx((tx) => tx.findReviewTask(slug, number, sha))?.status === "done";
    if (!reviewed) {
      const counted = this.#tx((tx) => tx.prReview(slug, number));
      if (counted.reviews >= max) {
        if (!counted.capped) {
          this.#tx((tx) => tx.reviewTask(slug, number, sha, "pr"));
          if (
            (
              await say(
                "cap",
                `已审阅 ${counted.reviews} 次，达到上限（${max}），之后的提交不再自动审阅。`,
              )
            ).ok
          )
            this.#tx((tx) => tx.markPrCapped(slug, number));
        }
        store.event(key, "pr_review_capped", { reviews: counted.reviews });
        return settle("capped");
      }
      const ci0 = await readCi();
      if (!ci0.ok) return retry("ci-unreadable");
      if (ci0.status.state === "pending") return waitCi(slug, true);
      if (ci0.status.state === "failed") return ciFailed();
    }
    const result = await reviewTask(this.#host, input);
    if (result.kind === "busy" || result.kind === "unavailable") return retry(result.kind);
    if (result.kind === "ci_not_green") return result.state === "pending" ? waitCi() : ciFailed();
    const { decision, commented } = result.conclusion;
    if (decision === "system_error" || !reviewed)
      this.#tx((tx) => tx.countPrReview(slug, number, sha));
    if (decision === "system_error") {
      store.event(key, "pr_review_done", { decision: "system_error" });
      return retry("system-error");
    }
    if (!commented) return retry("comment-failed");
    store.event(key, "pr_review_done", { decision });
    if (decision !== "merge") return settle(decision);
    try {
      const head = await readHead();
      if (head.ok && head.state !== "OPEN") return settleOutside(head.sha, head.state);
      const [perm, ci, paths] = [
        await readPerm(),
        await readCi(),
        await this.#read(key, "gh pr diff", () => forge.changedPaths(at, ref)),
      ];
      if (!head.ok || !perm.ok || !ci.ok || !paths.ok) return retry("gate-unreadable");
      if (head.state !== "OPEN") return settleOutside(head.sha, head.state);
      if (head.sha !== sha) return settle("head-moved");
      const base = baseBranchOf(config.baseRef);
      const changed = head.isDraft
        ? (["draft", "PR 已是草稿"] as const)
        : head.baseBranch !== base
          ? (["base", `目标分支已不是 ${base}`] as const)
          : null;
      if (changed) {
        store.event(key, "pr_merge_changed", { reason: changed[0] });
        if (
          !(
            await say(
              `merge-${changed[0]}`,
              `评审结论为合并，但${changed[1]}，Loop 不合并。PR 恢复后会作为新的一次审阅再看。`,
            )
          ).ok
        )
          return retry("comment-failed");
        const curSlug = this.#slug();
        const task = curSlug
          ? this.#tx((tx) => tx.findReviewTask(curSlug, number, sha))
          : undefined;
        if (task) this.#tx((tx) => tx.reopenReviewTask(task.id, ["merge-draft", "merge-base"]));
        return settle(`merge-${changed[0]}`);
      }
      if (ci.status.state === "pending") return waitCi(input.repo);
      const author = { permission: perm.permission, crossRepository: info.crossRepository };
      const gate = mayMerge({
        verdict: "merge",
        reviewedSha: sha,
        headNow: head.sha,
        ciAtHead: ci.status.state,
        changedPaths: paths.paths,
        author,
      });
      if (!gate.ok) {
        store.event(key, "pr_merge_refused", { reasons: gate.reasons.length });
        await say(
          "merge-refused",
          `评审结论为合并，但合并门禁没有放行，Loop 不合并：\n\n${gate.reasons.map((r) => `- ${r}`).join("\n")}`,
        );
        return settle("merge-refused");
      }
      const merged = await this.#read(key, "gh pr merge", () => forge.mergeAt(at, ref, sha));
      if (!merged.ok) {
        const after = await readHead();
        if (after.ok && after.state !== "OPEN") return settleOutside(after.sha, after.state);
        store.event(key, "pr_merge_failed", {});
        await say(
          "merge-failed",
          `评审结论为合并，但合并失败：${(merged as { error: string }).error.slice(0, 500)}\n\nLoop 不会重试，请人处理。`,
        );
        return settle("merge-failed");
      }
      this.#tx((tx) => tx.clearWaits(key));
      store.event(key, "pr_merged", { sha });
      return done("merged");
    } catch (err) {
      if (err instanceof F.NetworkWait) return retry("network");
      throw err;
    }
  }
}
