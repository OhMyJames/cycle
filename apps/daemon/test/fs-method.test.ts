import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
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
