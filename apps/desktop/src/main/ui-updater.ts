import { rm, writeFile } from "node:fs/promises";
import {
  parseManifest,
  UI_RELEASE_TAG,
  uiManifestName,
  uiSignatureName,
} from "../shared/ui-bundle.ts";
import { sha256Hex } from "./ui-crypto.ts";
import type { UiStore } from "./ui-store.ts";

export const UI_CHECK_EVERY_MS = 5 * 60_000;
const [SMALL_MS, ARCHIVE_MS] = [30_000, 300_000];

export type UiUpdateState = { disabled?: string; installed?: number; error?: string };
export type UiUpdaterDeps = {
  store: UiStore;
  contract: number;
  hasKeys: boolean;
  verify: (bytes: Uint8Array, signature: string, keyId: string) => boolean;
  repo: string;
  baseUrl?: string;
  fetch: typeof fetch;
  extract: (zip: string, into: string) => Promise<void>;
  bundledVersion: number;
  holdOff?: () => boolean;
  emit: (state: UiUpdateState) => void;
  log?: (message: string) => void;
  setInterval?: typeof setInterval;
  clearInterval?: typeof clearInterval;
};

export class UiUpdater {
  readonly #d: UiUpdaterDeps;
  #state: UiUpdateState;
  #etag: string | undefined;
  #busy = false;
  #timer: unknown;

  constructor(deps: UiUpdaterDeps) {
    this.#d = deps;
    this.#state = deps.hasKeys ? {} : { disabled: "This build takes no interface updates." };
  }
  get state(): UiUpdateState {
    return this.#state;
  }
  #set(s: UiUpdateState): void {
    const same = JSON.stringify(s) === JSON.stringify(this.#state);
    this.#state = s;
    if (!same) this.#d.emit(s);
  }
  #log = (m: string) => this.#d.log?.(m);

  start(everyMs = UI_CHECK_EVERY_MS): void {
    if (this.#state.disabled !== undefined) return;
    void this.check();
    this.#timer = (this.#d.setInterval ?? setInterval)(() => void this.check(), everyMs);
  }
  stop(): void {
    if (this.#timer !== undefined) (this.#d.clearInterval ?? clearInterval)(this.#timer as never);
    this.#timer = undefined;
  }
  noteInstalled(uiVersion: number | undefined): void {
    if (this.#state.disabled === undefined)
      this.#set(uiVersion !== undefined ? { installed: uiVersion } : {});
  }
  #get = (url: string, headers: Record<string, string>, ms: number) =>
    this.#d.fetch(url, { headers, signal: AbortSignal.timeout(ms), redirect: "follow" });

  async check(): Promise<UiUpdateState> {
    const { contract } = this.#d;
    if (this.#state.disabled !== undefined || this.#busy || this.#d.holdOff?.() === true)
      return this.#state;
    this.#busy = true;
    const keep = (error?: string): UiUpdateState => {
      const inst = this.#state.installed;
      this.#set({
        ...(inst !== undefined ? { installed: inst } : {}),
        ...(error !== undefined ? { error } : {}),
      });
      return this.#state;
    };
    try {
      const base =
        this.#d.baseUrl ??
        `https://github.com/${this.#d.repo}/releases/download/${UI_RELEASE_TAG}/`;
      const mRes = await this.#get(
        `${base}${uiManifestName(contract)}`,
        this.#etag ? { "If-None-Match": this.#etag } : {},
        SMALL_MS,
      );
      if (mRes.status === 404 || mRes.status === 304) return keep();
      if (!mRes.ok) throw new Error(`The interface manifest answered ${mRes.status}.`);
      const etag = mRes.headers.get("etag") ?? undefined;
      const manifestBytes = new Uint8Array(await mRes.arrayBuffer());
      const sRes = await this.#get(`${base}${uiSignatureName(contract)}`, {}, SMALL_MS);
      if (!sRes.ok) throw new Error(`The interface signature answered ${sRes.status}.`);
      const sig = await sRes.text();
      const settled = (msg: string): UiUpdateState => {
        this.#etag = etag;
        this.#log(msg);
        return keep();
      };
      const manifest = parseManifest(manifestBytes);
      if (!manifest) return settled("The interface manifest is not valid.");
      if (!this.#d.verify(manifestBytes, sig, manifest.keyId))
        return settled("The interface manifest's signature does not hold.");
      if (manifest.contract !== contract)
        return settled("The interface bundle is for another contract major.");
      const known = await this.#d.store.readState();
      if (manifest.uiVersion <= Math.max(known.floor, this.#d.bundledVersion)) {
        this.#etag = etag;
        return keep();
      }
      const arc = await this.#get(`${base}${manifest.file}`, {}, ARCHIVE_MS);
      if (!arc.ok) throw new Error(`The interface archive answered ${arc.status}.`);
      const bytes = new Uint8Array(await arc.arrayBuffer());
      if (bytes.length !== manifest.size || sha256Hex(bytes) !== manifest.sha256)
        throw new Error("The interface archive is not what the manifest says.");

      const staging = await this.#d.store.newStaging(manifest.uiVersion);
      const zip = `${staging}.zip`;
      try {
        await writeFile(zip, bytes);
        await this.#d.extract(zip, staging);
        const res = await this.#d.store.install(staging, manifestBytes, sig);
        if (!res.ok) {
          await rm(staging, { recursive: true, force: true });
          const msg = `The interface bundle was refused: ${res.reason}`;
          if (!res.transient) return settled(msg);
          this.#log(msg);
          return keep();
        }
        this.#etag = etag;
        this.#log(`Interface ${res.uiVersion} is ready.`);
        this.#set({ installed: res.uiVersion });
      } finally {
        await rm(zip, { force: true });
        await rm(staging, { recursive: true, force: true });
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.#log(`Interface update: ${msg}`);
      keep(msg);
    } finally {
      this.#busy = false;
    }
    return this.#state;
  }
}

export const checkEverything = async <S>(
  app: { check: (manual: boolean) => Promise<S> },
  page: { check: () => Promise<unknown> } | undefined,
  log: (message: string) => void = () => {},
): Promise<S> => {
  page?.check().catch((e) => log(`Interface update check: ${String(e)}`));
  return app.check(true);
};
