import { lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseManifest, type UiManifest } from "../shared/ui-bundle.ts";
import { sha256Hex } from "./ui-crypto.ts";

export const [MANIFEST_FILE, SIGNATURE_FILE] = ["manifest.json", "manifest.sig"];
export type UiState = { current?: number; previous?: number; floor: number; bad: number[] };
export type Page = { kind: "bundled" } | { kind: "ui"; uiVersion: number; dir: string };
export type InstallResult =
  | { ok: true; uiVersion: number }
  | { ok: false; reason: string; transient?: true };
export type UiStoreDeps = {
  root: string;
  verify: (bytes: Uint8Array, signature: string, keyId: string) => boolean;
  bundledVersion: number;
  contract: number;
  now?: () => number;
  log?: (message: string) => void;
};

const [STAGING_PREFIX, STAGING_MAX_AGE_MS, MAX_BAD] = [".staging-", 600_000, 20];
const opt = <K extends string, V>(k: K, v: V | undefined) =>
  v !== undefined ? ({ [k]: v } as { [P in K]: V }) : ({} as Record<never, never>);
const verOf = (x: unknown) =>
  typeof x === "number" && Number.isSafeInteger(x) && x >= 0 ? x : undefined;

export const createUiStore = (deps: UiStoreDeps) => {
  const { root, verify } = deps;
  const [now, log, statePath] = [
    deps.now ?? Date.now,
    deps.log ?? (() => {}),
    join(root, "state.json"),
  ];
  let inUse: () => number | undefined = () => undefined;

  const readState = async (): Promise<UiState> => {
    try {
      const r = JSON.parse(await readFile(statePath, "utf8")) as Record<string, unknown>;
      return {
        ...opt("current", verOf(r.current)),
        ...opt("previous", verOf(r.previous)),
        floor: verOf(r.floor) ?? 0,
        bad: Array.isArray(r.bad) ? r.bad.flatMap((x) => verOf(x) ?? []) : [],
      };
    } catch {
      return { floor: 0, bad: [] };
    }
  };
  const writeState = async (state: UiState): Promise<void> => {
    await mkdir(root, { recursive: true });
    const tmp = `${statePath}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify(state)}\n`);
    await rename(tmp, statePath);
  };
  const listFiles = async (dir: string, prefix = ""): Promise<string[]> => {
    const out: string[] = [];
    for (const name of await readdir(join(dir, prefix))) {
      const rel = prefix ? `${prefix}/${name}` : name;
      const info = await lstat(join(dir, rel));
      if (info.isDirectory()) out.push(...(await listFiles(dir, rel)));
      else if (info.isFile()) out.push(rel);
      else throw new Error(`${rel} is not a plain file`);
    }
    return out;
  };
  const verifyDir = async (dir: string): Promise<{ manifest: UiManifest } | { reason: string }> => {
    try {
      const [bytes, sig] = [
        await readFile(join(dir, MANIFEST_FILE)),
        await readFile(join(dir, SIGNATURE_FILE), "utf8"),
      ];
      const manifest = parseManifest(bytes);
      if (!manifest) return { reason: "the manifest is not valid" };
      if (!verify(bytes, sig, manifest.keyId)) return { reason: "the signature does not hold" };
      const found = (await listFiles(dir)).filter(
        (p) => p !== MANIFEST_FILE && p !== SIGNATURE_FILE,
      );
      const listed = Object.keys(manifest.files);
      if (found.length !== listed.length || !found.every((p) => manifest.files[p] !== undefined))
        return { reason: "the files are not the ones the manifest lists" };
      for (const p of listed)
        if (sha256Hex(await readFile(join(dir, p))) !== manifest.files[p])
          return { reason: `${p} is not what was signed` };
      return { manifest };
    } catch (e) {
      return { reason: e instanceof Error ? e.message : String(e) };
    }
  };
  const markBad = async (uiVersion: number): Promise<void> => {
    const s = await readState();
    const [cur, prev] =
      s.current === uiVersion
        ? [s.previous, undefined]
        : [s.current, s.previous === uiVersion ? undefined : s.previous];
    await writeState({
      ...opt("current", cur),
      ...opt("previous", prev),
      floor: s.floor,
      bad: [...new Set([...s.bad, uiVersion])].slice(-MAX_BAD),
    });
  };
  const cleanup = async (): Promise<void> => {
    const s = await readState();
    const keep = new Set(
      [s.current, s.previous, inUse()].flatMap((v) => (v === undefined ? [] : [String(v)])),
    );
    for (const name of await readdir(root).catch(() => [] as string[])) {
      const path = join(root, name);
      if (name === "state.json" || keep.has(name)) continue;
      if (name.startsWith(STAGING_PREFIX)) {
        const info = await stat(path).catch(() => undefined);
        if (!info || now() - info.mtimeMs < STAGING_MAX_AGE_MS) continue;
      } else if (!/^\d+$/.test(name)) continue;
      await rm(path, { recursive: true, force: true });
    }
  };
  const selectPage = async (): Promise<Page> => {
    for (let i = 0; i < 3; i++) {
      const s = await readState();
      const cand = [s.current, s.previous].find(
        (v): v is number => v !== undefined && !s.bad.includes(v),
      );
      if (cand === undefined) break;
      const dir = join(root, String(cand));
      const c = await verifyDir(dir);
      const reason =
        "reason" in c
          ? c.reason
          : c.manifest.contract !== deps.contract
            ? "it is for another contract major than this app's"
            : c.manifest.uiVersion <= deps.bundledVersion
              ? "the app came with a newer page"
              : undefined;
      if (!reason) {
        await cleanup().catch(() => {});
        return { kind: "ui", uiVersion: cand, dir };
      }
      log(`interface ${cand} is not used: ${reason}`);
      await markBad(cand);
    }
    await cleanup().catch(() => {});
    return { kind: "bundled" };
  };
  const install = async (
    staging: string,
    manifestBytes: Uint8Array,
    sig: string,
  ): Promise<InstallResult> => {
    try {
      await writeFile(join(staging, MANIFEST_FILE), manifestBytes);
      await writeFile(join(staging, SIGNATURE_FILE), sig);
      const c = await verifyDir(staging);
      if ("reason" in c) return { ok: false, reason: c.reason };
      if (c.manifest.contract !== deps.contract)
        return { ok: false, reason: "it is for another contract major than this app's" };
      const { uiVersion } = c.manifest;
      const s = await readState();
      if (uiVersion <= Math.max(s.floor, deps.bundledVersion))
        return { ok: false, reason: `version ${uiVersion} is not newer than what was seen` };
      const target = join(root, String(uiVersion));
      await mkdir(root, { recursive: true });
      await rm(target, { recursive: true, force: true });
      await rename(staging, target);
      const keep = (v?: number) =>
        v !== undefined && v !== uiVersion && !s.bad.includes(v) ? v : undefined;
      const prev = keep(s.current) ?? keep(s.previous);
      await writeState({
        current: uiVersion,
        ...opt("previous", prev),
        floor: Math.max(s.floor, uiVersion),
        bad: s.bad.filter((v) => v !== uiVersion),
      });
      await cleanup();
      return { ok: true, uiVersion };
    } catch (e) {
      return { ok: false, reason: e instanceof Error ? e.message : String(e), transient: true };
    }
  };
  const newStaging = async (uiVersion: number): Promise<string> => {
    const dir = join(root, `${STAGING_PREFIX}${uiVersion}-${process.pid}-${now()}`);
    await mkdir(dir, { recursive: true });
    return dir;
  };
  const showing = (fn: () => number | undefined): void => {
    inUse = fn;
  };
  return { showing, readState, selectPage, markBad, install, cleanup, newStaging, verifyDir };
};

export type UiStore = ReturnType<typeof createUiStore>;
