// 夹具测试：每项对应写单检查的一条规则。
// 用一个临时 git 仓库（带本地 bare origin）+ 系统 pytest，Loop 的函数从 LOOP_SRC 引入。
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, check, draftSha256, sha256 } from "../scripts/check.ts";

// 跑验收命令的用例要系统里有 pytest；没有就明确跳过，不当成失败。
const HAS_PYTEST = Bun.which("pytest") !== null;
const runs = test.skipIf(!HAS_PYTEST);

const LOOP_SRC = process.env.LOOP_SRC ?? join(import.meta.dir, "../../../../cloud/loop/src");
let root = "";
let repo = "";

const sh = (cmd: string[], cwd: string) => {
  const r = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString();
};

const VERIFICATION = {
  gate: [["pytest", "-q"]],
  allow: [
    { argv: ["pytest"], rest: "pytest-nodes", evidence: "pytest" },
    { argv: ["nosuchtool-loop-intake"], rest: "none" },
  ],
};

const setup = (settings: Record<string, unknown>, name = "p"): string => {
  const dir = mkdtempSync(join(root, "cfg-"));
  writeFileSync(join(dir, "settings.json"), JSON.stringify(settings));
  writeFileSync(
    join(dir, "projects.json"),
    JSON.stringify({
      loopSrc: LOOP_SRC,
      projects: [{ name, projectKey: "FIX", repoRoot: repo, settingsFile: "settings.json" }],
    }),
  );
  return join(dir, "projects.json");
};
const baseSettings = { verification: VERIFICATION };


// 小档正文：照 cycle-workflow 的 Feature 节名和顺序。每个验证命令点名一个验收。
const small = (criteria: string[], opts: { skip?: string; extra?: string[] } = {}): string =>
  [
    "卡片上显示发布时间，方便用户看版本。",
    "",
    "## 背景与证据",
    "- 现在卡片只显示压缩后的版本号。（代码现状）",
    "- 用户读不出是哪天发布的。（用户反馈）",
    "",
    "## 范围",
    "- 卡片显示北京时间的发布时间。",
    "",
    "## 非目标",
    "- 后端和接口不动。",
    "",
    ...(opts.skip === "涉及面" ? [] : ["## 涉及面", "- web/app/rules.js: add a pure function liveStamp(row).", ...(opts.extra ?? []), ""]),
    "## 验收标准",
    ...criteria.map((c, i) => `${i + 1}. 第 ${i + 1} 条结果可见。验证：\`${c}\``),
    "",
  ].join("\n");

const node = (id: string, verify: string[], extra: Record<string, unknown> = {}) => ({
  id,
  title: `节点 ${id} 做完`,
  goal: `Do ${id}.`,
  verify,
  ...extra,
});
const plan = (nodes: unknown) =>
  ["## 执行图", "", "```json", typeof nodes === "string" ? nodes : JSON.stringify({ nodes }), "```", ""].join("\n");

const largeBody = [
  "## 概述",
  "用户发消息时可附带图片，图片原样送达模型。",
  "",
  "## 档位判定",
  "涉及协议，并且跨接入层和服务端两个以上模块。",
  "",
  "## 文档清单",
  "- [ ] [CYC-<编号>] Intent",
  "- [ ] [CYC-<编号>] Spec",
  "- [ ] [CYC-<编号>] Design",
  "- [ ] [CYC-<编号>] Plan",
  "",
].join("\n");
const spec = (criteria: string[]) =>
  ["## 验收标准", ...criteria.map((c, i) => `${i + 1}. 第 ${i + 1} 条结果可见。验证：\`${c}\``), ""].join("\n");
const large = (criteria: string[], planMd: string, over: Record<string, unknown> = {}) => ({
  tier: "large" as const,
  project: "p",
  type: "feature" as const,
  title: "t",
  description: largeBody,
  docs: {
    intent: "让用户在聊天里发图片，图片能到模型。成功是模型能看到图。不做历史展示。",
    spec: spec(criteria),
    design: "## Surface\n- protocol: submit accepts images.\n",
    plan: planMd,
  },
  ...over,
});
const confirmed = <T extends { tier?: string; description: string; docs?: unknown }>(d: T) => ({
  ...d,
  confirmedSha256: draftSha256(d as never),
});

const draft = (description: string) => ({
  project: "p",
  type: "feature" as const,
  title: "t",
  description,
  confirmedSha256: sha256(description),
});

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "loop-intake-test-"));
  const origin = join(root, "origin.git");
  repo = join(root, "repo");
  sh(["git", "init", "--quiet", "--bare", "-b", "main", origin], root);
  sh(["git", "init", "--quiet", "-b", "main", repo], root);
  sh(["mkdir", "tests"], repo);
  writeFileSync(join(repo, "tests", "test_old.py"), "def test_ok():\n    assert True\n");
  writeFileSync(
    join(repo, "tests", "test_skip.py"),
    "import pytest\n\n@pytest.mark.skip\ndef test_a():\n    pass\n\n@pytest.mark.skip\ndef test_b():\n    pass\n",
  );
  writeFileSync(join(repo, "tests", "test_slow.py"), "import time\n\ndef test_slow():\n    time.sleep(10)\n");
  writeFileSync(
    join(repo, "tests", "test_env_probe.py"),
    "import os\n\ndef test_probe_not_inherited():\n    assert 'INTAKE_LEAK_PROBE' not in os.environ\n    assert os.environ.get('UV_CACHE_DIR') == '/tmp/x'\n",
  );
  writeFileSync(join(repo, "tests", "test_red.py"), "def test_floor():\n    assert 0 == 1\n");
  sh(["git", "add", "."], repo);
  sh(["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "init"], repo);
  sh(["git", "remote", "add", "origin", origin], repo);
  sh(["git", "push", "--quiet", "origin", "main"], repo);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

runs("R1：门禁命令写成验收 → fake，点名第 1 条", async () => {
  const r = await check(draft(small(["pytest -q"])), setup(baseSettings), true);
  expect(r.decision).toBe("rejected");
  expect(r.results.find((x) => x.n === 1)).toMatchObject({ verdict: "fake", rule: "R1" });
});

runs("R3：指向还不存在的用例 → red；R2：main 上已通过 → fake", async () => {
  const d = draft(small(["pytest tests/test_x.py::test_new", "pytest tests/test_old.py::test_ok"]));
  const r = await check(d, setup(baseSettings), true);
  expect(r.results.find((x) => x.n === 1)).toMatchObject({ verdict: "red", rule: "R3" });
  expect(r.results.find((x) => x.n === 2)).toMatchObject({ verdict: "fake", rule: "R2" });
  expect(r.decision).toBe("rejected");
});

runs("R3：全部跳过 → red", async () => {
  const r = await check(draft(small(["pytest tests/test_skip.py"])), setup(baseSettings), true);
  expect(r.results.find((x) => x.n === 1)?.verdict).toBe("red");
  expect(r.results.find((x) => x.n === 1)?.note).toContain("0 passed");
});

runs("R4：找不到可执行文件 / 装依赖失败 / 超时 → unverified", async () => {
  const nf = await check(draft(small(["nosuchtool-loop-intake"])), setup(baseSettings), true);
  expect(nf.results.find((x) => x.n === 1)).toMatchObject({ verdict: "unverified", rule: "R4" });
  expect(nf.decision).toBe("needs_human");

  const inst = await check(
    draft(small(["pytest tests/test_red.py::test_floor"])),
    setup({ ...baseSettings, verification: { ...VERIFICATION, install: ["false"] } }),
    true,
  );
  expect(inst.results.every((x) => x.verdict === "unverified")).toBe(true);
  expect(inst.results[0]?.note).toContain("装依赖失败");

  const slow = await check(
    draft(small(["pytest tests/test_slow.py"])),
    setup({ ...baseSettings, tuning: { commandTimeoutMinutes: 0.03 } }),
    true,
  );
  expect(slow.results.find((x) => x.n === 1)).toMatchObject({ verdict: "unverified", note: expect.stringContaining("超时") });
}, 30_000);

test("预检：命令不在白名单、缺「非目标」→ 转述 Loop 的 reasons", async () => {
  const notAllowed = await check(draft(small(["rm -rf tests"])), setup(baseSettings), false);
  expect(notAllowed.decision).toBe("rejected");
  expect(notAllowed.format.reasons.join("\n")).toContain("预检：Criterion 1");

  const noSection = await check(
    draft(small(["pytest tests/test_red.py::test_floor"]).replace("## 非目标\n- 后端和接口不动。\n", "")),
    setup(baseSettings),
    false,
  );
  expect(noSection.format.reasons.join("\n")).toContain("非目标");
});

test("小档反例：代码痕迹、缺出处、涉及面超 5 行、带执行图 → rejected，点名哪一条", async () => {
  const ok = small(["pytest tests/test_red.py::test_floor"]);
  const bad: [string, string][] = [
    [ok.replace("- 卡片显示北京时间的发布时间。", "- 在 web/app/rules.js 里加函数。"), "路径"],
    [ok.replace("- 卡片显示北京时间的发布时间。", "- 卡片调用 liveStamp 显示时间。"), "标识符"],
    [ok.replace("- 后端和接口不动。", "- 回退提交 954f6607。"), "提交号"],
    [ok.replace("- 后端和接口不动。", "- 不动 D12 已定的口径。"), "编号"],
    [ok.replace("第 1 条结果可见。", "第 1 条看 `rules` 的结果。"), "反引号"],
    [ok.replace("（用户反馈）", ""), "缺出处"],
    [ok.replace("（代码现状）", "（我觉得）"), "缺出处"],
    [ok.replace("liveStamp(row).", "liveStamp(row).\n- b\n- c\n- d\n- e\n- f"), "「涉及面」6 行"],
    [`${ok}\n## 执行图\n\n\`\`\`json\n{"nodes":[]}\n\`\`\`\n`, "不写「## 执行图」"],
    [ok.replace("卡片上显示发布时间，方便用户看版本。\n\n", ""), "缺首段"],
    [ok.replace("## 范围\n", "## 范围\n- b\n- c\n- d\n- e\n- f\n"), "「范围」6 条"],
    [ok.replace("卡片显示北京时间的发布时间。", "卡".repeat(130)), "最多 120 字"],
    [ok.replace(/验证：`[^`]*`/, ""), "末尾要写「验证"],
  ];
  for (const [text, needle] of bad) {
    const r = await check(draft(text), setup(baseSettings), false);
    expect(r.decision).toBe("rejected");
    expect(r.format.reasons.join("\n")).toContain(needle);
  }
});

test("小档：验收命令里的代码和涉及面不算代码痕迹；Project 没开 graphFromIssueBody 也照写", async () => {
  const r = await check(draft(small(["pytest tests/test_red.py::test_floor"], { extra: ["- tests/test_x.py (new)"] })), setup(baseSettings), false);
  expect(r.format.reasons).toEqual([]);
  expect(r.tier).toBe("small");
});

// 初稿：只到「非目标」，涉及面和验收标准交给 Loop 的规划节点补。
const roughDraft = small([], { skip: "涉及面" }).replace(/\n## 验收标准\n/, "\n");

test("小档初稿：不写涉及面和验收标准也能过，没有命令要跑", async () => {
  const r = await check(draft(roughDraft), setup(baseSettings), true);
  expect(r.format.reasons).toEqual([]);
  expect(r.results).toEqual([]);
  expect(r.decision).toBe("ok");
  expect(r.mainSha).toBeNull();
  expect(r.finalDescription).toContain("## 写单检查");
  expect(r.finalDescription?.startsWith(roughDraft.replace(/\s+$/, ""))).toBe(true);
});

test("小档初稿：人话检查照查，产品和运营看不懂的照样拒", async () => {
  const bad: [string, string][] = [
    [roughDraft.replace("- 卡片显示北京时间的发布时间。", "- 在 web/app/rules.js 里加函数。"), "路径"],
    [roughDraft.replace("- 卡片显示北京时间的发布时间。", "- 卡片调用 liveStamp 显示时间。"), "标识符"],
    [roughDraft.replace("卡片上显示发布时间，方便用户看版本。", "改 `rules` 的显示。"), "反引号"],
    [roughDraft.replace("（用户反馈）", ""), "缺出处"],
    [roughDraft.replace("## 非目标\n- 后端和接口不动。\n", ""), "缺「## 非目标」"],
    [roughDraft.replace("卡片上显示发布时间，方便用户看版本。\n\n", ""), "缺首段"],
  ];
  for (const [text, needle] of bad) {
    const r = await check(draft(text), setup(baseSettings), false);
    expect(r.decision).toBe("rejected");
    expect(r.format.reasons.join("\n")).toContain(needle);
  }
});

test("大档执行图：缺节、坏 JSON、依赖不存在、成环、fix- 前缀、没 verify → rejected", async () => {
  const crit = ["pytest tests/test_red.py::test_floor"];
  const cases: [string, string][] = [
    ["## 顺序\n先做 a。\n", "缺「## 执行图」"],
    [plan("{ nodes: ["), "not valid JSON"],
    [plan([node("a", ["pytest tests/test_red.py"], { dependsOn: ["zz"] })]), "unknown node"],
    [plan([node("a", ["pytest tests/test_red.py"], { dependsOn: ["b"] }), node("b", ["pytest tests/test_red.py"], { dependsOn: ["a"] })]), "cycle"],
    [plan([node("fix-1", ["pytest tests/test_red.py"])]), "fix-"],
    [plan([node("a", [])]), "at least one verify"],
    [plan([{ id: "a", title: "做完", verify: ["pytest tests/test_red.py"] }]), "goal"],
  ];
  for (const [planMd, needle] of cases) {
    const r = await check(confirmed(large(crit, planMd)), setup(baseSettings), false);
    expect(r.decision).toBe("rejected");
    expect(r.format.reasons.join("\n")).toContain(needle);
  }
});

test("大档：缺文档、Spec 没有验收、节点标题带代码或太长、Intent 带路径 → rejected", async () => {
  const crit = ["pytest tests/test_red.py::test_floor"];
  const good = plan([node("a", crit)]);
  const noDesign = large(crit, good);
  (noDesign.docs as { design: string }).design = "  ";
  expect((await check(confirmed(noDesign), setup(baseSettings), false)).format.reasons.join("\n")).toContain("四份文档");

  const noCrit = await check(confirmed(large([], good)), setup(baseSettings), false);
  expect(noCrit.format.reasons.join("\n")).toContain("完整流程预检");

  const titles: [string, string][] = [
    ["改 rules.js 里的函数", "文件名"],
    ["字".repeat(41), "最多 40 字"],
    ["Add liveStamp", "要用中文人话"],
    ["a", "不能等于 id"],
  ];
  for (const [title, needle] of titles) {
    const r = await check(confirmed(large(crit, plan([node("a", crit, { title })]))), setup(baseSettings), false);
    expect(r.format.reasons.join("\n")).toContain(needle);
  }

  const intent = large(crit, good);
  intent.docs.intent = "改 packages/kernel/src/host.ts 让图能送达。";
  expect((await check(confirmed(intent), setup(baseSettings), false)).format.reasons.join("\n")).toContain("Intent 有代码痕迹");

  const specPath = large(["pytest tests/test_red.py::test_floor"], good);
  specPath.docs.spec = "## 验收标准\n1. 函数 liveStamp 返回北京时间。验证：`pytest tests/test_red.py::test_floor`\n";
  expect((await check(confirmed(specPath), setup(baseSettings), false)).format.reasons.join("\n")).toContain("Spec 验收第 1 条有代码痕迹");

  const withGraph = large(crit, good, { description: `${largeBody}\n## 执行图\n\n\`\`\`json\n{"nodes":[]}\n\`\`\`\n` });
  expect((await check(confirmed(withGraph), setup(baseSettings), false)).format.reasons.join("\n")).toContain("Plan 文档");
});

runs("大档节点 verify：门禁命令 → R1，main 上已通过 → R2，点名节点；验收来自 Spec", async () => {
  const d = large(
    ["pytest tests/test_red.py::test_floor"],
    plan([node("a", ["pytest -q"]), node("b", ["pytest tests/test_old.py::test_ok"], { dependsOn: ["a"] })]),
  );
  const r = await check(confirmed(d), setup(baseSettings), true);
  expect(r.tier).toBe("large");
  expect(r.results.find((x) => x.node === "a")).toMatchObject({ verdict: "fake", rule: "R1" });
  expect(r.results.find((x) => x.node === "b")).toMatchObject({ verdict: "fake", rule: "R2" });
  expect(r.checkSection).toContain("节点 b：写虚");
});

test("正文改过、文档改过、自带写单检查 → rejected", async () => {
  const good = small(["pytest tests/test_red.py::test_floor"]);
  const changed = await check({ ...draft(good), description: `${good}\n多一行` }, setup(baseSettings), false);
  expect(changed.format.reasons.join("\n")).toContain("sha256");
  const own = await check(draft(`${good}\n## 写单检查\n- x\n`), setup(baseSettings), false);
  expect(own.format.reasons.join("\n")).toContain("写单检查");
  const crit = ["pytest tests/test_red.py::test_floor"];
  const c = confirmed(large(crit, plan([node("a", crit)])));
  c.docs.design = `${c.docs.design}多一行`;
  expect((await check(c, setup(baseSettings), false)).format.reasons.join("\n")).toContain("sha256");
});

runs("合法小档：ok；写入正文预检和草稿一致；工作区不动", async () => {
  const before = sh(["git", "status", "--porcelain"], repo) + sh(["git", "stash", "list"], repo);
  const branches = sh(["git", "branch", "--list"], repo);
  const d = draft(small(["pytest tests/test_red.py::test_floor", "pytest tests/test_x.py::test_new"]));
  const r = await check(d, setup(baseSettings), true);
  expect(r.decision).toBe("ok");
  expect(r.mainSha).toMatch(/^[0-9a-f]{7,}$/);
  expect(r.uncovered).toEqual([]);
  expect(r.finalSha256).toBe(sha256(r.finalDescription as string));

  const { preflight } = await import(join(LOOP_SRC, "preflight.ts"));
  const pre = preflight(
    { id: 0, typeId: 1, description: r.finalDescription },
    { maxCriteria: 12, featureTypeId: 1, bugTypeId: 2, verification: VERIFICATION },
  );
  expect(pre.ok).toBe(true);
  expect(pre.specs).toHaveLength(2);

  expect(sh(["git", "status", "--porcelain"], repo) + sh(["git", "stash", "list"], repo)).toBe(before);
  expect(sh(["git", "branch", "--list"], repo)).toBe(branches);
  expect(sh(["git", "worktree", "list"], repo).trim().split("\n")).toHaveLength(1);
});

runs("合法大档：ok；提示没被节点覆盖的验收", async () => {
  const d = large(
    ["pytest tests/test_red.py::test_floor", "pytest tests/test_x.py::test_new"],
    plan([node("floor", ["pytest tests/test_red.py::test_floor"], { filesHint: ["app/x.py"] })]),
  );
  const r = await check(confirmed(d), setup(baseSettings), true);
  expect(r.decision).toBe("ok");
  expect(r.uncovered).toEqual([2]);
  expect(r.finalDescription).toContain("## 写单检查");
});

const fixture = (name: string) => JSON.parse(readFileSync(join(import.meta.dir, "fixtures", name), "utf8"));
const exampleSettings = () => fixture("settings-example.json");
const largeDraft = (over: { description?: string } = {}) => {
  const f = fixture("large.json");
  return confirmed({
    tier: "large" as const,
    project: "p",
    type: "feature" as const,
    title: f.title,
    description: over.description ?? f.body,
    docs: { intent: f.intent, spec: f.spec, design: f.design, plan: f.plan },
  });
};

test("样例：small.json 是合法小档，large.json 是合法大档（只查格式）", async () => {
  const s = fixture("small.json");
  const r = await check({ ...draft(s.body), title: s.title }, setup(exampleSettings()), false);
  expect(r.format.reasons).toEqual([]);
  const l = await check(largeDraft(), setup(exampleSettings()), false);
  expect(l.format.reasons).toEqual([]);
});

test("样例反例：大档概述带路径、档位判定没写命中哪条；小档缺出处、涉及面超 5 行、带执行图", async () => {
  const f = fixture("large.json");
  const withPath = await check(largeDraft({ description: f.body.replace("成员可以", "在 server/pins.py 里让成员可以") }), setup(exampleSettings()), false);
  expect(withPath.format.reasons.join("\n")).toContain("路径");
  const noTier = await check(
    largeDraft({ description: f.body.replace("涉及协议（消息多一个置顶状态），并且跨服务端和界面两个以上模块。", "这是大单。") }),
    setup(exampleSettings()),
    false,
  );
  expect(noTier.format.reasons.join("\n")).toContain("命中了哪一条");
  const noPlan = await check(largeDraft({ description: f.body.replace(/^.*\] Plan.*$/m, "") }), setup(exampleSettings()), false);
  expect(noPlan.format.reasons.join("\n")).toContain("没列出 Plan");

  const sm = fixture("small.json");
  const mk = (body: string) => ({ ...draft(body), title: sm.title });
  const noProv = await check(mk(sm.body.replace("（用户反馈）", "")), setup(exampleSettings()), false);
  expect(noProv.format.reasons.join("\n")).toContain("缺出处");
  const long = await check(mk(sm.body.replace("tests/test_orders_list.py.", "tests/test_orders_list.py.\n- a\n- b")), setup(exampleSettings()), false);
  expect(long.format.reasons.join("\n")).toContain("「涉及面」6 行");
  const withGraph = await check(mk(`${sm.body}\n## 执行图\n\n\`\`\`json\n{"nodes":[]}\n\`\`\`\n`), setup(exampleSettings()), false);
  expect(withGraph.format.reasons.join("\n")).toContain("小档不写「## 执行图」");
});

test("照 cycle-workflow 写的小档能过：合并后由人验收、依赖与待决（可写工单号）都认；旧写法被点名", async () => {
  const ok = small(["pytest tests/test_red.py::test_floor"]);
  const full = `${ok}\n## 合并后由人验收(不进 Loop)\n- 在真实环境里看一眼卡片时间。\n\n## 依赖与待决\n- 被 CYC-12 挡着，等它合并后再批。\n`;
  expect((await check(draft(full), setup(baseSettings), false)).format.reasons).toEqual([]);

  const bad: [string, string][] = [
    [ok.replace(/## 涉及面\n- [^\n]*\n\n/, "") + "\n## 涉及面\n- x\n", "顺序不对"],
    [ok.replace("## 非目标", "## 怎么做\n- 先做一半。\n\n## 非目标"), "多了「## 怎么做」"],
    [`${ok}\n## 依赖与待决\n- 改 web/app/rules.js 前先确认。\n`, "路径"],
    [ok.replace("- 后端和接口不动。", "- 不动 CYC-12 已定的口径。"), "工单号"],
  ];
  for (const [text, needle] of bad) {
    const r = await check(draft(text), setup(baseSettings), false);
    expect(r.format.reasons.join("\n")).toContain(needle);
  }
});

runs("repoUrl：不给本机副本，从地址克隆到临时目录再跑，跑完不留东西", async () => {
  const dir = mkdtempSync(join(root, "cfg-"));
  writeFileSync(join(dir, "settings.json"), JSON.stringify(baseSettings));
  writeFileSync(
    join(dir, "projects.json"),
    JSON.stringify({ loopSrc: LOOP_SRC, projects: [{ name: "p", projectKey: "FIX", repoUrl: join(root, "origin.git"), settingsFile: "settings.json" }] }),
  );
  const r = await check(draft(small(["pytest tests/test_red.py::test_floor"])), join(dir, "projects.json"), true);
  expect(r.decision).toBe("ok");
  expect(r.mainSha).toMatch(/^[0-9a-f]{7,}$/);
  expect(sh(["git", "worktree", "list"], repo).trim().split("\n")).toHaveLength(1);
});

runs("验收命令只拿到白名单环境：调用者的变量不传进去，projects.json 里写的 env 传得进去", async () => {
  process.env.INTAKE_LEAK_PROBE = "secret";
  try {
    const dir = mkdtempSync(join(root, "cfg-"));
    writeFileSync(join(dir, "settings.json"), JSON.stringify(baseSettings));
    writeFileSync(
      join(dir, "projects.json"),
      JSON.stringify({
        loopSrc: LOOP_SRC,
        projects: [{ name: "p", projectKey: "FIX", repoRoot: repo, settingsFile: "settings.json", env: { UV_CACHE_DIR: "/tmp/x" } }],
      }),
    );
    // 探针在 main 上通过 = 没泄漏、env 传到了：判「写虚」是预期的，泄漏时它会红。
    const r = await check(draft(small(["pytest tests/test_env_probe.py"])), join(dir, "projects.json"), true);
    expect(r.results.find((x) => x.n === 1)).toMatchObject({ verdict: "fake", rule: "R2" });
  } finally {
    delete process.env.INTAKE_LEAK_PROBE;
  }
});

const writeProjects = (project: Record<string, unknown>, settingsJson?: unknown): string => {
  const dir = mkdtempSync(join(root, "cfg-"));
  if (settingsJson !== undefined) writeFileSync(join(dir, "settings.json"), JSON.stringify(settingsJson));
  writeFileSync(join(dir, "projects.json"), JSON.stringify({ loopSrc: LOOP_SRC, projects: [{ name: "p", projectKey: "FIX", repoRoot: repo, ...project }] }));
  return join(dir, "projects.json");
};

test("settings 可以直接内嵌（云端从 gateway 取到后传入），和文件给的结果一样", async () => {
  const d = draft(small(["rm -rf tests"]));
  const inline = await check(d, writeProjects({ settings: baseSettings }), false);
  const file = await check(d, writeProjects({ settingsFile: "settings.json" }, baseSettings), false);
  expect(inline.format.reasons).toEqual(file.format.reasons);
  expect(inline.format.reasons.join("\n")).toContain("预检：Criterion 1");
});

test("配置错误抛 ConfigError（命令行退出码 3），不当成「草稿被拒」", async () => {
  const d = draft(small(["pytest tests/test_red.py::test_floor"]));
  const cases: [string, string][] = [
    [writeProjects({}), "二选一"],
    [writeProjects({ settingsFile: "settings.json", settings: baseSettings }, baseSettings), "二选一"],
    [writeProjects({ settings: { verification: { ...VERIFICATION, env: { UV_X: "1" } } } }), "settings.verification"],
    [writeProjects({ settingsFile: "missing.json" }), "读不了"],
    [writeProjects({ repoRoot: undefined, settings: baseSettings }), "repoUrl 或 repoRoot"],
  ];
  for (const [path, needle] of cases) {
    const err = await check(d, path, false).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as Error).message).toContain(needle);
  }
});

test("命令行：配置错误退出码 3", () => {
  const dir = mkdtempSync(join(root, "cli-"));
  const d = draft(small(["pytest tests/test_red.py::test_floor"]));
  writeFileSync(join(dir, "draft.json"), JSON.stringify(d));
  const r = Bun.spawnSync(["bun", join(import.meta.dir, "../scripts/check.ts"), "--draft", join(dir, "draft.json"), "--projects", writeProjects({}), "--no-run"], {
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
  });
  expect(r.exitCode).toBe(3);
  expect(r.stderr.toString()).toContain("二选一");
});

runs("baseRef 的分支名可以带斜杠", async () => {
  sh(["git", "push", "--quiet", "origin", "main:release/x"], repo);
  const r = await check(
    draft(small(["pytest tests/test_red.py::test_floor"])),
    writeProjects({ settings: baseSettings, baseRef: "origin/release/x" }),
    true,
  );
  expect(r.decision).toBe("ok");
});

test("projects.example.json 里内嵌的 settings 能被 Loop 现在的格式解析", async () => {
  const { VerificationSchema } = await import(join(LOOP_SRC, "verify-rules.ts"));
  const ex = JSON.parse(readFileSync(join(import.meta.dir, "../projects.example.json"), "utf8"));
  for (const p of ex.projects.filter((x: { settings?: unknown }) => x.settings !== undefined))
    expect(() => VerificationSchema.parse(p.settings.verification)).not.toThrow();
});

runs("用本机副本时，目标仓库自己装的 git 钩子不会被触发", async () => {
  const marker = join(root, "hook-ran");
  const hook = join(repo, ".git", "hooks", "post-checkout");
  writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  try {
    const r = await check(draft(small(["pytest tests/test_red.py::test_floor"])), setup(baseSettings), true);
    expect(r.decision).toBe("ok");
    expect(Bun.file(marker).size).toBe(0);
    expect(await Bun.file(marker).exists()).toBe(false);
  } finally {
    rmSync(hook, { force: true });
  }
});
