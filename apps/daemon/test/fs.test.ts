import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, realpath, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FS_LIMITS } from "@cycle/protocol";
import {
  characterBoundary,
  confine,
  listFolder,
  looksLikeText,
  readArtifactFile,
  readFile,
  segmentsOf,
} from "../src/fs.ts";
import { ignoredNames } from "../src/git.ts";
import { gitIn, tempDir } from "./support.ts";

let work: string;
let outside: string;
let disposeWork: () => Promise<void>;
let disposeOutside: () => Promise<void>;
beforeEach(async () => {
  ({ dir: work, dispose: disposeWork } = await tempDir());
  ({ dir: outside, dispose: disposeOutside } = await tempDir());
  work = await realpath(work);
});
afterEach(async () => {
  await disposeWork();
  await disposeOutside();
});

const refusal = (reason: string) => ({ code: -32602, data: expect.objectContaining({ reason }) });

test("a path is relative and plain: nothing absolute, no dots, no empty segments, no NUL", () => {
  expect(segmentsOf("")).toEqual([]);
  expect(segmentsOf("src/a b.ts")).toEqual(["src", "a b.ts"]);
  for (const bad of ["/etc", "../x", "a/../b", "./a", "a//b", "a/", "a\0b"])
    expect(() => segmentsOf(bad)).toThrow(expect.objectContaining(refusal("invalid_path")));
});

test("a link may be walked inside the folder, never out of it, and nothing there is a refusal of its own", async () => {
  await mkdir(join(work, "src"));
  await symlink(join(work, "src"), join(work, "inner"));
  await symlink(outside, join(work, "away"));
  expect(await confine(work, "inner")).toEqual({ root: work, real: join(work, "src") });
  await expect(confine(work, "away")).rejects.toMatchObject(refusal("outside"));
  await expect(confine(work, "gone")).rejects.toMatchObject({ code: -32002 });
  await expect(confine(join(work, "nowhere"), "")).rejects.toMatchObject({ code: -32002 });
});

test("a folder lists one level, folders first and by name, with no .git and links as what they lead to", async () => {
  await mkdir(join(work, ".git"));
  await mkdir(join(work, "src"));
  await mkdir(join(work, "Docs"));
  await writeFile(join(work, "b.txt"), "hello");
  await writeFile(join(work, "A.md"), "#");
  await writeFile(join(work, ".env"), "X=1");
  await writeFile(join(work, "src", "deep.ts"), "x");
  await writeFile(join(outside, "secret"), "s");
  await symlink(join(work, "b.txt"), join(work, "link-in"));
  await symlink(join(outside, "secret"), join(work, "link-out"));
  await symlink(join(work, "missing"), join(work, "link-broken"));
  const list = await listFolder(work, "");
  expect(list).toEqual({
    root: work,
    path: "",
    truncated: false,
    entries: [
      { name: "Docs", kind: "folder" },
      { name: "src", kind: "folder" },
      { name: ".env", kind: "file", size: 3 },
      { name: "A.md", kind: "file", size: 1 },
      { name: "b.txt", kind: "file", size: 5 },
      { name: "link-broken", kind: "other", link: true },
      { name: "link-in", kind: "file", link: true, size: 5 },
      { name: "link-out", kind: "other", link: true },
    ],
  });
  expect((await listFolder(work, "src")).entries).toEqual([
    { name: "deep.ts", kind: "file", size: 1 },
  ]);
  await expect(listFolder(work, "b.txt")).rejects.toMatchObject(refusal("not_a_folder"));
});

test("what git ignores is marked for a trusted repository only, its trust taken where the repository starts", async () => {
  await mkdir(join(work, "node_modules"));
  await mkdir(join(work, "sub"));
  await writeFile(join(work, ".gitignore"), "node_modules/\n*.log\n:*\n");
  await writeFile(join(work, "a.log"), "");
  await writeFile(join(work, "b.txt"), "");
  // A name git would otherwise take for pathspec magic.
  await writeFile(join(work, ":(top)x"), "");
  await writeFile(join(work, "sub", "c.log"), "");
  const trusted = new Set<string>();
  const marks = (dir: string, names: readonly string[]) =>
    ignoredNames(dir, names, (repository) => trusted.has(repository));
  const ignoredIn = async (path: string) =>
    (await listFolder(work, path, marks)).entries.filter((e) => e.ignored).map((e) => e.name);
  // Not a repository yet: git says nothing.
  trusted.add(work);
  expect(await ignoredIn("")).toEqual([]);
  gitIn(work, "init", "-q");
  expect(await ignoredIn("")).toEqual(["node_modules", ":(top)x", "a.log"]);
  expect(await ignoredIn("sub")).toEqual(["c.log"]);
  // A trusted folder inside a repository that is not trusted: the repository's configuration is what git would read.
  trusted.clear();
  trusted.add(join(work, "sub"));
  expect(await ignoredIn("sub")).toEqual([]);
  // Not asked for at all: nothing is marked, not even "false".
  expect((await listFolder(work, "")).entries.every((e) => e.ignored === undefined)).toBe(true);
});

test("text is read a piece at a time, cut between characters", async () => {
  const piece = FS_LIMITS.textChunk;
  // A three-byte character straddles the end of the first piece.
  const text = `${"a".repeat(piece - 1)}€tail`;
  await writeFile(join(work, "big.txt"), text);
  const first = await readFile(work, "big.txt");
  expect(first).toMatchObject({ kind: "text", offset: 0, next: piece - 1 });
  if (first.kind !== "text" || first.next === null) throw new Error("expected more");
  const second = await readFile(work, "big.txt", first.next);
  expect(second).toMatchObject({ kind: "text", text: "€tail", next: null });
  expect(first.text + (second.kind === "text" ? second.text : "")).toBe(text);
  await expect(readFile(work, "big.txt", text.length * 2)).rejects.toMatchObject(
    refusal("invalid_offset"),
  );
  // Inside the euro sign: no piece starts there.
  await expect(readFile(work, "big.txt", piece)).rejects.toMatchObject(refusal("invalid_offset"));
  await writeFile(join(work, "empty"), "");
  expect(await readFile(work, "empty")).toMatchObject({ kind: "text", text: "", next: null });
});

test("an image comes whole, a large one by its size; anything not text by its size alone", async () => {
  await writeFile(join(work, "dot.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  expect(await readFile(work, "dot.png")).toMatchObject({
    kind: "image",
    mimeType: "image/png",
    data: "iVBORw==",
    size: 4,
  });
  await writeFile(join(work, "huge.jpg"), new Uint8Array(FS_LIMITS.image + 1));
  const huge = await readFile(work, "huge.jpg");
  expect(huge).toMatchObject({ kind: "image", tooLarge: true });
  expect("data" in huge).toBe(false);
  await writeFile(join(work, "app.bin"), new Uint8Array([1, 2, 0, 3]));
  expect(await readFile(work, "app.bin")).toEqual({
    kind: "binary",
    path: "app.bin",
    size: 4,
    mtimeMs: expect.any(Number),
  });
  await writeFile(join(work, "latin1.txt"), new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x21]));
  expect(await readFile(work, "latin1.txt")).toMatchObject({ kind: "binary" });
  await writeFile(join(work, "pic.svg"), "<svg/>");
  expect(await readFile(work, "pic.svg")).toMatchObject({ kind: "text", text: "<svg/>" });
  await mkdir(join(work, "dir"));
  await expect(readFile(work, "dir")).rejects.toMatchObject(refusal("not_a_file"));
});

test("a file reached through a link out of the folder is not read", async () => {
  await writeFile(join(outside, "secret"), "s");
  await symlink(join(outside, "secret"), join(work, "peek"));
  await expect(readFile(work, "peek")).rejects.toMatchObject(refusal("outside"));
});

test("UTF-8 is cut only between characters, and a character cut off at the end of the sniff is still text", () => {
  const euro = new TextEncoder().encode("a€"); // 61 e2 82 ac
  expect(characterBoundary(euro)).toBe(4);
  expect(characterBoundary(euro.subarray(0, 3))).toBe(1);
  expect(characterBoundary(euro.subarray(0, 2))).toBe(1);
  expect(characterBoundary(new TextEncoder().encode("abc"))).toBe(3);
  expect(looksLikeText(euro.subarray(0, 3))).toBe(true);
  expect(looksLikeText(new Uint8Array([0x61, 0]))).toBe(false);
});

test("artifact reads are confined to the session's own artifact directory", async () => {
  const brain = join(outside, ".gemini", "antigravity-cli", "brain");
  const mine = join(brain, "session-a");
  const other = join(brain, "session-b");
  await mkdir(other, { recursive: true });
  await writeFile(join(outside, "secrets.env"), "TOKEN=secret");
  await writeFile(join(other, "other-plan.md"), "# Other");

  // Missing / invalid artifactDir config -> -32602 no_artifact_dir.
  await expect(readArtifactFile(undefined, "plan.md")).rejects.toMatchObject(
    refusal("no_artifact_dir"),
  );
  await expect(readArtifactFile("relative/dir", "plan.md")).rejects.toMatchObject(
    refusal("no_artifact_dir"),
  );
  await expect(readArtifactFile(`${mine}\0x`, "plan.md")).rejects.toMatchObject(
    refusal("no_artifact_dir"),
  );

  // Artifact directory not yet created on disk -> -32002, while path traversal is still -32602 invalid_path.
  await expect(readArtifactFile(mine, "plan.md")).rejects.toMatchObject({ code: -32002 });
  await expect(readArtifactFile(mine, "../session-b/other-plan.md")).rejects.toMatchObject(
    refusal("invalid_path"),
  );

  // Create this session's artifact directory with text, nested image, and in-dir symlink.
  await mkdir(join(mine, "assets"), { recursive: true });
  await writeFile(join(mine, "plan.md"), "# Migration Plan\nLine 2\n");
  await writeFile(join(mine, "assets", "chart.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  await symlink(join(mine, "plan.md"), join(mine, "latest.md"));

  expect(await readArtifactFile(mine, "plan.md")).toMatchObject({
    kind: "text",
    path: "plan.md",
    text: "# Migration Plan\nLine 2\n",
    offset: 0,
    next: null,
  });
  expect(await readArtifactFile(mine, "assets/chart.png")).toMatchObject({
    kind: "image",
    path: "assets/chart.png",
    mimeType: "image/png",
    data: "iVBORw==",
  });
  expect(await readArtifactFile(mine, "latest.md")).toMatchObject({
    kind: "text",
    path: "latest.md",
    text: "# Migration Plan\nLine 2\n",
  });

  // Missing file inside artifact dir -> -32002; directory or empty path -> not_a_file.
  await expect(readArtifactFile(mine, "missing.md")).rejects.toMatchObject({ code: -32002 });
  await expect(readArtifactFile(mine, "assets")).rejects.toMatchObject(refusal("not_a_file"));
  await expect(readArtifactFile(mine, "")).rejects.toMatchObject(refusal("not_a_file"));

  // Traversal and absolute paths are refused.
  for (const bad of [
    "../session-b/other-plan.md",
    "../../../secrets.env",
    "/etc/passwd",
    "./plan.md",
    "assets//chart.png",
    "plan.md\0",
  ]) {
    await expect(readArtifactFile(mine, bad)).rejects.toMatchObject(refusal("invalid_path"));
  }

  // Symlink escapes to another session, parent home, or through a linked directory are refused
  // with an artifact-specific error message (not the workspace folder message).
  const artifactOutside = {
    code: -32602,
    message: "That is outside the session's artifact directory",
    data: expect.objectContaining({ reason: "outside" }),
  };
  await symlink(join(other, "other-plan.md"), join(mine, "escape-session.md"));
  await symlink(join(outside, "secrets.env"), join(mine, "escape-home.env"));
  await symlink(other, join(mine, "escape-dir"));
  await expect(readArtifactFile(mine, "escape-session.md")).rejects.toMatchObject(artifactOutside);
  await expect(readArtifactFile(mine, "escape-home.env")).rejects.toMatchObject(artifactOutside);
  await expect(readArtifactFile(mine, "escape-dir/other-plan.md")).rejects.toMatchObject(
    artifactOutside,
  );

  // A symlinked artifact root itself is refused so it cannot point at another session.
  const linkedRoot = join(brain, "session-symlink");
  await symlink(other, linkedRoot);
  await expect(readArtifactFile(linkedRoot, "other-plan.md")).rejects.toMatchObject(
    artifactOutside,
  );
});

test("swapping the artifact root between lstat and realpath is refused", async () => {
  const brain = join(outside, ".gemini", "antigravity-cli", "brain");
  const mine = join(brain, "session-race");
  await mkdir(mine, { recursive: true });
  await writeFile(join(outside, "secrets.env"), "TOKEN=secret");

  // Swap `mine` for a symlink to `outside` right after the initial lstat succeeds.
  await expect(
    readArtifactFile(mine, "secrets.env", 0, {
      beforeRealpath: async () => {
        await rename(mine, join(brain, "session-race-original"));
        await symlink(outside, mine);
      },
    }),
  ).rejects.toMatchObject({
    code: -32602,
    message: "That is outside the session's artifact directory",
    data: expect.objectContaining({ reason: "outside" }),
  });

  // Also refuse when `swapped` is replaced with a different existing directory (distinct inode).
  // Keep the original directory alive via `rename` so filesystems like Linux ext4/tmpfs cannot
  // recycle its inode onto the replacement directory.
  const swapped = join(brain, "session-inode");
  const original = join(brain, "session-inode-original");
  const decoy = join(brain, "session-decoy");
  await mkdir(swapped, { recursive: true });
  await mkdir(decoy, { recursive: true });
  await writeFile(join(decoy, "other.md"), "# Other");
  await expect(
    readArtifactFile(swapped, "other.md", 0, {
      beforeRealpath: async () => {
        await rename(swapped, original);
        await rename(decoy, swapped);
      },
    }),
  ).rejects.toMatchObject({
    code: -32602,
    message: "That is outside the session's artifact directory",
    data: expect.objectContaining({ reason: "outside" }),
  });
});
