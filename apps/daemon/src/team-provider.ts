import { rm } from "node:fs/promises";
import {
  type CompanyModel,
  type Fetcher,
  type GatewayModel,
  PortalClient,
  type ProviderModelInfo,
  parsePortalModels,
  portalReasonOf,
  teamModelInfo,
} from "@cycle/model-gateway";
import type {
  GatewayAuthNeeded,
  GatewayAuthNeededSource,
  TeamReason,
  TeamState,
  TeamStatus,
} from "@cycle/protocol";
import { teamProviderPath } from "./data-dir.ts";
import type {
  GatewayCredentialChange,
  GatewayCredentialStore,
  StoredGatewayCredential,
} from "./gateway.ts";
import { type Logger, silentLogger } from "./logger.ts";

const DEFAULT_RETRY_INTERVAL_MS = 30_000;
const DEFAULT_AUTH_WAIT_TIMEOUT_MS = 10_000;

type Fetch = Fetcher | undefined;
const portalAt = (url: string, fetch: Fetch): PortalClient =>
  new PortalClient(url, fetch === undefined ? {} : { fetch });

const modelsSignature = (models: readonly CompanyModel[]): string =>
  JSON.stringify(models.map(teamModelInfo));

type TeamProviderOptions = {
  log?: Logger;
  fetch?: Fetch;
  retryIntervalMs?: number;
  authWaitTimeoutMs?: number;
  hasClients?: () => boolean;
  onAuthNeeded?: (event: GatewayAuthNeeded) => void;
};

type AuthWaiter = {
  resolve: (updated: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
};

export class TeamProvider {
  readonly #gateway: GatewayCredentialStore;
  readonly #log: Logger;
  readonly #fetch: Fetch;
  readonly #retryIntervalMs: number;
  readonly #authWaitTimeoutMs: number;
  readonly #hasClients: (() => boolean) | undefined;
  readonly #listeners = new Set<() => void>();
  readonly #modelsListeners = new Set<() => void>();
  readonly #authNeededListeners = new Set<(event: GatewayAuthNeeded) => void>();
  readonly #authWaiters = new Set<AuthWaiter>();
  readonly #unsubscribeGateway: () => void;

  #credential: StoredGatewayCredential | null;
  #state: TeamState;
  #reason: TeamReason | null = null;
  #syncedAt: string | null = null;
  #models: CompanyModel[] = [];
  #retryTimer: ReturnType<typeof setTimeout> | null = null;
  #healing: Promise<boolean> | null = null;
  #inflightRefresh: {
    promise: Promise<TeamStatus>;
    epoch: number;
    credentialVersion: number;
    force: boolean;
  } | null = null;
  readonly #refreshAuthWaiters = new Map<number, number>();
  #epoch = 0;
  #credentialVersion = 0;
  #authWaitTimedOutVersion: number | null = null;
  #refreshSeq = 0;
  #closed = false;

  private constructor(
    gateway: GatewayCredentialStore,
    credential: StoredGatewayCredential | null,
    options: TeamProviderOptions,
  ) {
    this.#gateway = gateway;
    this.#credential = credential;
    this.#log = options.log ?? silentLogger;
    this.#fetch = options.fetch;
    this.#retryIntervalMs = options.retryIntervalMs ?? DEFAULT_RETRY_INTERVAL_MS;
    this.#authWaitTimeoutMs = options.authWaitTimeoutMs ?? DEFAULT_AUTH_WAIT_TIMEOUT_MS;
    this.#hasClients = options.hasClients;
    if (options.onAuthNeeded !== undefined) this.#authNeededListeners.add(options.onAuthNeeded);
    this.#state = credential === null ? "disconnected" : "connecting";
    this.#unsubscribeGateway = gateway.onChange((event, next) =>
      this.#onGatewayChanged(event, next),
    );
  }

  static async load(
    gateway: GatewayCredentialStore,
    options: TeamProviderOptions = {},
  ): Promise<TeamProvider> {
    if (gateway.dataDir !== undefined) {
      await rm(teamProviderPath(gateway.dataDir), { force: true }).catch(() => undefined);
    }
    const credential = (await gateway.readCredential()) ?? null;
    const team = new TeamProvider(gateway, credential, options);
    if (credential !== null) void team.refresh();
    return team;
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  onModelsChange(listener: () => void): () => void {
    this.#modelsListeners.add(listener);
    return () => {
      this.#modelsListeners.delete(listener);
    };
  }

  onAuthNeeded(listener: (event: GatewayAuthNeeded) => void): () => void {
    this.#authNeededListeners.add(listener);
    return () => {
      this.#authNeededListeners.delete(listener);
    };
  }

  status(): TeamStatus {
    const cred = this.#credential;
    return {
      state: this.#state,
      sub: cred?.userId ?? null,
      tokenId: null,
      label: cred?.label ?? null,
      reason: this.#reason,
      syncedAt: this.#syncedAt,
      models: this.#models.map((model) => {
        const info = teamModelInfo(model);
        return {
          id: model.id,
          ref: info.id,
          name: info.name,
          vendor: model.vendor ?? "team",
          vendorName: info.provider.name,
          contextWindow: info.contextWindow,
          efforts: info.efforts.map((effort) => effort.id),
        };
      }),
    };
  }

  models(): ProviderModelInfo[] {
    return this.#models.map(teamModelInfo);
  }

  resolve(modelId: string): { model: CompanyModel; apiKey: string } | null {
    const cred = this.#credential;
    const model = this.#models.find((entry) => entry.id === modelId);
    return cred && model ? { model, apiKey: cred.token } : null;
  }

  refresh(options: { force?: boolean } = {}): Promise<TeamStatus> {
    if (this.#closed || this.#credential === null) return Promise.resolve(this.status());
    const force = options.force === true;
    const inflight = this.#inflightRefresh;
    if (
      inflight !== null &&
      inflight.epoch === this.#epoch &&
      inflight.credentialVersion === this.#credentialVersion &&
      (!force || inflight.force)
    ) {
      return inflight.promise;
    }

    const epoch = this.#epoch;
    const credentialVersion = this.#credentialVersion;
    const seq = ++this.#refreshSeq;
    const entry = {
      epoch,
      credentialVersion,
      force,
      promise: this.#runRefresh(epoch, seq, force),
    };
    this.#inflightRefresh = entry;
    void entry.promise.finally(() => {
      if (this.#inflightRefresh === entry) this.#inflightRefresh = null;
    });
    return entry.promise;
  }

  async recoverAuth(
    source: GatewayAuthNeededSource,
    failed?: { credentialVersion?: number; token?: string },
  ): Promise<boolean> {
    const healed = await this.#recoverAuthCore(source, failed);
    if (
      healed &&
      source === "inference" &&
      this.#models.length === 0 &&
      this.#inflightRefresh !== null
    ) {
      await this.#inflightRefresh.promise;
      return !this.#closed && this.#credential !== null && this.#reason !== "account_disabled";
    }
    return healed;
  }

  #recoverAuthCore(
    source: GatewayAuthNeededSource,
    failed?: { credentialVersion?: number; token?: string },
  ): Promise<boolean> {
    if (this.#closed || this.#credential === null) return Promise.resolve(false);
    if (
      (failed?.credentialVersion !== undefined &&
        this.#credentialVersion !== failed.credentialVersion) ||
      (failed?.token !== undefined && this.#credential.token !== failed.token)
    ) {
      return Promise.resolve(true);
    }
    if (this.#reason === "account_disabled") return Promise.resolve(false);
    if (this.#healing !== null) return this.#healing;
    const canNotify =
      this.#hasClients !== undefined ? this.#hasClients() : this.#authNeededListeners.size > 0;
    if (!canNotify || this.#authWaitTimedOutVersion === this.#credentialVersion) {
      if (source === "inference" && (this.#state !== "error" || this.#reason !== "unauthorized")) {
        this.#state = "error";
        this.#reason = "unauthorized";
        this.#changed();
      }
      return Promise.resolve(false);
    }
    const startVersion = this.#credentialVersion;
    const startEpoch = this.#epoch;
    const run = this.#waitForCredentialUpdate(source)
      .then((updated) => {
        if (
          !updated &&
          source === "inference" &&
          !this.#closed &&
          this.#credential !== null &&
          this.#credentialVersion === startVersion &&
          this.#epoch === startEpoch &&
          this.#reason !== "account_disabled"
        ) {
          this.#state = "error";
          this.#reason = "unauthorized";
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

  reportAccountDisabled(source: GatewayAuthNeededSource, failed?: { token?: string }): void {
    if (this.#closed || this.#credential === null) return;
    if (failed?.token !== undefined && this.#credential.token !== failed.token) return;
    this.#epoch++;
    this.#refreshSeq++;
    this.#cancelRetry();
    this.#state = "error";
    this.#reason = "account_disabled";
    this.#log.warn("team_models_failed", { reason: "account_disabled" });
    const hadModels = this.#models.length > 0;
    this.#models = [];
    this.#settleAuthWaiters(false);
    this.#changed();
    if (hadModels) this.#modelsChanged();
    this.#emitAuthNeeded({ reason: "account_disabled", source });
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#epoch++;
    this.#refreshSeq++;
    this.#unsubscribeGateway();
    this.#cancelRetry();
    this.#settleAuthWaiters(false);
  }

  async #runRefresh(epoch: number, seq: number, force: boolean): Promise<TeamStatus> {
    const cred = this.#credential;
    const credVersion = this.#credentialVersion;
    if (this.#closed || cred === null || epoch !== this.#epoch || seq !== this.#refreshSeq) {
      return this.status();
    }
    this.#cancelRetry();
    try {
      const entries = await this.#fetchModels(cred, force);
      return this.#applySuccess(epoch, seq, cred.baseUrl, entries);
    } catch (error) {
      if (this.#closed || epoch !== this.#epoch || seq !== this.#refreshSeq || !this.#credential) {
        return this.status();
      }
      const reason = portalReasonOf(error);
      if (reason === "unauthorized") {
        this.#refreshAuthWaiters.set(seq, epoch);
        let healed = false;
        try {
          healed = await this.recoverAuth("refresh", {
            credentialVersion: credVersion,
            token: cred.token,
          });
        } finally {
          this.#refreshAuthWaiters.delete(seq);
        }
        if (
          this.#closed ||
          epoch !== this.#epoch ||
          seq !== this.#refreshSeq ||
          !this.#credential
        ) {
          return this.status();
        }
        if (healed) {
          const nextCred = this.#credential;
          try {
            const entries = await this.#fetchModels(nextCred, force);
            return this.#applySuccess(epoch, seq, nextCred.baseUrl, entries);
          } catch (retryError) {
            return this.#applyFailure(epoch, seq, portalReasonOf(retryError));
          }
        }
      }
      return this.#applyFailure(epoch, seq, reason);
    }
  }

  #fetchModels(cred: StoredGatewayCredential, force: boolean): Promise<GatewayModel[]> {
    const portal = portalAt(cred.baseUrl, this.#fetch);
    return portal.models(cred.token, force ? { force: true } : {});
  }

  #applySuccess(epoch: number, seq: number, baseUrl: string, entries: GatewayModel[]): TeamStatus {
    if (this.#closed || epoch !== this.#epoch || seq !== this.#refreshSeq || !this.#credential) {
      return this.status();
    }
    const previousSignature = modelsSignature(this.#models);
    const models = parsePortalModels(entries, baseUrl);
    this.#models = models;
    this.#state = models.length === 0 ? "error" : "connected";
    this.#reason = models.length === 0 ? "empty_catalog" : null;
    this.#syncedAt = new Date().toISOString();
    this.#cancelRetry();
    this.#changed();
    if (modelsSignature(models) !== previousSignature) this.#modelsChanged();
    return this.status();
  }

  #applyFailure(epoch: number, seq: number, reason: TeamReason): TeamStatus {
    if (this.#closed || epoch !== this.#epoch || seq !== this.#refreshSeq || !this.#credential) {
      return this.status();
    }
    if (reason === "account_disabled") {
      this.reportAccountDisabled("refresh");
      return this.status();
    }

    this.#reason = reason;
    this.#state = "error";
    this.#log.warn("team_models_failed", { reason });

    if (reason === "unauthorized") {
      this.#cancelRetry();
      this.#changed();
      return this.status();
    }

    if (reason === "unreachable") {
      this.#scheduleRetry();
    }
    this.#changed();
    return this.status();
  }

  #onGatewayChanged(event: GatewayCredentialChange, next?: StoredGatewayCredential): void {
    if (this.#closed) return;
    if (event === "clear") {
      this.#epoch++;
      this.#refreshSeq++;
      this.#authWaitTimedOutVersion = null;
      this.#cancelRetry();
      this.#credential = null;
      this.#models = [];
      this.#reason = null;
      this.#syncedAt = null;
      this.#state = "disconnected";
      this.#settleAuthWaiters(false);
      this.#changed();
      this.#modelsChanged();
      return;
    }

    if (next !== undefined) {
      this.#applyCredentialSet(next);
      return;
    }
    void this.#gateway.readCredential().then((loaded) => {
      if (!this.#closed && loaded !== undefined) this.#applyCredentialSet(loaded);
    });
  }

  #applyCredentialSet(next: StoredGatewayCredential): void {
    const previous = this.#credential;
    const identityChanged =
      previous === null || previous.userId !== next.userId || previous.baseUrl !== next.baseUrl;
    this.#credential = next;
    this.#credentialVersion++;
    this.#authWaitTimedOutVersion = null;
    this.#cancelRetry();

    let statusChanged = false;
    let modelsCleared = false;
    if (identityChanged) {
      this.#epoch++;
      if (this.#models.length > 0) {
        this.#models = [];
        modelsCleared = true;
      }
      this.#syncedAt = null;
      this.#reason = null;
      this.#state = "connecting";
      statusChanged = true;
    } else if (this.#state !== "connected") {
      this.#reason = null;
      this.#state = "connecting";
      statusChanged = true;
    }

    const refreshWasWaiting =
      !identityChanged && this.#refreshAuthWaiters.get(this.#refreshSeq) === this.#epoch;
    if (statusChanged) this.#changed();
    if (modelsCleared) this.#modelsChanged();
    if (!refreshWasWaiting) void this.refresh();

    this.#settleAuthWaiters(true);
  }

  #waitForCredentialUpdate(source: GatewayAuthNeededSource): Promise<boolean> {
    if (this.#state !== "connecting" && !(source === "inference" && this.#state === "connected")) {
      this.#state = "connecting";
      this.#reason = null;
      this.#changed();
    }
    const startVersion = this.#credentialVersion;
    return new Promise<boolean>((resolve) => {
      const waiter: AuthWaiter = {
        resolve: (updated: boolean) => {
          if (!this.#authWaiters.delete(waiter)) return;
          clearTimeout(waiter.timer);
          resolve(updated);
        },
        timer: setTimeout(() => {
          if (this.#credentialVersion === startVersion) {
            this.#authWaitTimedOutVersion = startVersion;
          }
          waiter.resolve(false);
        }, this.#authWaitTimeoutMs),
      };
      waiter.timer.unref?.();
      this.#authWaiters.add(waiter);
      this.#emitAuthNeeded({ reason: "unauthorized", source });
    });
  }

  #settleAuthWaiters(updated: boolean): void {
    for (const waiter of [...this.#authWaiters]) waiter.resolve(updated);
  }

  #scheduleRetry(): void {
    if (this.#closed || this.#credential === null || this.#retryTimer !== null) return;
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null;
      if (this.#closed || this.#credential === null) return;
      void this.refresh();
    }, this.#retryIntervalMs);
    this.#retryTimer.unref?.();
  }

  #cancelRetry(): void {
    if (this.#retryTimer === null) return;
    clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
  }

  #changed(): void {
    for (const listener of [...this.#listeners]) listener();
  }

  #modelsChanged(): void {
    for (const listener of [...this.#modelsListeners]) listener();
  }

  #emitAuthNeeded(event: GatewayAuthNeeded): void {
    for (const listener of [...this.#authNeededListeners]) listener(event);
  }
}
