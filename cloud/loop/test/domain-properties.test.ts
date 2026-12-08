import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import {
  parseCriteria,
  parseVerify,
  readSummary,
  summarizeFailure,
  verifyOutcome,
} from "../src/criteria.ts";
import { DB_FILE, openDb, SqliteStore } from "../src/db/store.ts";
import { pickNext } from "../src/flows/ticket.ts";
import {
  buildGraph,
  findStrayArtifacts,
  parsePlanGraph,
  type TaskNodeSpec,
  unexpectedChangedFiles,
  validateGraphSpecs,
} from "../src/graph.ts";
import {
  FLOOR,
  floorHits,
  type GateCi,
  type GateVerdict,
  mayMerge,
  unquoteGitPath,
} from "../src/guard/floor.ts";
import { parseOperatorActions, parseReviewVerdict, parseVerdict } from "../src/parse/blocks.ts";
import { decide, type Role, splitCommand } from "../src/policy.ts";
import { countDistinctChecks, evaluateCiStatus } from "../src/ports/forge.ts";
import { gitlabForge } from "../src/ports/gitlab.ts";
import {
  countedCiChecks,
  hasClosingKeyword,
  MAX_PR_TITLE_LENGTH,
  renderPrTitle,
} from "../src/pr.ts";
import {
  deepEligibility,
  FULL_FLOW_DOCS,
  parseResearch,
  preflight,
  readFullFlowDocs,
} from "../src/preflight.ts";
import { findSecrets, redactPreservingMarker, redactSecrets } from "../src/secrets.ts";
import { computeStats } from "../src/stats.ts";
import type { LoopEvent } from "../src/store.ts";
import {
  type Issue,
  type IssueDocument,
  type Priority,
  resolveProjectIssueKey,
  workItemKeysIn,
} from "../src/types.ts";
import { config, issue } from "./helpers.ts";

const templateDbDir = mkdtempSync(join(tmpdir(), "loop-dom-tpl-"));
{
  const tplDb = openDb(templateDbDir);
  tplDb.run("PRAGMA wal_checkpoint(TRUNCATE)");
  tplDb.close();
}
afterAll(() => {
  rmSync(templateDbDir, { recursive: true, force: true });
});

const tempDirs: string[] = [];
const makeTempDir = (prefix = "loop-dom-prop-"): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  copyFileSync(join(templateDbDir, DB_FILE), join(dir, DB_FILE));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const PRIORITY_RANK: Record<Priority, number> = {
  urgent: 0,
  high: 1,
  medium: 2,
  low: 3,
};

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const ALPHA_LOWER = "abcdefghijklmnopqrstuvwxyz";
const ALPHA_UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const ALNUM = `${ALPHA_LOWER}${ALPHA_UPPER}0123456789`;
const IDENT_LOWER = `${ALPHA_LOWER}0123456789`;

const charsFrom = (alphabet: string, minLength: number, maxLength: number) =>
  fc
    .array(fc.constantFrom(...alphabet.split("")), { minLength, maxLength })
    .map((cs) => cs.join(""));

const teamSlugArb = fc
  .tuple(fc.constantFrom(...IDENT_LOWER.split("")), charsFrom(`${IDENT_LOWER}-`, 0, 8))
  .map(([first, rest]) => `${first}${rest}`);

const shortKeyArb = fc
  .tuple(fc.constantFrom(...ALPHA_UPPER.split("")), charsFrom(`${ALPHA_UPPER}0123456789`, 1, 6))
  .map(([first, rest]) => `${first}${rest}`);

describe("1. Selection invariants (pickNext — CYC-318, CYC-545)", () => {
  test("picked item satisfies every eligibility predicate and maximally outranks all eligible items", () => {
    const colBaseArb = fc.integer({ min: 10, max: 100 });
    const priorityArb = fc.constantFrom<Priority | null>("urgent", "high", "medium", "low", null);
    const tsArb = fc
      .integer({
        min: Date.parse("2026-01-01T00:00:00Z"),
        max: Date.parse("2026-12-31T23:59:59Z"),
      })
      .map((ms) => new Date(ms).toISOString());

    fc.assert(
      fc.property(
        colBaseArb,
        fc.integer({ min: 1, max: 30 }),
        fc.uniqueArray(fc.integer({ min: 1, max: 40 }), {
          minLength: 1,
          maxLength: 4,
        }),
        fc.array(
          fc.record({
            number: fc.integer({ min: 1, max: 500 }),
            priority: priorityArb,
            createdAt: tsArb,
            colSlot: fc.constantFrom(
              "todo",
              "inProgress",
              "inReview",
              "blocked",
              "done",
              "canceled",
              "other",
            ),
            hasAuto: fc.boolean(),
            extraLabels: fc.array(fc.integer({ min: 31, max: 60 }), {
              maxLength: 3,
            }),
            typeChoice: fc.constantFrom("allowed", "disallowed", "null"),
            subtaskCount: fc.constantFrom<number | null>(0, 1, 3, null),
            blockerSlots: fc.option(
              fc.array(fc.constantFrom("todo", "inProgress", "done", "canceled"), { maxLength: 3 }),
              { nil: null },
            ),
          }),
          { minLength: 0, maxLength: 25 },
        ),
        (colBase, autoLabelId, allowedTypeIds, rawItems) => {
          const columns = {
            todo: colBase,
            inProgress: colBase + 1,
            inReview: colBase + 2,
            blocked: colBase + 3,
            done: colBase + 4,
            canceled: colBase + 5,
          };
          const cfg = config({ columns, autoLabelId, allowedTypeIds });
          const colIdOf = (slot: string): number =>
            slot === "other" ? colBase + 99 : columns[slot as keyof typeof columns];

          const seenNumbers = new Set<number>();
          const issues: Issue[] = rawItems.map((r, idx) => {
            let num = r.number;
            while (seenNumbers.has(num)) num++;
            seenNumbers.add(num);
            const typeId =
              r.typeChoice === "null"
                ? null
                : r.typeChoice === "allowed"
                  ? (allowedTypeIds[idx % allowedTypeIds.length] as number)
                  : 999;
            return issue({
              id: 1000 + num,
              number: num,
              key: `CYC-${num}`,
              priority: r.priority,
              createdAt: r.createdAt,
              columnId: colIdOf(r.colSlot),
              labelIds: r.hasAuto ? [autoLabelId, ...r.extraLabels] : r.extraLabels,
              typeId,
              subtaskCount: r.subtaskCount,
              blockerColumnIds: r.blockerSlots === null ? null : r.blockerSlots.map(colIdOf),
            });
          });

          const isEligible = (it: Issue): boolean =>
            it.columnId === columns.todo &&
            it.labelIds.includes(autoLabelId) &&
            it.typeId !== null &&
            allowedTypeIds.includes(it.typeId) &&
            it.subtaskCount === 0 &&
            Boolean(
              it.blockerColumnIds?.every((c) => c === columns.done || c === columns.canceled),
            );

          const eligible = issues.filter(isEligible);
          const picked = pickNext(issues, cfg);

          if (eligible.length === 0) {
            expect(picked).toBeUndefined();
            return;
          }
          expect(picked).toBeDefined();
          const chosen = picked as Issue;
          expect(isEligible(chosen)).toBe(true);

          const rankOf = (p: Priority | null) => (p === null ? 4 : PRIORITY_RANK[p]);
          for (const other of eligible) {
            if (other.number === chosen.number) continue;
            const cmp =
              rankOf(chosen.priority) - rankOf(other.priority) ||
              Date.parse(chosen.createdAt) - Date.parse(other.createdAt) ||
              chosen.number - other.number;
            expect(cmp).toBeLessThan(0);
          }
        },
      ),
      { numRuns: 120 },
    );
  });
});

describe("2. Project & work-item key equivalence (resolveProjectIssueKey, workItemKeysIn — CYC-616, 0410dede)", () => {
  test("short and dotted project keys resolve identically while mismatched teams/projects/suffixes return null", () => {
    fc.assert(
      fc.property(
        fc.option(teamSlugArb, { nil: undefined }),
        shortKeyArb,
        fc.integer({ min: 1, max: 999_999 }),
        fc.boolean(),
        (team, short, n, lowerInput) => {
          const projectKey = team ? `${team}.${short}` : short;
          const expected = {
            number: n,
            shortKey: `${short}-${n}`,
            fullKey: `${projectKey}-${n}`,
          };

          const shortInput = lowerInput ? `${short.toLowerCase()}-${n}` : `${short}-${n}`;
          const fullInput = lowerInput ? `${projectKey.toLowerCase()}-${n}` : `${projectKey}-${n}`;

          expect(resolveProjectIssueKey(projectKey, shortInput)).toEqual(expected);
          expect(resolveProjectIssueKey(projectKey, fullInput)).toEqual(expected);

          // Mismatched project, mismatched team, non-positive or malformed numeric suffixes, traversal
          expect(resolveProjectIssueKey(projectKey, `OTHERX-${n}`)).toBeNull();
          expect(resolveProjectIssueKey(projectKey, `otherteam.${short}-${n}`)).toBeNull();
          expect(resolveProjectIssueKey(projectKey, `${short}-0`)).toBeNull();
          expect(resolveProjectIssueKey(projectKey, `${short}-0${n}`)).toBeNull();
          expect(resolveProjectIssueKey(projectKey, `${short}--1`)).toBeNull();
          expect(resolveProjectIssueKey(projectKey, `${short}-${n}.5`)).toBeNull();
          expect(resolveProjectIssueKey(projectKey, `../${short}-${n}`)).toBeNull();
          expect(resolveProjectIssueKey(projectKey, `${short}-${n}/sub`)).toBeNull();

          const extracted = workItemKeysIn(`refs ${short}-${n} and ${projectKey}-${n}!`);
          expect(extracted).toEqual([`${short}-${n}`, `${projectKey}-${n}`]);
        },
      ),
      { numRuns: 150 },
    );
  });
});

describe("3. Criteria, verify & failure summary (parseCriteria, parseVerify, summarizeFailure — CYC-564, CYC-572, CYC-598)", () => {
  const safePathSeg = charsFrom(`${ALNUM}_-`, 1, 10);
  const validVerifyCmdArb = fc.oneof(
    fc.constant("bun run check"),
    fc.constant("bun run test:browser"),
    fc.constant("bun run test:integration"),
    safePathSeg.map((s) => `bun run test:integration ${s}`),
    fc
      .array(safePathSeg, { minLength: 1, maxLength: 3 })
      .map((segs) => `bun test ./${segs.join("/")}.test.ts`),
  );

  test("fenced # lines inside ## 验收标准 never truncate later criteria and inline backticked verify markers never steal commands", () => {
    fc.assert(
      fc.property(
        validVerifyCmdArb,
        validVerifyCmdArb,
        fc.constantFrom("```", "````", "~~~"),
        fc.constantFrom("验证：", "verify: ", "Verify:"),
        fc.boolean(),
        charsFrom(`${ALNUM} _-`, 1, 20),
        (cmd1, cmd2, fence, marker, parenthesized, note) => {
          const verifyClause1 = parenthesized
            ? `（${marker}\`${cmd1}\`）`
            : `${marker}\`${cmd1}\`（额外输出含 \`verify: ok\` 与 \`验证：通过\`，${note}）`;
          const earlyProse = `前置说明含 \`verify: ok\` 与 \`验证：通过\``;
          const md = [
            "## 验收标准",
            "",
            `1. 第一条标准（${earlyProse}）`,
            `   ${fence}sh`,
            "   # comment heading inside code block",
            "   ## fake second-level heading inside fence",
            `   ${fence}`,
            `   ${verifyClause1}`,
            `2. 第二条标准（${marker}\`${cmd2}\`）`,
            "",
            "## 备注",
            "- 不属于验收标准的列表项",
          ].join("\n");

          const parsed = parseCriteria(md);
          expect(parsed).toHaveLength(2);
          expect(parsed[0]?.commands).toEqual([cmd1]);
          expect(parsed[1]?.commands).toEqual([cmd2]);
          expect(parseVerify(cmd1)).toEqual(cmd1.split(/\s+/));
          expect(parseVerify(cmd2)).toEqual(cmd2.split(/\s+/));
        },
      ),
      { numRuns: 120 },
    );
  });

  test("parseVerify rejects flags, parent-traversal, absolute paths, shell metacharacters, and unapproved scripts", () => {
    const badCmdArb = fc.oneof(
      safePathSeg.map((s) => `npm test ${s}`),
      safePathSeg.map((s) => `bun run ${s === "check" ? "build" : s}`),
      safePathSeg.map((s) => `bun test /abs/${s}.test.ts`),
      safePathSeg.map((s) => `bun test ./a/../${s}.test.ts`),
      safePathSeg.map((s) => `bun test --watch ./${s}.test.ts`),
      safePathSeg.map((s) => `bun test ./${s}.test.ts; echo pwn`),
      safePathSeg.map((s) => `bun run test:integration a b-${s}`),
    );
    fc.assert(
      fc.property(badCmdArb, (bad) => {
        expect(parseVerify(bad)).toBeUndefined();
      }),
      { numRuns: 120 },
    );
  });

  test("summarizeFailure strips ANSI CSI/OSC sequences, stays within budget, and preserves failure + tail context", () => {
    const ESC = String.fromCharCode(27);
    const BEL = String.fromCharCode(7);
    const ansiArb = fc.oneof(
      fc.constant(`${ESC}[31m`),
      fc.constant(`${ESC}[1;32m`),
      fc.constant(`${ESC}[0m`),
      fc.constant(`${ESC}[2K`),
      fc.constant(`${ESC}]8;;https://example.test${BEL}`),
      fc.constant(`${ESC}]0;title${ESC}\\`),
    );

    fc.assert(
      fc.property(
        fc.integer({ min: 300, max: 2500 }),
        fc.integer({ min: 5, max: 80 }),
        fc.integer({ min: 5, max: 80 }),
        ansiArb,
        charsFrom(ALNUM, 4, 16),
        charsFrom(ALNUM, 4, 16),
        fc.boolean(),
        (max, beforeLines, afterLines, ansi, errToken, tailToken, includeMarker) => {
          const prefix = Array.from(
            { length: beforeLines },
            (_, i) => `${ansi}ok line ${i}${ESC}[0m`,
          ).join("\n");
          const middle = includeMarker
            ? `${ansi}error: FAIL_${errToken}${ESC}[0m\n  at test.ts:10:5`
            : `${ansi}plain middle ${errToken}${ESC}[0m`;
          const suffix = [
            ...Array.from(
              { length: afterLines },
              (_, i) => `trailing filler line ${i} ${"x".repeat(30)}`,
            ),
            `${ansi}SUMMARY_${tailToken}${ESC}[0m`,
          ].join("\n");
          const raw = `${prefix}\n${middle}\n${suffix}`;
          const summary = summarizeFailure(raw, max);

          expect(summary).not.toContain(ESC);
          expect(summary).not.toContain(BEL);
          expect(summary.length).toBeLessThanOrEqual(max);
          expect(summary).toContain(`SUMMARY_${tailToken}`);
          if (includeMarker) {
            expect(summary).toContain(`error: FAIL_${errToken}`);
          }
        },
      ),
      { numRuns: 100 },
    );

    // Also verify readSummary + verifyOutcome ANSI resilience
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 50 }),
        fc.integer({ min: 0, max: 20 }),
        (passCount, skipCount) => {
          const out = `${ESC}[32m ${passCount} pass${ESC}[0m\n${ESC}[33m ${skipCount} skip${ESC}[0m\n 0 fail\n`;
          expect(readSummary(out)).toEqual({
            pass: passCount,
            skip: skipCount,
            fail: 0,
          });
          const res = verifyOutcome(["bun", "test", "./a.test.ts"], {
            code: 0,
            output: out,
            timedOut: false,
          });
          expect(res.failed).toBe(passCount === 0);
        },
      ),
      { numRuns: 60 },
    );
  });
});

describe("4. Preflight & full-flow docs equivalence (preflight, deepEligibility, readFullFlowDocs — CYC-328, CYC-557, CYC-584, CYC-616)", () => {
  test("for non-full-flow leaf issues without active blockers, deepEligibility.ok === preflight.ok", async () => {
    const descArb = fc.oneof(
      fc.constant(""),
      fc.constant(
        "## 背景与证据\nx\n## 范围\nx\n## 非目标\nx\n## 涉及面\nx\n## 验收标准\n1. ok。验证：`bun run check`\n",
      ),
      fc.constant("## 背景与证据\nx\n## 验收标准\n1. ok。验证：`bun run check`\n"),
      fc.constant(
        "## 现象\nx\n## 复现步骤\nx\n## 预期与实际\nx\n## 环境与版本\nx\n## 严重度\nx\n## 验收标准\n1. fix。验证：`bun test ./a.test.ts`\n",
      ),
      fc.constant(
        "## 现象\nx\n## 复现步骤\nx\n## 预期与实际\nx\n## 环境与版本\nx\n## 严重度\nx\n## 验收标准\n1. bad。验证：`rm -rf /`\n",
      ),
      fc.constant(
        "## 方法与范围\nx\n## 产出形式\nx\n## 要回答的问题\n1. 为什么？\n## 结论\n（做完后回填）\n",
      ),
      fc.constant(
        "## 方法与范围\nx\n## 产出形式\nx\n## 要回答的问题\n1. 为什么？\n## 结论\n已经写好结论了\n",
      ),
    );

    await fc.assert(
      fc.asyncProperty(
        descArb,
        fc.constantFrom(20, 25, 30),
        fc.integer({ min: 1, max: 4 }),
        fc.array(fc.constantFrom(24, 25), { maxLength: 3 }),
        async (description, typeId, maxCriteria, closedBlockers) => {
          const cfg = {
            maxCriteria,
            featureTypeId: 20,
            bugTypeId: 25,
            fullFlowLabelId: 99,
            closedColumnIds: [24, 25],
            research: {
              typeId: 30,
              backlogColumn: 21,
              folderId: 10,
              readRoots: [],
              maxFollowups: 3,
            },
            design: null,
          };
          const it = issue({
            typeId,
            description,
            labelIds: [11],
            subtaskCount: 0,
            blockerColumnIds: closedBlockers,
          });
          const pre = preflight(it, cfg);
          const deep = await deepEligibility(it, cfg, {});
          expect(deep.ok).toBe(pre.ok);
        },
      ),
      { numRuns: 100 },
    );
  });

  test("readFullFlowDocs on team.SHORT accepts [SHORT-n] or [team.SHORT-n] iff all 4 docs are present, unarchived, unique, and locked", () => {
    fc.assert(
      fc.property(
        teamSlugArb,
        shortKeyArb,
        fc.integer({ min: 1, max: 9999 }),
        fc.boolean(),
        fc.tuple(fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean()),
        fc.tuple(
          fc.constantFrom(0, 1, 2),
          fc.constantFrom(0, 1, 2),
          fc.constantFrom(0, 1, 2),
          fc.constantFrom(0, 1, 2),
        ),
        fc.tuple(fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean()),
        fc.boolean(),
        (
          team,
          short,
          num,
          issueUsesFullKey,
          docUsesFullKey,
          counts,
          lockedFlags,
          includeArchivedNoise,
        ) => {
          const projectKey = `${team}.${short}`;
          const issueKey = issueUsesFullKey ? `${projectKey}-${num}` : `${short}-${num}`;

          const linked: IssueDocument[] = [];
          let nextId = 1;
          FULL_FLOW_DOCS.forEach((docName, idx) => {
            const keyInTitle = docUsesFullKey[idx] ? `${projectKey}-${num}` : `${short}-${num}`;
            const count = counts[idx] as number;
            const locked = lockedFlags[idx] as boolean;
            for (let c = 0; c < count; c++) {
              linked.push({
                id: nextId++,
                title: `[${keyInTitle}] ${docName}`,
                version: idx + 1,
                locked,
                archived: false,
              });
            }
            if (includeArchivedNoise) {
              linked.push({
                id: nextId++,
                title: `[${keyInTitle}] ${docName}`,
                version: 99,
                locked: false,
                archived: true,
              });
            }
          });

          const res = readFullFlowDocs({ key: issueKey }, linked, projectKey);
          const allValid = FULL_FLOW_DOCS.every(
            (_, idx) => counts[idx] === 1 && lockedFlags[idx] === true,
          );
          expect(res.ok).toBe(allValid);
          if (res.ok) {
            expect(res.docs).toHaveLength(4);
          } else {
            expect(res.reasons.length).toBeGreaterThan(0);
          }
        },
      ),
      { numRuns: 140 },
    );
  });
});

describe("5. PR title, closing keyword & CI gate (renderPrTitle, hasClosingKeyword, evaluateCiStatus — 658d56c8, CYC-608, CYC-617)", () => {
  test("renderPrTitle never produces lone UTF-16 surrogates, respects MAX_PR_TITLE_LENGTH, and carries Closes <key>", () => {
    const richPieceArb = fc.oneof(
      fc.constant("🚀"),
      fc.constant("🧪"),
      fc.constant("👨‍👩‍👧‍👦"),
      fc.constant("中文标题验收"),
      fc.constant("   \t\n  "),
      charsFrom(`${ALNUM} _-:;/()`, 1, 40),
    );
    const titleArb = fc
      .array(richPieceArb, { minLength: 0, maxLength: 25 })
      .map((ps) => ps.join(""));

    fc.assert(
      fc.property(
        fc.option(teamSlugArb, { nil: undefined }),
        shortKeyArb,
        fc.integer({ min: 1, max: 99_999 }),
        titleArb,
        (team, short, n, rawTitle) => {
          const key = team ? `${team}.${short}-${n}` : `${short}-${n}`;
          const rendered = renderPrTitle({ key, title: rawTitle });

          expect(rendered.length).toBeLessThanOrEqual(MAX_PR_TITLE_LENGTH);
          expect(LONE_SURROGATE.test(rendered)).toBe(false);
          expect(hasClosingKeyword(rendered, key)).toBe(true);
        },
      ),
      { numRuns: 150 },
    );
  });

  test("hasClosingKeyword matches exact Closes <key>/<short> and rejects suffix/prefix extensions", () => {
    fc.assert(
      fc.property(
        teamSlugArb,
        shortKeyArb,
        fc.integer({ min: 1, max: 99_999 }),
        (team, short, n) => {
          const full = `${team}.${short}-${n}`;
          const bare = `${short}-${n}`;
          expect(hasClosingKeyword(`Closes ${full}`, full)).toBe(true);
          expect(hasClosingKeyword(`(Closes ${bare})`, full)).toBe(true);
          expect(hasClosingKeyword(`Closes   ${bare}`, bare)).toBe(true);

          expect(hasClosingKeyword(`Closes ${full}-extra`, full)).toBe(false);
          expect(hasClosingKeyword(`Closes ${bare}-extra`, full)).toBe(false);
          expect(hasClosingKeyword(`Closes ${bare}0`, full)).toBe(false);
          expect(hasClosingKeyword(`Closes other.${bare}`, full)).toBe(false);
          expect(hasClosingKeyword(`Closes other.${bare}`, bare)).toBe(false);
          expect(hasClosingKeyword(`xCloses ${bare}`, bare)).toBe(false);
        },
      ),
      { numRuns: 120 },
    );
  });

  test("evaluateCiStatus & countDistinctChecks honor required vs skipped extra checks and count every distinct check", () => {
    const reqNamesArb = fc.uniqueArray(fc.constantFrom("check", "browser", "integration", "lint"), {
      minLength: 1,
      maxLength: 3,
    });
    const extraNamesArb = fc.uniqueArray(
      fc.constantFrom("deploy-preview", "codecov", "optional-bench"),
      { minLength: 0, maxLength: 3 },
    );
    const reqOutcomeArb = fc.constantFrom("missing", "pending", "success", "failure", "skipped");
    const extraOutcomeArb = fc.constantFrom("pending", "success", "failure", "skipped", "neutral");

    const toRollup = (name: string, outcome: string) => {
      if (outcome === "pending") {
        return {
          __typename: "CheckRun",
          name,
          status: "IN_PROGRESS",
          conclusion: null,
        };
      }
      return {
        __typename: "CheckRun",
        name,
        status: "COMPLETED",
        conclusion: outcome.toUpperCase(),
      };
    };

    fc.assert(
      fc.property(
        reqNamesArb,
        extraNamesArb,
        fc.array(reqOutcomeArb, { minLength: 3, maxLength: 3 }),
        fc.array(extraOutcomeArb, { minLength: 3, maxLength: 3 }),
        (reqNames, extraNames, reqOutcomes, extraOutcomes) => {
          const rollup: {
            __typename: string;
            name: string;
            status: string;
            conclusion: string | null;
          }[] = [];
          let anyPending = false;
          let anyFailed = false;
          const reportedNames = new Set<string>();

          reqNames.forEach((name, idx) => {
            const out = reqOutcomes[idx % reqOutcomes.length] as string;
            if (out === "missing") {
              anyPending = true;
              return;
            }
            reportedNames.add(name);
            rollup.push(toRollup(name, out));
            if (out === "pending") anyPending = true;
            else if (out !== "success") anyFailed = true; // skipped/failure on required => failed
          });

          extraNames.forEach((name, idx) => {
            const out = extraOutcomes[idx % extraOutcomes.length] as string;
            reportedNames.add(name);
            rollup.push(toRollup(name, out));
            if (out === "pending") anyPending = true;
            else if (out === "failure") anyFailed = true; // skipped/neutral on extra => passed (CYC-608)
          });

          const view = { headRefOid: "a".repeat(40), statusCheckRollup: rollup };
          const status = evaluateCiStatus(view, reqNames);
          const expectedState = anyPending ? "pending" : anyFailed ? "failed" : "passed";

          expect(status.state).toBe(expectedState);
          expect(countDistinctChecks(view)).toBe(reportedNames.size);
          const totalDistinct = new Set([...reqNames, ...reportedNames]).size;
          expect(status.checks).toHaveLength(totalDistinct);
          expect(countedCiChecks(status, reqNames)).toHaveLength(totalDistinct);
        },
      ),
      { numRuns: 140 },
    );
  });
});

describe("6. Path floor, merge gate & hygiene (floorHits, mayMerge, findStrayArtifacts, unexpectedChangedFiles — CYC-481, CYC-582)", () => {
  const toGitOctalQuoted = (utf8Path: string): string => {
    const bytes = new TextEncoder().encode(utf8Path);
    let out = '"';
    for (const b of bytes) {
      if (b >= 0x80 || b === 0x22 || b === 0x5c) {
        out += `\\${b.toString(8).padStart(3, "0")}`;
      } else {
        out += String.fromCharCode(b);
      }
    }
    return `${out}"`;
  };

  test("floorHits catches every FLOOR entry under ./, backslash, and git C-quoted octal encodings, and spares app/package files", () => {
    const protectedLeafArb = fc.tuple(
      fc.constantFrom(...FLOOR),
      charsFrom(IDENT_LOWER, 1, 8),
      fc.constantFrom("check.yml", "检查.yml", "策略.ts"),
      fc.constantFrom("plain", "dotSlash", "backslash", "octalQuoted"),
    );
    const safePathArb = fc.tuple(
      fc.constantFrom(
        "apps/desktop/src/",
        "apps/daemon/src/",
        "packages/ui/src/",
        "packages/protocol/src/",
        "cloud/loop/src/flows/",
      ),
      charsFrom(IDENT_LOWER, 1, 10),
      fc.constantFrom(".ts", ".tsx", ".md"),
    );

    fc.assert(
      fc.property(
        protectedLeafArb,
        safePathArb,
        ([entry, sub, leaf, encoding], [safeDir, safeName, ext]) => {
          const canonical = entry.endsWith("/") ? `${entry}${sub}/${leaf}` : entry;
          const encoded =
            encoding === "dotSlash"
              ? `./${canonical}`
              : encoding === "backslash"
                ? `.\\${canonical.replace(/\//g, "\\")}`
                : encoding === "octalQuoted"
                  ? toGitOctalQuoted(canonical)
                  : canonical;

          if (encoding === "octalQuoted") {
            expect(unquoteGitPath(encoded)).toBe(canonical);
          }
          const safeFile = `${safeDir}${safeName}${ext}`;
          expect(floorHits([safeFile])).toEqual([]);
          expect(floorHits([safeFile, encoded, encoded])).toEqual([canonical]);
        },
      ),
      { numRuns: 120 },
    );
  });

  test("mayMerge returns ok: true iff all 5 merge gate conditions simultaneously hold", () => {
    const shaArb = fc.constantFrom("", "a".repeat(40), "b".repeat(40));
    fc.assert(
      fc.property(
        fc.constantFrom<GateVerdict>("merge", "reject", "escalate", "system_error"),
        shaArb,
        shaArb,
        fc.constantFrom<GateCi>("passed", "failed", "pending", "unreadable"),
        fc.option(
          fc.array(
            fc.constantFrom(
              "apps/daemon/src/a.ts",
              "packages/ui/src/b.tsx",
              ".github/workflows/ci.yml",
              "cloud/gateway/src/server.ts",
              "REVIEW.md",
            ),
            { maxLength: 3 },
          ),
          { nil: null },
        ),
        fc.option(
          fc.record({
            permission: fc.constantFrom("write", "maintain", "admin", "read", "triage", "none", ""),
            crossRepository: fc.boolean(),
          }),
          { nil: undefined },
        ),
        (verdict, reviewedSha, headNow, ciAtHead, changedPaths, author) => {
          const res = mayMerge({
            verdict,
            reviewedSha,
            headNow,
            ciAtHead,
            changedPaths,
            ...(author !== undefined ? { author } : {}),
          });
          const authorOk =
            author === undefined ||
            (!author.crossRepository &&
              (author.permission === "write" ||
                author.permission === "maintain" ||
                author.permission === "admin"));
          const expectedOk =
            verdict === "merge" &&
            reviewedSha !== "" &&
            reviewedSha === headNow &&
            ciAtHead === "passed" &&
            changedPaths !== null &&
            floorHits(changedPaths).length === 0 &&
            authorOk;

          expect(res.ok).toBe(expectedOk);
          if (!res.ok) {
            expect(res.reasons.length).toBeGreaterThan(0);
          }
        },
      ),
      { numRuns: 150 },
    );
  });

  test("findStrayArtifacts and unexpectedChangedFiles classify stray backups and out-of-hint edits accurately", () => {
    fc.assert(
      fc.property(
        charsFrom(IDENT_LOWER, 1, 8),
        fc.constantFrom(".ts-e", ".orig", ".rej", ".bak", ".swp", "~"),
        (stem, suffix) => {
          const stray = `packages/ui/src/${stem}${suffix}`;
          const clean = `packages/ui/src/${stem}.ts`;
          const outside = `apps/daemon/src/${stem}.ts`;
          expect(findStrayArtifacts([clean, stray, ".DS_Store"])).toEqual([stray, ".DS_Store"]);

          const g = buildGraph(
            "CYC-1",
            "plan_doc",
            [
              {
                id: "n1",
                title: "UI",
                goal: "edit ui",
                dependsOn: [],
                filesHint: ["packages/ui/src"],
                verify: ["bun run check"],
              },
            ],
            "2026-11-30T00:00:00.000Z",
          );
          expect(unexpectedChangedFiles([clean, outside], g)).toEqual({
            hints: ["packages/ui/src"],
            unexpected: [outside],
          });
        },
      ),
      { numRuns: 80 },
    );
  });
});

describe("7. Command & file permission policy (decide, splitCommand — CYC-471, CYC-472, CYC-616)", () => {
  test("splitCommand rejects shell injection metacharacters while splitting safe pipelines/chains", () => {
    const safeArgArb = charsFrom(`${ALNUM}_./-`, 1, 12);
    const injectionArb = fc.constantFrom(
      " & ",
      " > out",
      " < in",
      " `id`",
      " $(id)",
      "\nid",
      "\rid",
      " \\\nid",
      " (id)",
      " id)",
      ' "$HOME"',
    );

    fc.assert(
      fc.property(safeArgArb, injectionArb, (arg, inj) => {
        expect(splitCommand(`echo ${arg}${inj}`)).toBeUndefined();
        const req = {
          toolCall: {
            kind: "execute",
            rawInput: { command: `echo ${arg}${inj}` },
          },
        };
        expect(decide(req, { role: "dev", worktree: "/wt/repo" }).decision).not.toBe("allow");
        expect(decide(req, { role: "qa", worktree: "/wt/repo" }).decision).toBe("deny");
      }),
      { numRuns: 100 },
    );
  });

  test("out-of-worktree or .git paths in any path-bearing field are NEVER allowed for edit/move/delete", () => {
    const keyArb = fc.constantFrom(
      "from",
      "to",
      "src",
      "dest",
      "path",
      "file",
      "cwd",
      "targetPath",
      "sourceFile",
      "destPath",
    );
    const escapePathArb = fc.oneof(
      charsFrom(IDENT_LOWER, 1, 8).map((s) => `/etc/${s}`),
      charsFrom(IDENT_LOWER, 1, 8).map((s) => `../${s}.ts`),
      charsFrom(IDENT_LOWER, 1, 8).map((s) => `/wt/repo/../outside/${s}.ts`),
      fc.constant("/wt/repo/.git/hooks/pre-commit"),
      fc.constant(".git/config"),
    );
    const roleArb = fc.constantFrom<Role>("dev", "qa", "review", "research", "operator");
    const kindArb = fc.constantFrom("edit", "move", "delete");

    fc.assert(
      fc.property(keyArb, escapePathArb, roleArb, kindArb, (field, badPath, role, kind) => {
        const rawInput: Record<string, string> = {
          path: "/wt/repo/src/ok.ts",
          [field]: badPath,
        };
        const res = decide(
          { toolCall: { kind, rawInput } },
          { role, worktree: "/wt/repo", readRoots: ["/wt/extra"] },
        );
        expect(res.decision).not.toBe("allow");
      }),
      { numRuns: 140 },
    );
  });

  test("read-only roles NEVER allow reading secret-shaped files via read, search, or execute even inside worktree", () => {
    const roRoleArb = fc.constantFrom<Role>(
      "qa",
      "review",
      "research",
      "design",
      "research_qa",
      "triage",
      "shape",
      "shape_qa",
      "graph_planner",
      "operator",
    );
    const secretRelArb = fc.constantFrom(
      ".env",
      ".env.local",
      "sub/.env.production",
      "id_rsa",
      "keys/id_ed25519",
      "tls/cert.pem",
      "tls/priv.key",
      ".git/config",
      "credentials.json",
      "auto-loop.json",
      "loop.json",
    );

    fc.assert(
      fc.property(roRoleArb, secretRelArb, (role, rel) => {
        const worktree = "/wt/repo";
        const readRes = decide(
          { toolCall: { kind: "read", rawInput: { path: `${worktree}/${rel}` } } },
          { role, worktree, readRoots: [worktree] },
        );
        expect(readRes.decision).toBe("deny");

        const execRes = decide(
          { toolCall: { kind: "execute", rawInput: { command: `cat ${rel}` } } },
          { role, worktree, readRoots: [worktree] },
        );
        expect(execRes.decision).toBe("deny");
      }),
      { numRuns: 120 },
    );
  });
});

describe("8. Secret redaction & outbound scrubbing (findSecrets, redactSecrets, redactPreservingMarker, gitlabForge — CYC-447, CYC-478, 06acd78c)", () => {
  const UPPER_NUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

  const secretTokenArb = fc.oneof(
    charsFrom(ALNUM, 32, 40).map((s) => `ghp_${s}`),
    charsFrom(`${ALNUM}_`, 32, 40).map((s) => `github_pat_${s}`),
    charsFrom(`${ALNUM}_-`, 24, 34).map((s) => `sk-proj-${s}`),
    charsFrom(`${ALNUM}_-`, 14, 28).map((s) => `sk-ant-${s}`),
    fc
      .tuple(charsFrom(`${ALNUM}_-`, 34, 34), fc.constantFrom("A", "9", "_", "-"))
      .map(([body, tail]) => `AIza${body}${tail}`),
    charsFrom(`${ALNUM}-`, 14, 26).map((s) => `xoxb-${s}`),
    charsFrom(UPPER_NUM, 16, 16).map((s) => `AKIA${s}`),
    charsFrom(`${ALNUM}_-`, 16, 28).map((s) => `GITLAB_TOKEN=glpat-${s}`),
    charsFrom(`${ALNUM}_-`, 16, 28).map((s) => `ENV_SECRET=${s}`),
  );

  test("generated credential tokens are always detected and redacted while preserving trailing <!-- loop:... --> markers", () => {
    fc.assert(
      fc.property(
        secretTokenArb,
        charsFrom(`${IDENT_LOWER}:_-`, 3, 20),
        charsFrom(`${ALPHA_LOWER} `, 0, 20),
        (token, dedupeId, prose) => {
          const marker = `<!-- loop:${dedupeId} -->`;
          const raw = `Failure context ${prose}: ${token} end.`;
          const rawWithMarker = `${raw}\n\n${marker}`;

          expect(findSecrets(raw).length).toBeGreaterThan(0);

          const red = redactSecrets(raw);
          expect(red.kinds.length).toBeGreaterThan(0);
          expect(red.text).not.toContain(token);

          const preserved = redactPreservingMarker(rawWithMarker);
          expect(preserved.kinds).toEqual(red.kinds);
          expect(preserved.text).not.toContain(token);
          expect(preserved.text.endsWith(`\n\n${marker}`)).toBe(true);
        },
      ),
      { numRuns: 140 },
    );
  });

  test("gitlabForge scrubs raw glpat-* tokens from outbound MR bodies and API error messages", async () => {
    const dir = makeTempDir("loop-glpat-");
    await fc.assert(
      fc.asyncProperty(charsFrom(`${ALNUM}_-`, 20, 28), async (suffix) => {
        const glToken = `glpat-${suffix}`;
        let postedNote = "";
        let failReads = false;
        const forge = gitlabForge({
          url: "https://gitlab.example.test/team/repo.git",
          token: glToken,
          fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
            if (init?.body) {
              const parsed = JSON.parse(String(init.body)) as { body?: string };
              postedNote = parsed.body ?? "";
              return new Response("{}", { status: 201 });
            }
            if (!failReads) {
              return new Response(
                JSON.stringify({
                  iid: 1,
                  state: "opened",
                  web_url: "https://gitlab.example.test/team/repo/-/merge_requests/1",
                  sha: "a".repeat(40),
                  source_branch: "feat",
                  target_branch: "main",
                }),
                { status: 200 },
              );
            }
            return new Response(JSON.stringify({ message: `auth failed for ${glToken}` }), {
              status: 401,
            });
          }) as typeof fetch,
        });

        const bodyFile = join(dir, "note.md");
        writeFileSync(bodyFile, `leaked token ${glToken} inside comment\n`);
        const commented = await forge.comment({ cwd: dir, timeoutMs: 2000 }, "1", bodyFile);
        expect(commented.ok).toBe(true);
        expect(postedNote).not.toContain(glToken);

        failReads = true;
        const stateRes = await forge.prState({ cwd: dir, timeoutMs: 2000 }, "1");
        expect(stateRes.ok).toBe(false);
        if (!stateRes.ok) expect(stateRes.error).not.toContain(glToken);
      }),
      { numRuns: 30 },
    );
  });
});

describe("9. Block parsing & DAG validation (parseVerdict, parseReviewVerdict, parseResearch, validateGraphSpecs, parsePlanGraph — CYC-508, CYC-542)", () => {
  test("fenced ```json ... ``` inside <verdict> and <review> parses identically to raw JSON, and non-minor findings override pass/merge", () => {
    const nonBlankTextArb = (minLength: number, maxLength: number) =>
      charsFrom(`${ALNUM} _-`, minLength, maxLength).filter((s) => s.trim().length > 0);
    const findingArb = fc.record({
      severity: fc.constantFrom<"blocker" | "major" | "minor">("blocker", "major", "minor"),
      where: charsFrom(`${ALNUM}_./-`, 2, 16),
      problem: nonBlankTextArb(2, 24),
      fix: nonBlankTextArb(2, 24),
    });

    fc.assert(
      fc.property(
        fc.boolean(),
        fc.constantFrom<"merge" | "reject" | "escalate">("merge", "reject", "escalate"),
        nonBlankTextArb(3, 24),
        fc.array(findingArb, { maxLength: 4 }),
        fc.constantFrom("```json", "```", "~~~json"),
        (pass, decision, summary, findings, openFence) => {
          const closeFence = openFence.startsWith("~") ? "~~~" : "```";
          const vJson = JSON.stringify({ pass, findings });
          const rawV = parseVerdict(`prose\n<verdict>${vJson}</verdict>`);
          const fencedV = parseVerdict(
            `prose\n<verdict>\n${openFence}\n${vJson}\n${closeFence}\n</verdict>`,
          );
          expect(fencedV).toEqual(rawV);
          const hasBlocking = findings.some((f) => f.severity !== "minor");
          expect(rawV?.pass).toBe(pass && !hasBlocking);

          const rJson = JSON.stringify({
            decision,
            summary,
            reasons: ["checked"],
            findings,
          });
          const rawR = parseReviewVerdict(`<review>${rJson}</review>`);
          const fencedR = parseReviewVerdict(
            `<review>\n${openFence}\n${rJson}\n${closeFence}\n</review>`,
          );
          expect(fencedR).toEqual(rawR);
          expect(rawR?.decision).toBe(decision === "merge" && hasBlocking ? "reject" : decision);
        },
      ),
      { numRuns: 120 },
    );
  });

  test("parseResearch & parseOperatorActions preserve > inside quoted attributes", () => {
    fc.assert(
      fc.property(
        fc.constantFrom<"Feature" | "Bug">("Feature", "Bug"),
        charsFrom(`${ALNUM} `, 1, 12),
        charsFrom(`${ALNUM} `, 1, 12),
        charsFrom(`${ALNUM} `, 2, 20),
        (kind, left, right, body) => {
          const titleWithGt = `${left.trim() || "a"} > ${right.trim() || "b"}`;
          const text = `<summary>ok</summary><report>## 问题 1\nx</report><followup type="${kind}" title="${titleWithGt}">${body}</followup>`;
          const parsed = parseResearch(text);
          expect(parsed.followups).toEqual([{ type: kind, title: titleWithGt, body: body.trim() }]);

          const opText = `<diagnosis>d</diagnosis><action verb="note_dev" extra="x > y" run="CYC-1">${body}</action>`;
          expect(parseOperatorActions(opText)).toEqual([
            { verb: "note_dev", run: "CYC-1", body: body.trim() },
          ]);
        },
      ),
      { numRuns: 100 },
    );
  });

  test("validateGraphSpecs & parsePlanGraph return valid topological orderings for DAGs and reject cycles, duplicates, reserved IDs, and escaping hints", () => {
    const dagArb = fc.integer({ min: 1, max: 7 }).chain((count) =>
      fc.tuple(
        fc.constant(count),
        fc.array(fc.boolean(), {
          minLength: count * count,
          maxLength: count * count,
        }),
        fc.shuffledSubarray(
          Array.from({ length: count }, (_, i) => i),
          { minLength: count, maxLength: count },
        ),
      ),
    );

    fc.assert(
      fc.property(dagArb, ([count, edgeBits, perm]) => {
        // Construct edges strictly from smaller rank -> larger rank in `perm` so the graph is guaranteed acyclic,
        // then emit nodes in arbitrary order (index 0..count-1) to exercise topological sorting.
        const rankOf = new Map<number, number>();
        for (const [rank, nodeIdx] of perm.entries()) {
          rankOf.set(nodeIdx, rank);
        }

        const nodes: TaskNodeSpec[] = Array.from({ length: count }, (_, i) => {
          const deps: string[] = [];
          for (let j = 0; j < count; j++) {
            if (i !== j && (rankOf.get(j) ?? 0) < (rankOf.get(i) ?? 0) && edgeBits[i * count + j]) {
              deps.push(`node-${j + 1}`);
            }
          }
          return {
            id: `node-${i + 1}`,
            title: `Node ${i + 1}`,
            goal: `Goal ${i + 1}`,
            dependsOn: deps,
            filesHint: [`packages/p${i + 1}/src`],
            verify: ["bun run check"],
          };
        });

        const res = validateGraphSpecs(nodes);
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        expect(res.specs).toHaveLength(count);

        const posById = new Map(res.specs.map((s, idx) => [s.id, idx]));
        for (const spec of res.specs) {
          const myPos = posById.get(spec.id) as number;
          for (const dep of spec.dependsOn) {
            expect(posById.get(dep) as number).toBeLessThan(myPos);
          }
        }

        const planMd = `# Plan\n\n## 执行图\n\n\`\`\`json\n${JSON.stringify({ nodes })}\n\`\`\`\n`;
        const planRes = parsePlanGraph(planMd);
        expect(planRes).toEqual({ found: true, ok: true, specs: res.specs });
      }),
      { numRuns: 100 },
    );

    // Invalid graphs: cycle, duplicate ID, reserved fix-/qa- prefix, escaping filesHint
    const baseNode: TaskNodeSpec = {
      id: "step-1",
      title: "Step 1",
      goal: "Goal",
      dependsOn: [],
      filesHint: ["packages/ui/src"],
      verify: ["bun run check"],
    };
    const invalidNodeListArb = fc.oneof(
      // 2-node cycle
      fc.constant([
        { ...baseNode, id: "a", dependsOn: ["b"] },
        { ...baseNode, id: "b", dependsOn: ["a"] },
      ]),
      // Self-loop
      fc.constant([{ ...baseNode, id: "a", dependsOn: ["a"] }]),
      // Duplicate ID
      fc.constant([baseNode, { ...baseNode, title: "Dup" }]),
      // Reserved fix- or qa- prefix
      charsFrom(IDENT_LOWER, 1, 6).map((s) => [{ ...baseNode, id: `fix-${s}` }]),
      charsFrom(IDENT_LOWER, 1, 6).map((s) => [{ ...baseNode, id: `qa-${s}` }]),
      // Escaping filesHint
      charsFrom(IDENT_LOWER, 1, 6).map((s) => [{ ...baseNode, filesHint: [`../${s}`] }]),
      charsFrom(IDENT_LOWER, 1, 6).map((s) => [{ ...baseNode, filesHint: [`/abs/${s}`] }]),
      charsFrom(IDENT_LOWER, 1, 6).map((s) => [{ ...baseNode, filesHint: [`a\\${s}`] }]),
    );

    fc.assert(
      fc.property(invalidNodeListArb, (badNodes) => {
        expect(validateGraphSpecs(badNodes).ok).toBe(false);
      }),
      { numRuns: 80 },
    );
  });
});

describe("10. Stats equivalence & rollback cache invariant (computeStats, SqliteStore.stats — CYC-391)", () => {
  test("store.stats() always equals computeStats(store.eventsSync()) across commits and rolled-back transactions, with bounded rates & percentiles", () => {
    const stepArb = fc.record({
      rollback: fc.boolean(),
      runNum: fc.integer({ min: 1, max: 6 }),
      deltaSec: fc.integer({ min: 1, max: 300 }),
      ev: fc.oneof(
        fc.record({
          kind: fc.constant("claimed"),
          runKind: fc.constantFrom("dev", "research"),
        }),
        fc.constant({ kind: "verify" }),
        fc.constant({ kind: "qa_turn" }),
        fc.constant({ kind: "ci_failed" }),
        fc.constant({ kind: "round_failed" }),
        fc.constant({ kind: "blocked" }),
        fc.constant({ kind: "resumed" }),
        fc.constant({ kind: "dev_asked" }),
        fc.constant({ kind: "researched" }),
        fc.record({
          kind: fc.constant("delivered"),
          autoMerge: fc.boolean(),
        }),
        fc.constant({ kind: "operator_woken" }),
        fc.constant({ kind: "operator_note_dev" }),
        fc.constant({ kind: "operator_undo" }),
        fc.record({
          kind: fc.constant("permission_requested"),
          tool: fc.constantFrom("execute", "edit"),
          decision: fc.constantFrom("ask", "allow"),
        }),
      ),
    });

    fc.assert(
      fc.property(fc.array(stepArb, { minLength: 1, maxLength: 30 }), (steps) => {
        const dir = makeTempDir("loop-stats-prop-");
        let clockMs = Date.parse("2026-11-28T00:00:00.000Z");
        const store = SqliteStore.open(dir, () => new Date(clockMs));
        store.db.run("PRAGMA synchronous = OFF");
        try {
          for (const step of steps) {
            clockMs += step.deltaSec * 1000;
            const runKey = `CYC-${step.runNum}`;
            const { kind, ...data } = step.ev as {
              kind: string;
              [k: string]: string | number | boolean;
            };
            if (step.rollback) {
              expect(() =>
                store.transaction((tx) => {
                  tx.event(runKey, kind, data);
                  // Populate cache inside tx before aborting to test rollback invalidation (CYC-391)
                  void tx.stats();
                  throw new Error("simulated rollback");
                }),
              ).toThrow("simulated rollback");
            } else {
              store.event(runKey, kind, data);
            }

            const got = store.stats();
            const oracle = computeStats(store.eventsSync() as LoopEvent[]);
            expect(got).toEqual(oracle);

            for (const r of [
              got.autonomousCompletionRate,
              got.interventionRate,
              got.reworkRate,
              got.firstPassRate,
              got.planning.approvalRate,
            ]) {
              expect(r).toBeGreaterThanOrEqual(0);
              expect(r).toBeLessThanOrEqual(1);
            }
            expect(got.autoMerged).toBeLessThanOrEqual(got.delivered);
            expect(got.delivered).toBeLessThanOrEqual(got.runs);
            if (got.durationMs.median !== null && got.durationMs.p90 !== null) {
              expect(got.durationMs.median).toBeLessThanOrEqual(got.durationMs.p90);
            }
          }
        } finally {
          store.close();
        }
      }),
      { numRuns: 70 },
    );
  });
});
