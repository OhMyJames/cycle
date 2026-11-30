import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, readdir, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { methods } from "@agentclientprotocol/sdk/experimental/v2";
import { agySessionArtifactDir } from "../src/agy-agent.ts";
import { Daemon } from "../src/index.ts";
import { connectClient } from "./client.ts";
import { fakeAgent } from "./fake-agent.ts";
import { gitIn, tempDir } from "./support.ts";

let dir: string;
let work: string;
let dispose: () => Promise<void>;
let disposeWork: () => Promise<void>;
let open: Daemon[] = [];
beforeEach(async () => {
  ({ dir, dispose } = await tempDir());
  ({ dir: work, dispose: disposeWork } = await tempDir());
  work = await realpath(work);
});
afterEach(async () => {
  for (const daemon of open) await daemon.close();
  open = [];
  await dispose();
  await disposeWork();
});

type Entry = { name: string; kind: string; ignored?: boolean };

test("the daemon says it can show files, lists and reads the session's folder, and marks ignored only when trusted", async () => {
  await writeFile(join(work, ".gitignore"), "*.log\n");
  await writeFile(join(work, "run.log"), "");
  await mkdir(join(work, "src"));
  await writeFile(join(work, "src", "main.ts"), "let x = 1;\n");
  gitIn(work, "init", "-q");
  const daemon = await Daemon.start({ dataDir: dir, agents: [fakeAgent().definition] });
  open.push(daemon);
  const c = await connectClient(daemon);
  expect((c.init._meta as Record<string, { fs?: boolean }>)["cycle/capabilities"]?.fs).toBe(true);
  const { sessionId } = await c.agent.request(methods.agent.session.new, { cwd: work });
  const list = (path: string) =>
    c.agent.request("_cycle/fs/list" as never, { sessionId, path } as never) as Promise<{
      root: string;
      entries: Entry[];
    }>;
  const read = (params: object) =>
    c.agent.request(
      "_cycle/fs/read" as never,
      { sessionId, ...params } as never,
    ) as Promise<unknown>;

  // No decision on the folder: git is not run, and nothing is said about what it ignores.
  const untrusted = await list("");
  expect(untrusted.root).toBe(work);
  expect(untrusted.entries.map((e) => e.name)).toEqual(["src", ".gitignore", "run.log"]);
  expect(untrusted.entries.some((e) => "ignored" in e)).toBe(false);

  await c.agent.request("_cycle/trust/set" as never, { path: work, trusted: true } as never);
  expect((await list("")).entries.find((e) => e.name === "run.log")?.ignored).toBe(true);

  expect(await read({ path: "src/main.ts" })).toMatchObject({
    kind: "text",
    text: "let x = 1;\n",
    next: null,
  });
  expect(await read({ path: "src/main.ts", scope: "cwd" })).toMatchObject({
    kind: "text",
    text: "let x = 1;\n",
    next: null,
  });
  await expect(read({ path: "plan.md", scope: "artifact" })).rejects.toMatchObject({
    code: -32602,
    data: expect.objectContaining({ reason: "no_artifact_dir" }),
  });
  await expect(read({ path: "../x" })).rejects.toMatchObject({ code: -32602 });
  await expect(read({ path: "nope.ts" })).rejects.toMatchObject({ code: -32002 });
  await expect(
    c.agent.request("_cycle/fs/list" as never, { sessionId: "nope", path: "" } as never),
  ).rejects.toMatchObject({ code: -32002 });
});

test("_cycle/fs/read honors scope: 'artifact' confined to the session's own artifact dir, including after restart", async () => {
  const agyHome = join(dir, "agy");
  await mkdir(agyHome, { recursive: true });
  await writeFile(join(agyHome, "secrets.env"), "API_KEY=nope");
  await writeFile(join(work, "workspace.txt"), "from cwd\n");

  const makeAgent = () => ({
    ...fakeAgent().definition,
    id: "agy",
    name: "agy",
    sessionArtifactDir: (agentSessionId: string) => agySessionArtifactDir(agyHome, agentSessionId),
  });

  const daemon = await Daemon.start({ dataDir: dir, agents: [makeAgent()] });
  open.push(daemon);
  const c = await connectClient(daemon);

  const first = await c.agent.request(methods.agent.session.new, { cwd: work });
  const second = await c.agent.request(methods.agent.session.new, { cwd: work });
  const read = (sessionId: string, params: object) =>
    c.agent.request("_cycle/fs/read" as never, { sessionId, ...params } as never);

  // Before the artifact dir exists on disk: missing file is -32002, traversal is -32602.
  await expect(read(first.sessionId, { path: "plan.md", scope: "artifact" })).rejects.toMatchObject(
    { code: -32002 },
  );
  await expect(
    read(first.sessionId, { path: `../${second.sessionId}/secret.md`, scope: "artifact" }),
  ).rejects.toMatchObject({
    code: -32602,
    data: expect.objectContaining({ reason: "invalid_path" }),
  });

  // Populate each session's own artifact dir under <agyHome>/.gemini/antigravity-cli/brain/<agentSessionId>.
  const firstDir = agySessionArtifactDir(agyHome, first.sessionId);
  const secondDir = agySessionArtifactDir(agyHome, second.sessionId);
  if (firstDir === undefined || secondDir === undefined)
    throw new Error("expected artifact dir paths");
  await mkdir(join(firstDir, "images"), { recursive: true });
  await mkdir(secondDir, { recursive: true });
  await writeFile(join(firstDir, "plan.md"), "# Plan A\n");
  await writeFile(join(firstDir, "images", "shot.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  await writeFile(join(secondDir, "secret.md"), "# Plan B\n");
  await symlink(join(secondDir, "secret.md"), join(firstDir, "link-to-second.md"));
  await symlink(join(agyHome, "secrets.env"), join(firstDir, "link-to-home.env"));

  // Default and explicit cwd scope still read cwd, not artifacts.
  expect(await read(first.sessionId, { path: "workspace.txt" })).toMatchObject({
    kind: "text",
    text: "from cwd\n",
  });
  expect(await read(first.sessionId, { path: "workspace.txt", scope: "cwd" })).toMatchObject({
    kind: "text",
    text: "from cwd\n",
  });
  await expect(read(first.sessionId, { path: "plan.md" })).rejects.toMatchObject({ code: -32002 });

  // Artifact scope reads this session's own artifacts, not cwd or other sessions.
  expect(await read(first.sessionId, { path: "plan.md", scope: "artifact" })).toMatchObject({
    kind: "text",
    path: "plan.md",
    text: "# Plan A\n",
    offset: 0,
    next: null,
  });
  expect(await read(first.sessionId, { path: "images/shot.png", scope: "artifact" })).toMatchObject(
    {
      kind: "image",
      path: "images/shot.png",
      mimeType: "image/png",
      data: "iVBORw==",
    },
  );
  await expect(
    read(first.sessionId, { path: "workspace.txt", scope: "artifact" }),
  ).rejects.toMatchObject({ code: -32002 });

  // Cross-session traversal, home traversal, symlink escapes, and bad scopes are refused.
  await expect(
    read(first.sessionId, { path: `../${second.sessionId}/secret.md`, scope: "artifact" }),
  ).rejects.toMatchObject({
    code: -32602,
    data: expect.objectContaining({ reason: "invalid_path" }),
  });
  await expect(
    read(first.sessionId, { path: "../../../secrets.env", scope: "artifact" }),
  ).rejects.toMatchObject({
    code: -32602,
    data: expect.objectContaining({ reason: "invalid_path" }),
  });
  await expect(
    read(first.sessionId, { path: "link-to-second.md", scope: "artifact" }),
  ).rejects.toMatchObject({
    code: -32602,
    data: expect.objectContaining({ reason: "outside" }),
  });
  await expect(
    read(first.sessionId, { path: "link-to-home.env", scope: "artifact" }),
  ).rejects.toMatchObject({
    code: -32602,
    data: expect.objectContaining({ reason: "outside" }),
  });
  await expect(read(first.sessionId, { path: "plan.md", scope: "home" })).rejects.toMatchObject({
    code: -32602,
  });
  await expect(read("nope", { path: "plan.md", scope: "artifact" })).rejects.toMatchObject({
    code: -32002,
  });

  // After daemon restart (session in index, not yet loaded in memory), artifact read still works.
  await daemon.close();
  open.pop();
  const restarted = await Daemon.start({ dataDir: dir, agents: [makeAgent()] });
  open.push(restarted);
  const c2 = await connectClient(restarted);
  expect(
    await c2.agent.request(
      "_cycle/fs/read" as never,
      { sessionId: first.sessionId, path: "plan.md", scope: "artifact" } as never,
    ),
  ).toMatchObject({
    kind: "text",
    path: "plan.md",
    text: "# Plan A\n",
  });
});

test("_cycle/fs/read scope: 'artifact' resolves brain/<agentSessionId> when agentSessionId differs from Cycle sessionId", async () => {
  const agyHome = join(dir, "agy");
  let nextNative = 0;
  const makeAgent = () => ({
    ...fakeAgent({}, { agentSessionId: () => `agy-native-${++nextNative}` }).definition,
    id: "agy",
    name: "agy",
    sessionArtifactDir: (agentSessionId: string) => agySessionArtifactDir(agyHome, agentSessionId),
  });

  const daemon = await Daemon.start({ dataDir: dir, agents: [makeAgent()] });
  open.push(daemon);
  const c = await connectClient(daemon);
  const created = await c.agent.request(methods.agent.session.new, { cwd: work });
  const nativeId = "agy-native-1";
  expect(created.sessionId).not.toBe(nativeId);

  const nativeDir = agySessionArtifactDir(agyHome, nativeId);
  const decoyCycleIdDir = agySessionArtifactDir(agyHome, created.sessionId);
  if (nativeDir === undefined || decoyCycleIdDir === undefined)
    throw new Error("expected artifact dir paths");
  await mkdir(nativeDir, { recursive: true });
  await mkdir(decoyCycleIdDir, { recursive: true });
  await writeFile(join(nativeDir, "plan.md"), "# From agentSessionId\n");
  await writeFile(join(decoyCycleIdDir, "plan.md"), "# Wrong Cycle sessionId dir\n");

  const readArtifact = (clientConn: typeof c, path: string) =>
    clientConn.agent.request(
      "_cycle/fs/read" as never,
      { sessionId: created.sessionId, path, scope: "artifact" } as never,
    );

  // Must read from brain/<agentSessionId>, not brain/<sessionId>.
  expect(await readArtifact(c, "plan.md")).toMatchObject({
    kind: "text",
    path: "plan.md",
    text: "# From agentSessionId\n",
  });
  await expect(readArtifact(c, `../${created.sessionId}/plan.md`)).rejects.toMatchObject({
    code: -32602,
    data: expect.objectContaining({ reason: "invalid_path" }),
  });

  // Same after daemon restart when reading from the persisted session index.
  await daemon.close();
  open.pop();
  const restarted = await Daemon.start({ dataDir: dir, agents: [makeAgent()] });
  open.push(restarted);
  const c2 = await connectClient(restarted);
  expect(await readArtifact(c2, "plan.md")).toMatchObject({
    kind: "text",
    path: "plan.md",
    text: "# From agentSessionId\n",
  });
});

test("_cycle/fs/read reads files from another worktree of the same trusted repository while enforcing trust and confinement", async () => {
  const { dir: base, dispose: disposeBase } = await tempDir();
  try {
    const baseReal = await realpath(base);
    const mainRepo = join(baseReal, "cycle");
    const siblingWt = join(baseReal, "cycle-artifact-demo");
    const nestedWt = join(mainRepo, ".agents", "worktree", "auto", "nested-wt");
    const otherRepo = join(baseReal, "other-repo");
    const outsideDir = join(baseReal, "outside");
    await mkdir(join(mainRepo, "sub"), { recursive: true });
    await mkdir(otherRepo, { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    // Set up main repo with an initial commit so git worktree add works.
    await writeFile(join(mainRepo, "README.md"), "# Main\n");
    await writeFile(join(mainRepo, "parent-secret.txt"), "parent-only\n");
    await writeFile(join(mainRepo, "as-file"), "not a folder\n");
    gitIn(mainRepo, "init", "-q");
    gitIn(mainRepo, "add", "README.md");
    gitIn(mainRepo, "commit", "-q", "-m", "init");

    // Agent creates a sibling worktree outside .agents/worktree/ and a nested Cycle worktree.
    gitIn(mainRepo, "worktree", "add", "-q", "-b", "demo/artifact-review", siblingWt);
    gitIn(mainRepo, "worktree", "add", "-q", "-b", "worktree-auto/nested-wt", nestedWt);
    await mkdir(join(siblingWt, "docs"), { recursive: true });
    await mkdir(join(siblingWt, "as-file"), { recursive: true });
    await writeFile(join(siblingWt, "docs", "spec-artifacts.md"), "# Spec Artifacts\n");
    await writeFile(
      join(siblingWt, "as-file", "child.md"),
      "# Should Not Be Reached Via ENOTDIR\n",
    );
    await writeFile(join(siblingWt, "README.md"), "# Worktree Version\n");

    // Unrelated repo and outside directory.
    await writeFile(join(otherRepo, "other.md"), "# Other Repo\n");
    gitIn(otherRepo, "init", "-q");
    gitIn(otherRepo, "add", "other.md");
    gitIn(otherRepo, "commit", "-q", "-m", "init");
    await writeFile(join(outsideDir, "secret.txt"), "top-secret\n");

    // Symlinks: one into the same-repo worktree (allowed when trusted), others escaping (refused).
    await symlink(
      join(siblingWt, "docs", "spec-artifacts.md"),
      join(mainRepo, "link-to-worktree.md"),
    );
    await symlink(join(outsideDir, "secret.txt"), join(mainRepo, "link-to-outside.txt"));
    await symlink(join(otherRepo, "other.md"), join(mainRepo, "link-to-other-repo.md"));
    await symlink(join(outsideDir, "secret.txt"), join(siblingWt, "wt-link-to-outside.txt"));
    await symlink(join(otherRepo, "other.md"), join(siblingWt, "wt-link-to-other-repo.md"));
    await symlink(
      join(mainRepo, "parent-secret.txt"),
      join(mainRepo, "sub", "escape-to-parent.txt"),
    );

    const daemon = await Daemon.start({ dataDir: dir, agents: [fakeAgent().definition] });
    open.push(daemon);
    const c = await connectClient(daemon);
    const { sessionId } = await c.agent.request(methods.agent.session.new, { cwd: mainRepo });
    const read = (path: string, sid = sessionId) =>
      c.agent.request("_cycle/fs/read" as never, { sessionId: sid, path } as never);

    // Untrusted repository: keeps strict cwd-only behavior and does not read from sibling worktrees.
    await expect(read("docs/spec-artifacts.md")).rejects.toMatchObject({ code: -32002 });
    await expect(read("link-to-worktree.md")).rejects.toMatchObject({
      code: -32602,
      data: expect.objectContaining({ reason: "outside" }),
    });

    // Trust mainRepo: sibling worktree reads are now allowed.
    await c.agent.request("_cycle/trust/set" as never, { path: mainRepo, trusted: true } as never);

    // File written only in the sibling worktree is readable.
    expect(await read("docs/spec-artifacts.md")).toMatchObject({
      kind: "text",
      path: "docs/spec-artifacts.md",
      text: "# Spec Artifacts\n",
      next: null,
    });

    // File present in both cwd and sibling worktree reads from cwd.
    expect(await read("README.md")).toMatchObject({
      kind: "text",
      path: "README.md",
      text: "# Main\n",
      next: null,
    });

    // Symlink inside cwd pointing to the same-repo worktree is allowed.
    expect(await read("link-to-worktree.md")).toMatchObject({
      kind: "text",
      path: "link-to-worktree.md",
      text: "# Spec Artifacts\n",
      next: null,
    });

    // ENOTDIR in cwd (path through a file) does not fall back to another worktree.
    await expect(read("as-file/child.md")).rejects.toMatchObject({ code: -32002 });

    // Outside paths and unrelated repo paths are still refused.
    await expect(read("other.md")).rejects.toMatchObject({ code: -32002 });
    await expect(read("../cycle-artifact-demo/docs/spec-artifacts.md")).rejects.toMatchObject({
      code: -32602,
      data: expect.objectContaining({ reason: "invalid_path" }),
    });
    await expect(read(join(siblingWt, "docs", "spec-artifacts.md"))).rejects.toMatchObject({
      code: -32602,
      data: expect.objectContaining({ reason: "invalid_path" }),
    });
    for (const escaping of [
      "link-to-outside.txt",
      "link-to-other-repo.md",
      "wt-link-to-outside.txt",
      "wt-link-to-other-repo.md",
    ]) {
      await expect(read(escaping)).rejects.toMatchObject({
        code: -32602,
        data: expect.objectContaining({ reason: "outside" }),
      });
    }

    // Subdirectory cwd: symlink escaping to parent directory of the same worktree is refused as outside,
    // while files in another worktree are still readable.
    const subSession = await c.agent.request(methods.agent.session.new, {
      cwd: join(mainRepo, "sub"),
    });
    await expect(read("escape-to-parent.txt", subSession.sessionId)).rejects.toMatchObject({
      code: -32602,
      data: expect.objectContaining({ reason: "outside" }),
    });
    expect(await read("docs/spec-artifacts.md", subSession.sessionId)).toMatchObject({
      kind: "text",
      path: "docs/spec-artifacts.md",
      text: "# Spec Artifacts\n",
      next: null,
    });

    // Nested Cycle worktree cwd (<main>/.agents/worktree/auto/nested-wt) inherits mainRepo's trust
    // and can read main-only files because ownWorktree selects the deepest containing worktree.
    await writeFile(join(mainRepo, "main-only.md"), "# Main Only\n");
    const nestedSession = await c.agent.request(methods.agent.session.new, { cwd: nestedWt });
    expect(await read("main-only.md", nestedSession.sessionId)).toMatchObject({
      kind: "text",
      path: "main-only.md",
      text: "# Main Only\n",
      next: null,
    });

    // Sibling worktree cwd (outside mainRepo) requires its own trust before reading main-only files.
    const wtSession = await c.agent.request(methods.agent.session.new, { cwd: siblingWt });
    await expect(read("main-only.md", wtSession.sessionId)).rejects.toMatchObject({ code: -32002 });
    await c.agent.request("_cycle/trust/set" as never, { path: siblingWt, trusted: true } as never);
    expect(await read("main-only.md", wtSession.sessionId)).toMatchObject({
      kind: "text",
      path: "main-only.md",
      text: "# Main Only\n",
      next: null,
    });
  } finally {
    await disposeBase();
  }
});

test("_cycle/fs/read ignores forged or prunable worktree entries and prefers the most recently written copy", async () => {
  const { dir: base, dispose: disposeBase } = await tempDir();
  try {
    const baseReal = await realpath(base);
    const mainRepo = join(baseReal, "cycle");
    const wtOld = join(baseReal, "wt-old");
    const wtNew = join(baseReal, "wt-new");
    const wtGone = join(baseReal, "wt-gone");
    const victim = join(baseReal, "victim");
    await mkdir(mainRepo, { recursive: true });
    await mkdir(join(victim, ".git"), { recursive: true });
    await writeFile(join(victim, "secret.txt"), "top-secret\n");
    await writeFile(join(mainRepo, "README.md"), "# Main\n");
    gitIn(mainRepo, "init", "-q");
    gitIn(mainRepo, "add", "README.md");
    gitIn(mainRepo, "commit", "-q", "-m", "init");
    gitIn(mainRepo, "worktree", "add", "-q", "-b", "old", wtOld);
    gitIn(mainRepo, "worktree", "add", "-q", "-b", "new", wtNew);
    gitIn(mainRepo, "worktree", "add", "-q", "-b", "gone", wtGone);
    await writeFile(join(wtOld, "note.md"), "old\n");
    await writeFile(join(wtNew, "note.md"), "new\n");
    await utimes(join(wtOld, "note.md"), new Date(2020, 0, 1), new Date(2020, 0, 1));
    await writeFile(join(wtGone, "gone.md"), "gone\n");

    // Forged entry: the registry says `victim` is a worktree, but its `.git` is not a file pointing back.
    const registry = join(mainRepo, ".git", "worktrees");
    const forged = join(registry, "forged");
    await mkdir(forged, { recursive: true });
    await writeFile(join(forged, "gitdir"), `${join(victim, ".git")}\n`);
    await writeFile(join(forged, "HEAD"), "ref: refs/heads/old\n");
    await writeFile(join(forged, "commondir"), "../..\n");
    // Prunable entry: its folder is gone, so git marks it prunable.
    await rm(wtGone, { recursive: true, force: true });
    expect((await readdir(registry)).length).toBe(4);

    const daemon = await Daemon.start({ dataDir: dir, agents: [fakeAgent().definition] });
    open.push(daemon);
    const c = await connectClient(daemon);
    const { sessionId } = await c.agent.request(methods.agent.session.new, { cwd: mainRepo });
    await c.agent.request("_cycle/trust/set" as never, { path: mainRepo, trusted: true } as never);
    const read = (path: string) =>
      c.agent.request("_cycle/fs/read" as never, { sessionId, path } as never);

    // Both real worktrees hold note.md: the newer one is read.
    expect(await read("note.md")).toMatchObject({ kind: "text", text: "new\n" });
    // A forged registry entry does not make its target readable.
    await expect(read("secret.txt")).rejects.toMatchObject({ code: -32002 });
    // A prunable entry is no root either.
    await expect(read("gone.md")).rejects.toMatchObject({ code: -32002 });
  } finally {
    await disposeBase();
  }
});
