import { rm } from "node:fs/promises";
import * as MG from "@cycle/model-gateway";
import type * as P from "@cycle/protocol";
import { teamProviderPath } from "./data-dir.ts";
import type * as gw from "./gateway.ts";
import { type Logger, silentLogger } from "./logger.ts";

const DEFAULT_RETRY_MS = 30_000;
const DEFAULT_AUTH_WAIT_MS = 10_000;

type Fetch = MG.Fetcher | undefined;
const modelsSig = (models: readonly MG.CompanyModel[]): string =>
  JSON.stringify(models.map(MG.teamModelInfo));

type TeamProviderOptions = {
  log?: Logger;
  fetch?: Fetch;
  retryIntervalMs?: number;
  authWaitTimeoutMs?: number;
  hasClients?: () => boolean;
  onAuthNeeded?: (event: P.GatewayAuthNeeded) => void;
};

type AuthWaiter = { resolve: (updated: boolean) => void; timer: ReturnType<typeof setTimeout> };
type Inflight = {
  promise: Promise<P.TeamStatus>;
  epoch: number;
  credentialVersion: number;
  force: boolean;
};

export class TeamProvider {
  readonly #gateway: gw.GatewayCredentialStore;
  readonly #log: Logger;
  readonly #fetch: Fetch;
  readonly #retryMs: number;
  readonly #authWaitMs: number;
  readonly #hasClients: (() => boolean) | undefined;
  readonly #listeners = new Set<() => void>();
  readonly #modelsListeners = new Set<() => void>();
  readonly #authListeners = new Set<(event: P.GatewayAuthNeeded) => void>();
  readonly #authWaiters = new Set<AuthWaiter>();
  readonly #unsubGateway: () => void;
  readonly #refreshAuthWaiters = new Map<number, number>();

  #credential: gw.StoredGatewayCredential | null;
  #state: P.TeamState;
  #reason: P.TeamReason | null = null;
  #syncedAt: string | null = null;
  #models: MG.CompanyModel[] = [];
  #retryTimer: ReturnType<typeof setTimeout> | null = null;
  #healing: Promise<boolean> | null = null;
  #inflight: Inflight | null = null;
  #epoch = 0;
  #credVersion = 0;
  #timedOutVersion: number | null = null;
  #refreshSeq = 0;
  #closed = false;

  private constructor(
    gateway: gw.GatewayCredentialStore,
    cred: gw.StoredGatewayCredential | null,
    opts: TeamProviderOptions,
  ) {
    this.#gateway = gateway;
    this.#credential = cred;
    this.#log = opts.log ?? silentLogger;
    this.#fetch = opts.fetch;
    this.#retryMs = opts.retryIntervalMs ?? DEFAULT_RETRY_MS;
    this.#authWaitMs = opts.authWaitTimeoutMs ?? DEFAULT_AUTH_WAIT_MS;
    this.#hasClients = opts.hasClients;
    if (opts.onAuthNeeded) this.#authListeners.add(opts.onAuthNeeded);
    this.#state = cred === null ? "disconnected" : "connecting";
    this.#unsubGateway = gateway.onChange((ev, next) => this.#onGatewayChanged(ev, next));
  }

  static async load(
    gateway: gw.GatewayCredentialStore,
    opts: TeamProviderOptions = {},
  ): Promise<TeamProvider> {
    if (gateway.dataDir !== undefined)
      await rm(teamProviderPath(gateway.dataDir), { force: true }).catch(() => undefined);
    const cred = (await gateway.readCredential()) ?? null;
    const team = new TeamProvider(gateway, cred, opts);
    if (cred !== null) void team.refresh();
    return team;
  }

  onChange = (fn: () => void): (() => void) => {
    this.#listeners.add(fn);
    return () => void this.#listeners.delete(fn);
  };
  onModelsChange = (fn: () => void): (() => void) => {
    this.#modelsListeners.add(fn);
    return () => void this.#modelsListeners.delete(fn);
  };
  onAuthNeeded = (fn: (ev: P.GatewayAuthNeeded) => void): (() => void) => {
    this.#authListeners.add(fn);
    return () => void this.#authListeners.delete(fn);
  };

  status(): P.TeamStatus {
    const c = this.#credential;
    const models = this.#models.map((m) => {
      const i = MG.teamModelInfo(m);
      return {
        id: m.id,
        ref: i.id,
        name: i.name,
        vendor: m.vendor ?? "team",
        vendorName: i.provider.name,
        contextWindow: i.contextWindow,
        efforts: i.efforts.map((e) => e.id),
      };
    });
    return {
      state: this.#state,
      sub: c?.userId ?? null,
      tokenId: null,
      label: c?.label ?? null,
      reason: this.#reason,
      syncedAt: this.#syncedAt,
      models,
    };
  }

  models = (): MG.ProviderModelInfo[] => this.#models.map(MG.teamModelInfo);

  resolve(modelId: string): { model: MG.CompanyModel; apiKey: string } | null {
    const [c, m] = [this.#credential, this.#models.find((e) => e.id === modelId)];
    return c && m ? { model: m, apiKey: c.token } : null;
  }

  refresh(options: { force?: boolean } = {}): Promise<P.TeamStatus> {
    if (this.#closed || !this.#credential) return Promise.resolve(this.status());
    const force = options.force === true;
    const inf = this.#inflight;
    if (
      inf &&
      inf.epoch === this.#epoch &&
      inf.credentialVersion === this.#credVersion &&
      (!force || inf.force)
    )
      return inf.promise;
    const [epoch, credentialVersion, seq] = [this.#epoch, this.#credVersion, ++this.#refreshSeq];
    const entry: Inflight = {
      epoch,
      credentialVersion,
      force,
      promise: this.#runRefresh(epoch, seq, force),
    };
    this.#inflight = entry;
    void entry.promise.finally(() => {
      if (this.#inflight === entry) this.#inflight = null;
    });
    return entry.promise;
  }

  async recoverAuth(
    source: P.GatewayAuthNeededSource,
    failed?: { credentialVersion?: number; token?: string },
  ): Promise<boolean> {
    const healed = await this.#recoverAuthCore(source, failed);
    if (healed && source === "inference" && !this.#models.length && this.#inflight) {
      await this.#inflight.promise;
      return !this.#closed && this.#credential !== null && this.#reason !== "account_disabled";
    }
    return healed;
  }

  #recoverAuthCore(
    source: P.GatewayAuthNeededSource,
    failed?: { credentialVersion?: number; token?: string },
  ): Promise<boolean> {
    if (this.#closed || !this.#credential) return Promise.resolve(false);
    if (
      (failed?.credentialVersion !== undefined && this.#credVersion !== failed.credentialVersion) ||
      (failed?.token !== undefined && this.#credential.token !== failed.token)
    )
      return Promise.resolve(true);
    if (this.#reason === "account_disabled") return Promise.resolve(false);
    if (this.#healing) return this.#healing;
    const canNotify = this.#hasClients ? this.#hasClients() : this.#authListeners.size > 0;
    if (!canNotify || this.#timedOutVersion === this.#credVersion) {
      if (source === "inference" && (this.#state !== "error" || this.#reason !== "unauthorized")) {
        [this.#state, this.#reason] = ["error", "unauthorized"];
        this.#changed();
      }
      return Promise.resolve(false);
    }
    const [startVer, startEpoch] = [this.#credVersion, this.#epoch];
    const run = this.#waitForCredUpdate(source)
      .then((updated) => {
        if (
          !updated &&
          source === "inference" &&
          !this.#closed &&
          this.#credential &&
          this.#credVersion === startVer &&
          this.#epoch === startEpoch &&
          this.#reason !== "account_disabled"
        ) {
          [this.#state, this.#reason] = ["error", "unauthorized"];
          this.#changed();
        }
        return updated;
      })
      .finally(() => {
        if (this.#healing === run) this.#healing = null;
      });
    this.#healing = run;
    return run;
  }

  reportAccountDisabled(source: P.GatewayAuthNeededSource, failed?: { token?: string }): void {
    if (
      this.#closed ||
      !this.#credential ||
      (failed?.token !== undefined && this.#credential.token !== failed.token)
    )
      return;
    this.#epoch++;
    this.#refreshSeq++;
    this.#cancelRetry();
    [this.#state, this.#reason] = ["error", "account_disabled"];
    this.#log.warn("team_models_failed", { reason: "account_disabled" });
    const hadModels = this.#models.length > 0;
    this.#models = [];
    this.#settleWaiters(false);
    this.#changed();
    if (hadModels) this.#modelsChanged();
    this.#emitAuthNeeded({ reason: "account_disabled", source });
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#epoch++;
    this.#refreshSeq++;
    this.#unsubGateway();
    this.#cancelRetry();
    this.#settleWaiters(false);
  }

  #stale = (epoch: number, seq: number): boolean =>
    this.#closed || epoch !== this.#epoch || seq !== this.#refreshSeq || !this.#credential;

  #fetchModels = (cred: gw.StoredGatewayCredential, force: boolean): Promise<MG.GatewayModel[]> =>
    new MG.PortalClient(cred.baseUrl, this.#fetch ? { fetch: this.#fetch } : {}).models(
      cred.token,
      force ? { force: true } : {},
    );

  async #runRefresh(epoch: number, seq: number, force: boolean): Promise<P.TeamStatus> {
    const [cred, credVer] = [this.#credential, this.#credVersion];
    if (!cred || this.#stale(epoch, seq)) return this.status();
    this.#cancelRetry();
    try {
      return this.#applySuccess(epoch, seq, cred.baseUrl, await this.#fetchModels(cred, force));
    } catch (e) {
      if (this.#stale(epoch, seq)) return this.status();
      const reason = MG.portalReasonOf(e);
      if (reason === "unauthorized") {
        this.#refreshAuthWaiters.set(seq, epoch);
        let healed = false;
        try {
          healed = await this.recoverAuth("refresh", {
            credentialVersion: credVer,
            token: cred.token,
          });
        } finally {
          this.#refreshAuthWaiters.delete(seq);
        }
        if (this.#stale(epoch, seq)) return this.status();
        if (healed && this.#credential) {
          const next = this.#credential;
          try {
            return this.#applySuccess(
              epoch,
              seq,
              next.baseUrl,
              await this.#fetchModels(next, force),
            );
          } catch (re) {
            return this.#applyFailure(epoch, seq, MG.portalReasonOf(re));
          }
        }
      }
      return this.#applyFailure(epoch, seq, reason);
    }
  }

  #applySuccess(
    epoch: number,
    seq: number,
    baseUrl: string,
    entries: MG.GatewayModel[],
  ): P.TeamStatus {
    if (this.#stale(epoch, seq)) return this.status();
    const prevSig = modelsSig(this.#models);
    const models = MG.parsePortalModels(entries, baseUrl);
    this.#models = models;
    [this.#state, this.#reason, this.#syncedAt] = [
      models.length === 0 ? "error" : "connected",
      models.length === 0 ? "empty_catalog" : null,
      new Date().toISOString(),
    ];
    this.#cancelRetry();
    this.#changed();
    if (modelsSig(models) !== prevSig) this.#modelsChanged();
    return this.status();
  }

  #applyFailure(epoch: number, seq: number, reason: P.TeamReason): P.TeamStatus {
    if (this.#stale(epoch, seq)) return this.status();
    if (reason === "account_disabled") {
      this.reportAccountDisabled("refresh");
      return this.status();
    }
    [this.#reason, this.#state] = [reason, "error"];
    this.#log.warn("team_models_failed", { reason });
    if (reason === "unauthorized") this.#cancelRetry();
    else if (reason === "unreachable") this.#scheduleRetry();
    this.#changed();
    return this.status();
  }

  #onGatewayChanged(event: gw.GatewayCredentialChange, next?: gw.StoredGatewayCredential): void {
    if (this.#closed) return;
    if (event === "clear") {
      this.#epoch++;
      this.#refreshSeq++;
      this.#timedOutVersion = null;
      this.#cancelRetry();
      [this.#credential, this.#models, this.#reason, this.#syncedAt, this.#state] = [
        null,
        [],
        null,
        null,
        "disconnected",
      ];
      this.#settleWaiters(false);
      this.#changed();
      this.#modelsChanged();
      return;
    }
    if (next) {
      this.#applyCredentialSet(next);
      return;
    }
    void this.#gateway.readCredential().then((loaded) => {
      if (!this.#closed && loaded) this.#applyCredentialSet(loaded);
    });
  }

  #applyCredentialSet(next: gw.StoredGatewayCredential): void {
    const prev = this.#credential;
    const idChanged = !prev || prev.userId !== next.userId || prev.baseUrl !== next.baseUrl;
    this.#credential = next;
    this.#credVersion++;
    this.#timedOutVersion = null;
    this.#cancelRetry();
    let [statusChanged, modelsCleared] = [false, false];
    if (idChanged) {
      this.#epoch++;
      if (this.#models.length > 0) {
        this.#models = [];
        modelsCleared = true;
      }
      [this.#syncedAt, this.#reason, this.#state, statusChanged] = [null, null, "connecting", true];
    } else if (this.#state !== "connected") {
      [this.#reason, this.#state, statusChanged] = [null, "connecting", true];
    }
    const wasWaiting = !idChanged && this.#refreshAuthWaiters.get(this.#refreshSeq) === this.#epoch;
    if (statusChanged) this.#changed();
    if (modelsCleared) this.#modelsChanged();
    if (!wasWaiting) void this.refresh();
    this.#settleWaiters(true);
  }

  #waitForCredUpdate(source: P.GatewayAuthNeededSource): Promise<boolean> {
    if (this.#state !== "connecting" && !(source === "inference" && this.#state === "connected")) {
      [this.#state, this.#reason] = ["connecting", null];
      this.#changed();
    }
    const startVer = this.#credVersion;
    return new Promise<boolean>((resolve) => {
      const waiter: AuthWaiter = {
        resolve: (updated) => {
          if (!this.#authWaiters.delete(waiter)) return;
          clearTimeout(waiter.timer);
          resolve(updated);
        },
        timer: setTimeout(() => {
          if (this.#credVersion === startVer) this.#timedOutVersion = startVer;
          waiter.resolve(false);
        }, this.#authWaitMs),
      };
      waiter.timer.unref?.();
      this.#authWaiters.add(waiter);
      this.#emitAuthNeeded({ reason: "unauthorized", source });
    });
  }

  #settleWaiters(u: boolean): void {
    for (const w of [...this.#authWaiters]) w.resolve(u);
  }
  #changed(): void {
    for (const fn of [...this.#listeners]) fn();
  }
  #modelsChanged(): void {
    for (const fn of [...this.#modelsListeners]) fn();
  }
  #emitAuthNeeded(ev: P.GatewayAuthNeeded): void {
    for (const fn of [...this.#authListeners]) fn(ev);
  }

  #scheduleRetry(): void {
    if (this.#closed || !this.#credential || this.#retryTimer) return;
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null;
      if (!this.#closed && this.#credential) void this.refresh();
    }, this.#retryMs);
    this.#retryTimer.unref?.();
  }

  #cancelRetry(): void {
    if (!this.#retryTimer) return;
    clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
  }
}
