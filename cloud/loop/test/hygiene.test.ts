import { expect, test } from "bun:test";
import {
  buildGraph,
  collectGraphHints,
  findStrayArtifacts,
  formatUnexpectedFilesNotice,
  unexpectedChangedFiles,
} from "../src/graph.ts";
import { qaBrief, reviewBrief, reviewContextBrief } from "../src/prompts/index.ts";
import { loadRoles } from "../src/roles.ts";
import type { Exec } from "../src/types.ts";
import { type DepsInput as Deps, Pipeline } from "./exec-workspace.ts";
import { fourDocs, fullFlowIssue, setupFullFlow } from "./full-flow-helpers.ts";
import { done, issue, makeExec, PASS, REVIEW_MERGE } from "./helpers.ts";

const ROLES = loadRoles();

test("findStrayArtifacts catches sed -i backups, patch/editor artifacts, and OS metadata while ignoring normal files", () => {
  expect(
    findStrayArtifacts([
      "docs/protocol.md",
      "docs/protocol.md-e",
      "cloud/loop/src/hygiene.ts",
      "cloud/loop/src/hygiene.ts-e",
      "src/app.orig",
      "src/app.rej",
      "src/app.bak",
      ".foo.swp",
      "notes.md~",
      ".DS_Store",
      "packages/ui/.DS_Store",
      "assets/Thumbs.db",
      "scripts/foo-e",
    ]),
  ).toEqual([
    "docs/protocol.md-e",
    "cloud/loop/src/hygiene.ts-e",
    "src/app.orig",
    "src/app.rej",
    "src/app.bak",
    ".foo.swp",
    "notes.md~",
    ".DS_Store",
    "packages/ui/.DS_Store",
    "assets/Thumbs.db",
  ]);
});

test("unexpectedChangedFiles matches exact paths, directory prefixes, and globs without false prefix matches", () => {
  const graph = buildGraph(
    "CYC-1",
    "plan_doc",
    [
      {
        id: "n1",
        title: "core",
        goal: "g",
        dependsOn: [],
        filesHint: ["./cloud/loop/src/", "docs/protocol.md", "cloud/loop/test/*.test.ts"],
        verify: ["bun run check"],
      },
    ],
    "2026-11-29T00:00:00.000Z",
  );
  expect(collectGraphHints(graph)).toEqual([
    "cloud/loop/src",
    "docs/protocol.md",
    "cloud/loop/test/*.test.ts",
  ]);
  expect(
    unexpectedChangedFiles(
      [
        "cloud/loop/src/hygiene.ts",
        "cloud/loop/src/flows/dev/qa.ts",
        "docs/protocol.md",
        "cloud/loop/test/hygiene.test.ts",
        "cloud/loop/src2/sibling.ts",
        "packages/ui/stray.tsx",
      ],
      graph,
    ).unexpected,
  ).toEqual(["cloud/loop/src2/sibling.ts", "packages/ui/stray.tsx"]);
});

test("unexpectedChangedFiles returns empty when the graph is absent or has no filesHint", () => {
  const noHints = buildGraph(
    "CYC-1",
    "single",
    [
      {
        id: "n1",
        title: "single",
        goal: "g",
        dependsOn: [],
        filesHint: [],
        verify: ["bun run check"],
      },
    ],
    "2026-11-29T00:00:00.000Z",
  );
  expect(unexpectedChangedFiles(["any/file.ts"], undefined).unexpected).toEqual([]);
  expect(unexpectedChangedFiles(["any/file.ts"], noHints).unexpected).toEqual([]);
  const rootHint = buildGraph(
    "CYC-1",
    "plan_doc",
    [
      {
        id: "n1",
        title: "root",
        goal: "g",
        dependsOn: [],
        filesHint: ["."],
        verify: ["bun run check"],
      },
    ],
    "2026-11-29T00:00:00.000Z",
  );
  expect(
    unexpectedChangedFiles(["cloud/loop/src/hygiene.ts", "README.md"], rootHint).unexpected,
  ).toEqual([]);
  expect(formatUnexpectedFilesNotice([])).toBe("");
});

test("qaBrief and reviewBrief include the out-of-hint notice only when unexpectedFiles is non-empty", () => {
  const qaPlain = qaBrief(ROLES.qa.instructions, issue(), [], "diff", "checks");
  expect(qaPlain).not.toContain("outside the Task Graph's declared filesHint");

  const qaFlagged = qaBrief(
    ROLES.qa.instructions,
    issue(),
    [],
    "diff",
    "checks",
    [],
    undefined,
    undefined,
    undefined,
    ["packages/ui/unrelated.tsx"],
  );
  expect(qaFlagged).toContain("outside the Task Graph's declared filesHint");
  expect(qaFlagged).toContain("- packages/ui/unrelated.tsx");

  const revPlain = reviewBrief(
    ROLES.review.instructions,
    issue(),
    "https://github.com/o/r/pull/1",
    [],
    "diff",
    ["check"],
  );
  expect(revPlain).not.toContain("outside the Task Graph's declared filesHint");

  const revFlagged = reviewContextBrief(
    ROLES.review.instructions,
    {
      kind: "ticket",
      issue: issue(),
      criteria: [],
      resolvedFiles: [],
      unexpectedFiles: ["packages/ui/unrelated.tsx"],
    },
    "https://github.com/o/r/pull/1",
    "diff",
    ["check"],
  );
  expect(revFlagged).toContain("outside the Task Graph's declared filesHint");
  expect(revFlagged).toContain("- packages/ui/unrelated.tsx");
});

const hintedPlan = `# Plan

## 执行图

\`\`\`json
{
  "nodes": [
    {
      "id": "n1",
      "title": "实现检查",
      "goal": "在 cloud/loop/src 新增逻辑",
      "dependsOn": [],
      "filesHint": ["cloud/loop/src/", "cloud/loop/test/"],
      "verify": ["bun test ./cloud/loop/test/hygiene.test.ts"]
    }
  ]
}
\`\`\`
`;

test("whole-item verify rejects stray backup artifacts before running test layers and returns them to Dev", async () => {
  const s = await setupFullFlow([fullFlowIssue()], fourDocs(), {
    dev: [
      done("<progress>done: wrote code\nnext: verify</progress>"),
      done("<progress>done: removed stray backup file\nnext: verify</progress>"),
    ],
    qa: [done(PASS)],
    review: [done(REVIEW_MERGE)],
  });
  s.tracker.docContent[103] = hintedPlan;
  let strayPresent = true;
  let checkRuns = 0;
  let checksWhileStray = 0;
  const baseExec = makeExec(s.world);
  const exec: Exec = async (argv, o) => {
    if (argv[0] === "git" && argv.includes("--name-only")) {
      return {
        code: 0,
        output: strayPresent
          ? "cloud/loop/src/hygiene.ts\ndocs/protocol.md-e\n"
          : "cloud/loop/src/hygiene.ts\n",
        timedOut: false,
      };
    }
    if (argv.join(" ") === "bun run check") {
      checkRuns++;
      if (strayPresent) checksWhileStray++;
    }
    return baseExec(argv, o);
  };
  const origTurn = s.sessions.turn.bind(s.sessions);
  let devTurns = 0;
  s.sessions.turn = async (sessionId, prompt, options) => {
    if (options.role === "dev") {
      devTurns++;
      if (devTurns === 2) {
        expect(prompt).toContain("docs/protocol.md-e");
        strayPresent = false;
      }
    }
    return origTurn(sessionId, prompt, options);
  };

  const pipeline = new Pipeline({
    config: { ...s.cfg, maxFixRounds: 3, maxVerifyRetries: 0 },
    tracker: s.tracker,
    sessions: s.sessions,
    exec,
    store: s.store,
    clock: { now: () => new Date("2026-11-29T00:00:00Z") },
    log: () => {},
    env: { PATH: "/bin", GH_TOKEN: "secret", AUTO_LOOP_PLAN_KEY: "k" },
    sleep: async () => {},
    stopped: () => false,
  } as Deps);

  expect((await pipeline.step()).status).toBe("delivered");
  // The first whole-verify failed on the stray file before running testLayers (`bun run check`), so zero checks ran
  // while the stray file was present, and only the clean second pass ran `bun run check`.
  expect(devTurns).toBe(2);
  expect(checksWhileStray).toBe(0);
  expect(checkRuns).toBe(1);
});

test("QA and PR review both receive the out-of-hint file list when changed files leave filesHint", async () => {
  const s = await setupFullFlow([fullFlowIssue()], fourDocs(), {
    dev: [done()],
    qa: [done(PASS)],
    review: [done(REVIEW_MERGE)],
  });
  s.tracker.docContent[103] = hintedPlan;
  const baseExec = makeExec(s.world);
  const exec: Exec = async (argv, o) => {
    if (argv[0] === "git" && argv.includes("--name-only")) {
      return {
        code: 0,
        output: "cloud/loop/src/hygiene.ts\npackages/ui/extra.tsx\n",
        timedOut: false,
      };
    }
    return baseExec(argv, o);
  };

  const pipeline = new Pipeline({
    config: { ...s.cfg, maxFixRounds: 3, maxVerifyRetries: 0 },
    tracker: s.tracker,
    sessions: s.sessions,
    exec,
    store: s.store,
    clock: { now: () => new Date("2026-11-29T00:00:00Z") },
    log: () => {},
    env: { PATH: "/bin", GH_TOKEN: "secret", AUTO_LOOP_PLAN_KEY: "k" },
    sleep: async () => {},
    stopped: () => false,
  } as Deps);

  expect((await pipeline.step()).status).toBe("delivered");
  const qaPrompt = s.sessions.prompts.find((p) => p.role === "qa")?.prompt ?? "";
  const reviewPrompt = s.sessions.prompts.find((p) => p.role === "review")?.prompt ?? "";
  expect(qaPrompt).toContain("outside the Task Graph's declared filesHint");
  expect(qaPrompt).toContain("- packages/ui/extra.tsx");
  expect(qaPrompt).not.toContain("- cloud/loop/src/hygiene.ts");
  expect(reviewPrompt).toContain("outside the Task Graph's declared filesHint");
  expect(reviewPrompt).toContain("- packages/ui/extra.tsx");
  expect(reviewPrompt).not.toContain("- cloud/loop/src/hygiene.ts");
});

test("whole-item verify allows a cleanup branch that deletes a stray artifact from the base branch", async () => {
  const s = await setupFullFlow([fullFlowIssue()], fourDocs(), {
    dev: [done("<progress>done: deleted stray backup\nnext: verify</progress>")],
    qa: [done(PASS)],
    review: [done(REVIEW_MERGE)],
  });
  s.tracker.docContent[103] = hintedPlan;
  const baseExec = makeExec(s.world);
  const exec: Exec = async (argv, o) => {
    if (argv[0] === "git" && argv.includes("--name-only")) {
      // Base diff includes the deleted stray file, while ACMR (still present in HEAD) does not.
      return {
        code: 0,
        output: argv.includes("--diff-filter=ACMR") ? "" : "docs/protocol.md-e\n",
        timedOut: false,
      };
    }
    return baseExec(argv, o);
  };

  const pipeline = new Pipeline({
    config: { ...s.cfg, maxFixRounds: 3, maxVerifyRetries: 0 },
    tracker: s.tracker,
    sessions: s.sessions,
    exec,
    store: s.store,
    clock: { now: () => new Date("2026-11-29T00:00:00Z") },
    log: () => {},
    env: { PATH: "/bin", GH_TOKEN: "secret", AUTO_LOOP_PLAN_KEY: "k" },
    sleep: async () => {},
    stopped: () => false,
  } as Deps);

  expect((await pipeline.step()).status).toBe("delivered");
});

test("unexpectedChangedFiles decodes git C-quoted UTF-8 paths before matching filesHint", () => {
  const graph = buildGraph(
    "CYC-1",
    "plan_doc",
    [
      {
        id: "n1",
        title: "core",
        goal: "g",
        dependsOn: [],
        filesHint: ["cloud/loop/src/"],
        verify: ["bun run check"],
      },
    ],
    "2026-11-29T00:00:00.000Z",
  );
  expect(
    unexpectedChangedFiles(
      ['"cloud/loop/src/\\346\\243\\200.ts"', '"packages/ui/\\346\\243\\200.tsx"'],
      graph,
    ).unexpected,
  ).toEqual(["packages/ui/检.tsx"]);
});
