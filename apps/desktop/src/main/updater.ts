import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { access, constants, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { UpdateState } from "@cycle/ui/api";
import * as R from "../shared/release.ts";
import { assembleDelta, DeltaDeclined } from "./delta.ts";
import { APP_NAME, BUILD_FILE, MAC_BUNDLE } from "./layout.ts";

export const CHECK_EVERY_MS = 60_000;
export type Swap = { appPath: string; newApp: string; oldApp: string; staging: string };
export type UpdaterDeps = {
  current: { version: string; platform: string; arch: string };
  appPath: string;
  repo: string;
  apiBase?: string;
  assetPrefix?: string;
  fetch: typeof fetch;
  extract: (zip: string, into: string) => Promise<void>;
  verifyBundle?: (newApp: string, currentApp: string) => Promise<void>;
  handOff: (swap: Swap) => Promise<void>;
  quit: () => void;
  emit: (state: UpdateState) => void;
  now?: () => number;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  disabled?: string | undefined;
  deadlineMs?: number;
  delta?: boolean;
  log?: (message: string) => void;
};

type Pending = {
  version: string;
  manifest: R.ReleaseManifest;
  archiveUrl?: string | undefined;
  packUrl?: string | undefined;
};
type Candidate = { tag: string; version: string; assets: Map<string, string> };
class Limited extends Error {}

const stagingOf = (appPath: string, version: string) =>
  join(dirname(appPath), `.${APP_NAME}-update-${version}`);
const oldOf = (appPath: string) => join(dirname(appPath), `.${APP_NAME}-old`);
const errStr = (e: unknown) => (e instanceof Error ? e.message : String(e));

export const SWAP_SCRIPT = `
pid=$1; app=$2; new=$3; old=$4; staging=$5; opener=$6
n=0
while kill -0 "$pid" 2>/dev/null; do
  n=$((n + 1)); [ "$n" -gt 150 ] && break
  sleep 0.2
done
rm -rf "$old"
if mv "$app" "$old"; then
  if mv "$new" "$app"; then
    rm -rf "$old" "$staging"
  else
    mv "$old" "$app"
  fi
fi
exec "$opener" -n "$app"
`;

export class Updater {
  readonly #d: UpdaterDeps;
  #state: UpdateState;
  #etag: string | undefined;
  #candidate: Candidate | undefined;
  #pending: Pending | undefined;
  #busy = false;
  #installFailed = false;
  #timer: unknown;

  constructor(deps: UpdaterDeps) {
    this.#d = deps;
    const current = deps.current.version;
    this.#state =
      deps.disabled !== undefined
        ? { current, kind: "disabled", reason: deps.disabled }
        : { current, kind: "idle" };
  }
  get state(): UpdateState {
    return this.#state;
  }
  #set(state: UpdateState) {
    this.#state = state;
    this.#d.emit(state);
  }
  #at = () => (this.#d.now ?? Date.now)();

  start(everyMs = CHECK_EVERY_MS): void {
    if (this.#d.disabled !== undefined) return;
    void this.check(false);
    this.#timer = (this.#d.setInterval ?? setInterval)(() => void this.check(false), everyMs);
  }
  stop(): void {
    if (this.#timer !== undefined) (this.#d.clearInterval ?? clearInterval)(this.#timer as never);
    this.#timer = undefined;
  }

  async check(manual: boolean): Promise<UpdateState> {
    if (this.#d.disabled !== undefined || this.#busy || (!manual && this.#installFailed))
      return this.#state;
    this.#busy = true;
    this.#installFailed = false;
    const current = this.#d.current.version;
    if (manual) this.#set({ current, kind: "checking" });
    try {
      const found = await this.#findRelease();
      this.#pending = found;
      this.#set(
        found
          ? { current, kind: "available", version: found.version }
          : { current, kind: "up-to-date", checkedAt: this.#at() },
      );
    } catch (e) {
      if (manual) this.#set({ current, kind: "error", message: errStr(e) });
      else if (this.#state.kind === "checking") this.#set({ current, kind: "idle" });
    } finally {
      this.#busy = false;
    }
    return this.#state;
  }

  async #get(
    url: string,
    headers: Record<string, string> = {},
    signal?: AbortSignal,
    small = false,
  ): Promise<Response> {
    const [ms, dl] = [this.#d.deadlineMs ?? 30_000, new AbortController()];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(
        () => dl.abort(new Error(`GitHub did not answer in ${ms / 1000} seconds.`)),
        ms,
      );
    };
    arm();
    let handedOver = false;
    try {
      const res = await this.#d.fetch(url, {
        headers: { "user-agent": "Cycle-updater", ...headers },
        redirect: "follow",
        signal: AbortSignal.any(signal ? [dl.signal, signal] : [dl.signal]),
      });
      if (res.status === 403 || res.status === 429)
        throw new Limited("GitHub is limiting requests from this network. Try again in a while.");
      if (small) {
        const body = [204, 205, 304].includes(res.status) ? null : await res.arrayBuffer();
        return new Response(body, { status: res.status, headers: res.headers });
      }
      if (!res.body) return res;
      const reader = res.body.getReader();
      handedOver = true;
      return new Response(
        new ReadableStream<Uint8Array>({
          async pull(ctrl) {
            arm();
            try {
              const { done, value } = await reader.read();
              if (done) {
                clearTimeout(timer);
                ctrl.close();
              } else ctrl.enqueue(value);
            } catch (e) {
              clearTimeout(timer);
              ctrl.error(dl.signal.aborted ? dl.signal.reason : e);
            }
          },
          cancel(r) {
            clearTimeout(timer);
            return reader.cancel(r);
          },
        }),
        { status: res.status, headers: res.headers },
      );
    } catch (e) {
      throw dl.signal.aborted ? dl.signal.reason : e;
    } finally {
      if (!handedOver) clearTimeout(timer);
    }
  }

  async #findRelease(): Promise<Pending | undefined> {
    const api = this.#d.apiBase ?? "https://api.github.com";
    const hdr = {
      accept: "application/vnd.github+json",
      ...(this.#etag ? { "if-none-match": this.#etag } : {}),
    };
    const res = await this.#get(
      `${api}/repos/${this.#d.repo}/releases?per_page=20`,
      hdr,
      undefined,
      true,
    );
    if (res.status !== 304) {
      if (!res.ok) throw new Error(`GitHub answered ${res.status}.`);
      this.#etag = res.headers.get("etag") ?? undefined;
      this.#candidate = this.#choose(await res.json());
    }
    if (!this.#candidate) return undefined;
    return this.#pending?.version === this.#candidate.version
      ? this.#pending
      : this.#resolve(this.#candidate);
  }

  #choose(releases: unknown): Candidate | undefined {
    if (!Array.isArray(releases)) throw new Error("GitHub's release list is not a list.");
    const wanted = R.manifestName(this.#d.current.platform, this.#d.current.arch);
    let best: Candidate | undefined;
    for (const r of releases as Record<string, unknown>[]) {
      const tag = r.tag_name;
      if (r.draft === true || typeof tag !== "string" || !tag.startsWith("v")) continue;
      const ver = tag.slice(1);
      if (ver.includes("-") || !R.parseVersion(ver) || !R.isNewer(ver, this.#d.current.version))
        continue;
      if (best && !R.isNewer(ver, best.version)) continue;
      const assets = new Map<string, string>();
      for (const a of (r.assets as Record<string, unknown>[] | undefined) ?? [])
        if (typeof a.name === "string" && typeof a.browser_download_url === "string")
          assets.set(a.name, a.browser_download_url);
      if (assets.has(wanted)) best = { tag, version: ver, assets };
    }
    return best;
  }

  #allowed(url: string): string {
    const prefix = this.#d.assetPrefix ?? `https://github.com/${this.#d.repo}/releases/download/`;
    if (!url.startsWith(prefix)) throw new Error(`Refused to download from ${url}.`);
    return url;
  }

  async #resolve(c: Candidate): Promise<Pending> {
    const { platform, arch } = this.#d.current;
    const res = await this.#get(
      this.#allowed(c.assets.get(R.manifestName(platform, arch)) ?? ""),
      {},
      undefined,
      true,
    );
    if (!res.ok) throw new Error(`The release's manifest could not be read (${res.status}).`);
    const manifest = R.parseManifest(await res.text());
    if (manifest.version !== c.version || manifest.platform !== platform || manifest.arch !== arch)
      throw new Error("The release's manifest is not for this release and platform.");
    const archiveUrl = c.assets.get(manifest.file);
    if (!archiveUrl) throw new Error(`The release has no ${manifest.file}.`);
    let packUrl: string | undefined;
    if (manifest.pack) {
      const u = c.assets.get(manifest.pack.file);
      try {
        if (!u) throw new Error(`The release has no ${manifest.pack.file}.`);
        packUrl = this.#allowed(u);
      } catch (e) {
        this.#d.log?.(
          `The release's block pack is not usable (${(e as Error).message}); changed files are fetched whole.`,
        );
      }
    }
    return { version: c.version, manifest, archiveUrl: this.#allowed(archiveUrl), packUrl };
  }

  async install(): Promise<void> {
    const pending = this.#pending;
    if (this.#d.disabled !== undefined) throw new Error(this.#d.disabled);
    if (!pending || this.#busy) throw new Error("There is no update to install.");
    this.#busy = true;
    const [current, staging] = [
      this.#d.current.version,
      stagingOf(this.#d.appPath, pending.version),
    ];
    try {
      await this.#preflight();
      const newApp = await this.#obtain(pending, staging);
      await this.#d.handOff({
        appPath: this.#d.appPath,
        newApp,
        oldApp: oldOf(this.#d.appPath),
        staging,
      });
      this.#d.quit();
    } catch (e) {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      this.#installFailed = true;
      this.#set({ current, kind: "error", message: errStr(e), version: pending.version });
      throw e;
    } finally {
      this.#busy = false;
    }
  }

  async #obtain(pending: Pending, staging: string): Promise<string> {
    const { manifest } = pending;
    const log = this.#d.log ?? (() => {});
    const fresh = async () => {
      await rm(staging, { recursive: true, force: true });
      await mkdir(staging, { recursive: true });
    };
    const check = async (newApp: string) => {
      await this.#checkBundle(newApp, manifest);
      await this.#d.verifyBundle?.(newApp, this.#d.appPath);
      return newApp;
    };
    if (manifest.treeProblem)
      log(
        `The release's file table is not usable (${manifest.treeProblem}); downloading it whole.`,
      );
    if (manifest.packProblem)
      log(
        `The release's block pack is not usable (${manifest.packProblem}); changed files are fetched whole.`,
      );
    if (manifest.tree && this.#d.delta !== false && pending.archiveUrl) {
      await fresh();
      try {
        return await check(
          await this.#byDifference(pending, pending.archiveUrl, manifest.tree, staging),
        );
      } catch (e) {
        if (e instanceof Limited || (e as NodeJS.ErrnoException)?.code === "ENOSPC") throw e;
        const r = errStr(e);
        log(
          e instanceof DeltaDeclined
            ? `Downloading the whole update: ${r}.`
            : `Updating by the difference failed (${r}); downloading the whole update.`,
        );
      }
    }
    await fresh();
    const [zip, unpacked] = [join(staging, "update.zip"), join(staging, "unpacked")];
    await this.#download(pending, zip);
    this.#set({ current: this.#d.current.version, kind: "installing", version: pending.version });
    await this.#d.extract(zip, unpacked);
    return check(join(unpacked, MAC_BUNDLE));
  }

  async #byDifference(
    pending: Pending,
    archiveUrl: string,
    tree: NonNullable<R.ReleaseManifest["tree"]>,
    staging: string,
  ) {
    const [current, { version }] = [this.#d.current.version, pending];
    const prog = this.#progress(pending, "difference");
    this.#set({ current, kind: "installing", version });
    const done = await assembleDelta({
      installed: this.#d.appPath,
      into: join(staging, "unpacked"),
      archiveUrl,
      archiveSize: pending.manifest.size,
      tree,
      pack:
        pending.manifest.pack && pending.packUrl
          ? { ...pending.manifest.pack, url: pending.packUrl }
          : undefined,
      get: (u, h, s) => this.#get(u, h, s),
      onPlan: (t) => prog(0, t, true),
      onProgress: (r, t) => prog(r, t, false),
      log: this.#d.log,
    });
    this.#set({ current, kind: "installing", version });
    this.#d.log?.(
      `Updated by the difference: fetched ${done.fetched} of ${pending.manifest.size} bytes, ${done.changed} files changed, ${done.reused} reused; ${done.byBlocks} made by their blocks, ${done.blocksReused} blocks reused.`,
    );
    return done.app;
  }

  #progress(pending: Pending, how: "difference" | "whole") {
    const current = this.#d.current.version;
    let announced = 0;
    return (received: number, total: number, force: boolean) => {
      const now = this.#at();
      if (!force && now - announced < 250) return;
      announced = now;
      this.#set({ current, kind: "downloading", version: pending.version, received, total, how });
    };
  }

  async #preflight(): Promise<void> {
    const { appPath } = this.#d;
    if (appPath.includes("/AppTranslocation/"))
      throw new Error(
        "Cycle is running from a temporary read-only copy, which happens when it is opened straight from a download. Move Cycle.app to Applications, open it from there, and try again.",
      );
    try {
      await access(dirname(appPath), constants.W_OK);
    } catch {
      throw new Error(
        `Cycle cannot replace itself: you cannot write to ${dirname(appPath)}. Move Cycle.app to a folder you own (such as ~/Applications) and try again.`,
      );
    }
  }

  async #download(pending: Pending, to: string): Promise<void> {
    const { manifest } = pending;
    if (!pending.archiveUrl) throw new Error("The update has no address.");
    const res = await this.#get(pending.archiveUrl);
    if (!res.ok || !res.body)
      throw new Error(`The update could not be downloaded (${res.status}).`);
    const hash = createHash("sha256");
    let received = 0;
    const report = this.#progress(pending, "whole");
    report(0, manifest.size, true);
    await pipeline(
      Readable.fromWeb(res.body as never),
      async function* (src: AsyncIterable<Uint8Array>) {
        for await (const c of src) {
          received += c.length;
          if (received > manifest.size)
            throw new Error("The update is larger than its manifest says.");
          hash.update(c);
          report(received, manifest.size, false);
          yield c;
        }
      },
      createWriteStream(to),
    );
    report(received, manifest.size, true);
    if (received !== manifest.size) throw new Error("The update arrived incomplete.");
    if (hash.digest("hex") !== manifest.sha256)
      throw new Error("The update does not match its checksum, so it was not installed.");
  }

  async #checkBundle(newApp: string, manifest: R.ReleaseManifest): Promise<void> {
    let info: Record<string, unknown>;
    try {
      info = JSON.parse(await readFile(join(newApp, "Contents/Resources/app", BUILD_FILE), "utf8"));
    } catch {
      throw new Error(`The update does not contain ${basename(newApp)} as expected.`);
    }
    if (
      info.version !== manifest.version ||
      info.platform !== manifest.platform ||
      info.arch !== manifest.arch
    )
      throw new Error("The update is not the version and platform its manifest names.");
  }
}

export const teamOf = (listing: string): string | undefined => {
  const m = /^TeamIdentifier=(\S+)$/m.exec(listing);
  return m && m[1] !== "not" ? m[1] : undefined;
};

export const verifySameTeam =
  (codesign: (args: string[]) => Promise<string>) =>
  async (newApp: string, currentApp: string): Promise<void> => {
    const team = teamOf(await codesign(["-dv", "--verbose=4", currentApp]).catch(() => ""));
    if (!team) return;
    await codesign(["--verify", "--deep", "--strict", newApp]).catch(() => {
      throw new Error("The update's signature is not valid, so it was not installed.");
    });
    if (teamOf(await codesign(["-dv", "--verbose=4", newApp]).catch(() => "")) !== team)
      throw new Error(
        "The update is not signed by the same team as this app, so it was not installed.",
      );
  };

export const cleanStale = async (appPath: string): Promise<void> => {
  const [parent, old] = [dirname(appPath), basename(oldOf(appPath))];
  for (const name of await readdir(parent).catch(() => [] as string[]))
    if (name.startsWith(`.${APP_NAME}-update-`) || name === old)
      await rm(join(parent, name), { recursive: true, force: true }).catch(() => {});
};
