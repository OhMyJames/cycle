// A Project's own verification commands (spec §2; DECISIONS D5, D5.1, D14, D15, D18 N2).

import { expect, test } from "bun:test";
import { parseConfigFile } from "../src/config-file.ts";
import { parseVerify, verifyArgv, verifyOutcome, withStrict } from "../src/criteria.ts";
import {
  projectAllowedText,
  readPytestSummary,
  type Verification,
  VerificationSchema,
} from "../src/verify-rules.ts";

export const PY: Verification = {
  install: ["uv", "sync", "--frozen"],
  gate: [
    ["uv", "run", "ruff", "check", "."],
    ["uv", "run", "pytest", "-q"],
  ],
  allow: [
    { argv: ["uv", "run", "pytest"], rest: "pytest-nodes", evidence: "pytest" },
    { argv: ["uv", "run", "ruff", "check"], rest: "paths" },
  ],
  guide: "测试放在 tests/ 下。",
};

test("an acceptance command must fit an allowed shape or be a gate command", () => {
  const cases: [string, boolean][] = [
    ["uv run pytest tests", true],
    ["uv run pytest tests/test_a.py tests/test_b.py", true],
    ["uv run pytest tests/test_a.py::test_x", true],
    ["uv run pytest tests/test_a.py::TestA::test_x", true],
    ["uv run ruff check src/a.py", true],
    ["uv run ruff check .", true],
    ["uv run pytest -q", true],
    ["uv run pytest", false],
    ["uv run pytest ../x", false],
    ["uv run pytest /abs", false],
    ["uv run pytest -k x", false],
    ["uv run pytest tests/a.py::test_x[1]", false],
    ["uv run pytest tests/a.py::", false],
    ["uv run pytest tests/a.py::1x", false],
    ["uv run ruff check", false],
    ["uv run ruff check . --fix", false],
    ["uv run pytest tests; rm -rf /", false],
    ["bun run check", false],
    ["bun test ./a.test.ts", false],
  ];
  for (const [command, ok] of cases)
    expect([command, parseVerify(command, PY) !== undefined]).toEqual([command, ok]);
  expect(verifyArgv(["uv run pytest tests", "bun run check"], PY)).toEqual({
    ok: false,
    rejected: ["bun run check"],
  });
  expect(verifyArgv(["uv run pytest tests"], PY)).toEqual({
    ok: true,
    argv: [["uv", "run", "pytest", "tests"]],
  });
});

test("withStrict leaves a Project's commands alone", () => {
  const argv = ["bun", "run", "test:integration", "web"];
  expect(withStrict(argv, { ...PY, gate: [argv] })).toEqual(argv);
});

test("pytest evidence: some test must have passed (D14)", () => {
  const ok = (output: string) => ({ code: 0, output, timedOut: false });
  const pytest = ["uv", "run", "pytest", "tests"];
  expect(verifyOutcome(pytest, ok("..\n3 passed, 1 skipped in 0.12s\n"), PY)).toEqual({
    failed: false,
    note: "3 passed, 1 skipped\n",
  });
  expect(verifyOutcome(pytest, ok("===== 3 passed in 0.12s =====\n"), PY)).toEqual({
    failed: false,
    note: "",
  });
  expect(verifyOutcome(pytest, ok("===== 0 passed, 2 skipped in 0.1s =====\n"), PY)).toEqual({
    failed: true,
    note: "0 passed, 2 skipped：没有测试通过\n",
  });
  expect(verifyOutcome(pytest, ok("====== 2 skipped in 0.1s ======"), PY).failed).toBe(true);
  expect(verifyOutcome(pytest, ok("all good"), PY)).toEqual({
    failed: true,
    note: "输出里没有 pytest 汇总行，无法确认有测试跑过\n",
  });
  // Colour codes are taken out first.
  expect(
    readPytestSummary("\u001b[32m\u001b[1m5 passed\u001b[0m\u001b[32m in 1.02s\u001b[0m"),
  ).toEqual({
    passed: 5,
    skipped: 0,
  });
  // The gate's own pytest is covered by the prefix too.
  expect(verifyOutcome(["uv", "run", "pytest", "-q"], ok("no tests ran in 0.01s"), PY).failed).toBe(
    true,
  );
  // A shape without evidence: the exit code alone.
  expect(verifyOutcome(["uv", "run", "ruff", "check", "."], ok(""), PY)).toEqual({
    failed: false,
    note: "",
  });
  expect(verifyOutcome(pytest, { code: 1, output: "", timedOut: false }, PY).failed).toBe(true);
});

test("the allowed commands read as one line", () => {
  expect(projectAllowedText(PY)).toBe(
    "uv run pytest <path>[::test], uv run ruff check <path>, uv run ruff check ., uv run pytest -q",
  );
});

const entry = (verification: unknown) =>
  JSON.stringify({
    repoRoot: "/r",
    projectKey: "HUB",
    stateDir: "/s",
    planKey: "k",
    verification,
  });

test("loop.json takes a verification section and keeps it", () => {
  expect(parseConfigFile(entry(PY)).verification).toEqual(PY);
  expect(parseConfigFile(entry(undefined)).verification).toBeUndefined();
});

test("a verification section that could run anything is refused, naming the Project and the field", () => {
  const bad =
    (allow: unknown[], more: Record<string, unknown> = {}) =>
    () =>
      parseConfigFile(entry({ gate: [["uv", "run", "pytest"]], allow, ...more }));
  const shape = (argv: string[]) => ({ argv, rest: "none" });
  for (const argv of [
    ["sh", "x"],
    ["bash"],
    ["zsh", "-c"],
    ["env", "pytest"],
    ["sudo", "pytest"],
    ["xargs", "pytest"],
    ["python", "-c"],
    ["uv", "run", "python3", "-m", "pytest"],
    ["uv", "run"],
    ["poetry", "run"],
    ["pipx", "run"],
    ["npx"],
  ])
    expect(bad([shape(argv)])).toThrow(/Project HUB: invalid verification\.allow\.0\.argv/);
  expect(bad([{ argv: ["uv", "run", "pytest"], rest: "anything" }])).toThrow(
    /verification\.allow\.0\.rest/,
  );
  expect(bad([{ argv: ["uv", "run", "pytest"], rest: "none", evidence: "junit" }])).toThrow(
    /verification\.allow\.0\.evidence/,
  );
  expect(bad([shape(["uv", "run", "pytest;rm"])])).toThrow(/verification\.allow\.0\.argv\.2/);
  expect(() => parseConfigFile(entry({ allow: [shape(["uv", "run", "pytest"])] }))).toThrow(
    /verification\.gate/,
  );
  expect(bad([], {})).toThrow(/verification\.allow/);
  expect(bad([shape(["uv", "run", "pytest"])], { guide: "x".repeat(2001) })).toThrow(
    /verification\.guide/,
  );
  expect(bad([shape(["uv", "run", "pytest"])], { extra: 1 })).toThrow(/verification/);
  expect(VerificationSchema.safeParse(PY).success).toBe(true);
});
