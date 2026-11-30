import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { methods } from "@agentclientprotocol/sdk/experimental/v2";
import { Daemon } from "../src/index.ts";
import { connectClient } from "./client.ts";
import { fakeAgent } from "./fake-agent.ts";
import { tempDir } from "./support.ts";

let dir: string;
let work: string;
let outside: string;
let dispose: () => Promise<void>;
let disposeWork: () => Promise<void>;
let disposeOutside: () => Promise<void>;
let open: Daemon[] = [];
beforeEach(async () => {
  ({ dir, dispose } = await tempDir());
  ({ dir: work, dispose: disposeWork } = await tempDir());
  ({ dir: outside, dispose: disposeOutside } = await tempDir());
  work = await realpath(work);
  outside = await realpath(outside);
});
afterEach(async () => {
  for (const daemon of open) await daemon.close();
  open = [];
  await dispose();
  await disposeWork();
  await disposeOutside();
});

const start = async () => {
  const daemon = await Daemon.start({ dataDir: dir, agents: [fakeAgent().definition] });
  open.push(daemon);
  const c = await connectClient(daemon);
  const { sessionId } = await c.agent.request(methods.agent.session.new, { cwd: work });
  const read = (path: string, as = sessionId) =>
    c.agent.request("_cycle/doc/read" as never, { sessionId: as, path } as never) as Promise<{
      text: string;
      version: string;
      threads: unknown[];
    }>;
  return { c, sessionId, read };
};

const refusal = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (error) {
    const e = error as { code?: number; data?: { reason?: string } };
    return { code: e.code, reason: e.data?.reason };
  }
  return "no error";
};

test("the daemon says it takes document comments, and gives a document with its version", async () => {
  await mkdir(join(work, "docs"));
  await writeFile(join(work, "docs", "a.md"), "# A\n\nHello.\n");
  const { c, read } = await start();
  expect((c.init._meta as Record<string, { docs?: boolean }>)["cycle/capabilities"]?.docs).toBe(
    true,
  );
  const doc = await read("docs/a.md");
  expect(doc.text).toBe("# A\n\nHello.\n");
  expect(doc.version).toMatch(/^[0-9a-f]{64}$/);
  expect(doc.threads).toEqual([]);
});

test("what is not Markdown, not there, or outside the folder is refused with a reason", async () => {
  await writeFile(join(work, "a.txt"), "x");
  await writeFile(join(outside, "s.md"), "# s\n");
  await symlink(join(outside, "s.md"), join(work, "link.md"));
  const { read, sessionId } = await start();
  expect(await refusal(() => read("a.txt"))).toEqual({ code: -32602, reason: "not_markdown" });
  expect(await refusal(() => read("../s.md"))).toEqual({ code: -32602, reason: "invalid_path" });
  expect(await refusal(() => read("link.md"))).toEqual({ code: -32602, reason: "outside" });
  expect(await refusal(() => read("nope.md"))).toMatchObject({ code: -32002 });
  expect(await refusal(() => read("a.md", `${sessionId}-nope`))).toMatchObject({ code: -32002 });
});
