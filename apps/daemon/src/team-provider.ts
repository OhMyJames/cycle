// The team models of this environment (docs/protocol.md §10): the personal Virtual Key the desktop minted for it, kept in
// `team-provider.json` (0600), and the catalog read with it. The key comes in once and never goes back out: no status,
// no log line and no error text holds it.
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
import {
  isTeamGatewayUrl,
  type TeamCredentials,
  TeamCredentialsSchema,
  type TeamReason,
  type TeamState,
  type TeamStatus,
} from "@cycle/protocol";
import { z } from "zod";
import { JsonFile, readJsonFile } from "./json-file.ts";
import { type Logger, silentLogger } from "./logger.ts";

const FileSchema = z.object({
  version: z.literal(1),
  sub: TeamCredentialsSchema.shape.sub,
  tokenId: TeamCredentialsSchema.shape.tokenId,
  token: TeamCredentialsSchema.shape.token,
  label: TeamCredentialsSchema.shape.label,
  gatewayUrl: TeamCredentialsSchema.shape.gatewayUrl,
});

type Fetch = Fetcher | undefined;
const portalAt = (url: string, fetch: Fetch): PortalClient =>
  new PortalClient(url, fetch === undefined ? {} : { fetch });

const reasonOf = (error: unknown): TeamReason => portalReasonOf(error);

export class TeamProvider {
  readonly #file: JsonFile<TeamCredentials | null>;
  readonly #log: Logger;
  readonly #fetch: Fetch;
  readonly #listeners = new Set<() => void>();
  #state: TeamState;
  #reason: TeamReason | null = null;
  #syncedAt: string | null = null;
  #models: CompanyModel[] = [];
  /** Bumped by every change of key, so a catalog read for a key that is gone is dropped. */
  #generation = 0;

  private constructor(path: string, creds: TeamCredentials | null, log: Logger, fetch: Fetch) {
    this.#file = new JsonFile(path, creds, (value) =>
      value === null ? { version: 1 } : { version: 1, ...value },
    );
    this.#log = log;
    this.#fetch = fetch;
    this.#state = creds === null ? "disconnected" : "connecting";
  }

  /** A file that cannot be read counts as none: the main process hands the key again at its next connection. */
  static async load(
    path: string,
    options: { log?: Logger; fetch?: Fetch } = {},
  ): Promise<TeamProvider> {
    const parsed = await readJsonFile(path, FileSchema);
    const creds =
      parsed === undefined || !isTeamGatewayUrl(parsed.gatewayUrl)
        ? null
        : {
            sub: parsed.sub,
            tokenId: parsed.tokenId,
            token: parsed.token,
            label: parsed.label,
            gatewayUrl: parsed.gatewayUrl,
          };
    const team = new TeamProvider(path, creds, options.log ?? silentLogger, options.fetch);
    // Not waited for: the daemon starts at once, and the state says "connecting" until the catalog is in.
    if (creds !== null) void team.refresh();
    return team;
  }

  /** Called when the state or the catalog changed. */
  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  status(): TeamStatus {
    const creds = this.#file.value;
    return {
      state: this.#state,
      sub: creds?.sub ?? null,
      tokenId: creds?.tokenId ?? null,
      label: creds?.label ?? null,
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

  /** The models a session can choose; none unless connected. */
  models(): ProviderModelInfo[] {
    return this.#models.map(teamModelInfo);
  }

  /** The model and the key to ask for it with, for the gateway. */
  resolve(modelId: string): { model: CompanyModel; apiKey: string } | null {
    const creds = this.#file.value;
    const model = this.#models.find((entry) => entry.id === modelId);
    return creds && model ? { model, apiKey: creds.token } : null;
  }

  /** Keeps the key (0600) and reads the catalog with it. */
  async set(input: TeamCredentials): Promise<TeamStatus> {
    const creds = TeamCredentialsSchema.parse(input);
    this.#generation++;
    await this.#file.change(() => ({ value: creds, answer: undefined }));
    this.#models = [];
    this.#reason = null;
    this.#syncedAt = null;
    this.#state = "connecting";
    this.#changed();
    await this.refresh();
    return this.status();
  }

  /** Reads the catalog again with the saved key. */
  async refresh(): Promise<TeamStatus> {
    const creds = this.#file.value;
    if (creds === null) return this.status();
    const generation = this.#generation;
    try {
      const portal = portalAt(creds.gatewayUrl, this.#fetch);
      const entries: GatewayModel[] = await portal.models(creds.token);
      if (generation !== this.#generation || this.#file.value === null) return this.status();
      const models = parsePortalModels(entries, creds.gatewayUrl);
      this.#models = models;
      this.#state = models.length === 0 ? "error" : "connected";
      this.#reason = models.length === 0 ? "empty_catalog" : null;
      this.#syncedAt = new Date().toISOString();
    } catch (error) {
      if (generation !== this.#generation) return this.status();
      this.#reason = reasonOf(error);
      // A catalog read that failed for the network or the gateway keeps the last good one: a running session still has its key.
      if (this.#reason === "unauthorized") this.#models = [];
      this.#state = "error";
      this.#log.warn("team_models_failed", { reason: this.#reason });
    }
    this.#changed();
    return this.status();
  }

  /** Forgets the key and the catalog. With `revoke`, the key is first revoked once at the gateway; a failure there does not keep it. */
  async clear(revoke = false): Promise<TeamStatus> {
    const creds = this.#file.value;
    this.#generation++;
    if (revoke && creds !== null) {
      try {
        await portalAt(creds.gatewayUrl, this.#fetch).revoke(creds.token, creds.tokenId);
      } catch (error) {
        this.#log.warn("team_revoke_failed", { reason: reasonOf(error) });
      }
    }
    await this.#file.change(() => ({ value: null, answer: undefined }));
    // A refresh that began during the revoke or the write must not land after this.
    this.#generation++;
    this.#models = [];
    this.#reason = null;
    this.#syncedAt = null;
    this.#state = "disconnected";
    this.#changed();
    return this.status();
  }

  async close(): Promise<void> {
    this.#generation++;
    await this.#file.flush();
  }

  #changed(): void {
    for (const listener of this.#listeners) listener();
  }
}
