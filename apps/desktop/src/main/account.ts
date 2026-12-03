import {
  type Attempt,
  allowedEndpoint,
  authorizeUrl,
  CYCLE_GATEWAY_SSO,
  discover,
  type Endpoints,
  exchangeCode,
  type Fetch,
  identityOf,
  newAttempt,
  type OidcClient,
  Refused,
  refreshTokens,
  revokeToken,
  SignInRequired,
  sameSecret,
  subjectOf,
  type Tokens,
  Unreachable,
} from "@cycle/oidc";
import type { AccountStatus } from "@cycle/ui/api";
import { authorizeInBrowser, type OpenBrowser } from "./connector-auth.ts";

export const GRACE_MS = 30 * 24 * 60 * 60_000;
export const REFRESH_MARGIN_MS = 2 * 60_000;
export const STARTUP_CHECK_MS = 5_000;
const RETRY_MS = 5 * 60_000;
const KEEP_ALIVE_MS = 24 * 60 * 60_000;

export type SavedAccount = {
  issuer: string;
  clientId: string;
  sub: string;
  name: string;
  email: string;
  renewedAt: number;
  refreshToken?: string;
};

export type AccountStore = {
  load(): Promise<SavedAccount | undefined>;
  save(account: SavedAccount): Promise<void>;
  clear(): Promise<void>;
};

export type AccountDeps = {
  client: OidcClient;
  store: AccountStore;
  open: OpenBrowser;
  fetch?: Fetch;
  now?: () => number;
  onChange?: (status: AccountStatus) => void;
  track?: (name: AccountEvent, props: Record<string, string | boolean>) => void;
  log?: (message: string) => void;
  signInTimeoutMs?: number;
};

export type AccountEvent =
  | "sign_in_shown"
  | "signed_in"
  | "sign_in_required"
  | "offline_grace"
  | "signed_out"
  | "account_switched";

export type SignOutHook = (account: {
  sub: string;
  reason: "sign_out" | "account_switch";
  switched: boolean;
}) => Promise<void>;

export type SignInHook = () => void;

const kindOf = (error: unknown): string =>
  error instanceof Error ? error.name : typeof error === "string" ? "string" : "unknown";

export class IssuerMismatchError extends Error {
  override name = "IssuerMismatchError";
  constructor() {
    super("Target service issuer does not match the signed-in account issuer");
  }
}

export const normalizeIssuer = (issuer: string): string | undefined => {
  if (/[\s?#]/.test(issuer) || !URL.canParse(issuer)) return undefined;
  const parsed = new URL(issuer);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
  if (parsed.username !== "" || parsed.password !== "") return undefined;
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
};

export class Account {
  readonly #deps: AccountDeps;
  readonly #fetch: Fetch;
  readonly #now: () => number;
  #saved: SavedAccount | undefined;
  #tokens: Tokens | undefined;
  #endpoints: Promise<Endpoints> | undefined;
  #renewing: Promise<Tokens> | undefined;
  #signing: { controller: AbortController; done: Promise<AccountStatus> } | undefined;
  #epoch = 0;
  #starting = false;
  #timer: ReturnType<typeof setInterval> | undefined;
  readonly #hooks = new Set<SignOutHook>();
  readonly #signInHooks = new Set<SignInHook>();
  #status: AccountStatus = { state: "signed-out", open: false, signingIn: false };

  constructor(deps: AccountDeps) {
    this.#deps = deps;
    this.#fetch = deps.fetch ?? fetch;
    this.#now = deps.now ?? Date.now;
  }

  status(): AccountStatus {
    return this.#status;
  }

  sub(): string | undefined {
    return this.#status.open && this.#saved?.refreshToken !== undefined
      ? this.#saved.sub
      : undefined;
  }

  onSignOut(hook: SignOutHook): () => void {
    this.#hooks.add(hook);
    return () => this.#hooks.delete(hook);
  }

  onSignIn(hook: SignInHook): () => void {
    this.#signInHooks.add(hook);
    return () => this.#signInHooks.delete(hook);
  }

  client(): OidcClient {
    return this.#deps.client;
  }

  identity(): { sub: string; email: string } | undefined {
    const saved = this.#saved;
    return saved?.refreshToken === undefined ? undefined : { sub: saved.sub, email: saved.email };
  }

  async start(): Promise<AccountStatus> {
    let saved: SavedAccount | undefined;
    try {
      saved = await this.#deps.store.load();
    } catch (error) {
      this.#log(`the saved login could not be read (${kindOf(error)})`);
    }
    if (
      saved !== undefined &&
      (saved.issuer !== this.#deps.client.issuer || saved.clientId !== this.#deps.client.clientId)
    )
      saved = undefined;
    this.#saved = saved;
    if (saved?.refreshToken === undefined) {
      this.#gate(saved === undefined ? "new" : "signed_out");
    } else if (this.#now() - saved.renewedAt > GRACE_MS) {
      this.#gate("expired");
    } else {
      this.#set({ state: "signed-in", open: true, signingIn: false, user: userOf(saved) });
      this.#starting = true;
      const check = this.#renew().then(
        () => undefined,
        () => undefined,
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        check,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, STARTUP_CHECK_MS);
        }),
      ]);
      clearTimeout(timer);
      this.#starting = false;
      if (this.#status.state === "reauth") this.#gate("revoked");
    }
    this.#timer = setInterval(() => this.#tick(), RETRY_MS);
    this.#timer.unref?.();
    return this.#status;
  }

  close(): void {
    if (this.#timer !== undefined) clearInterval(this.#timer);
    this.#timer = undefined;
    this.#signing?.controller.abort();
  }

  async tokenFor(expectedIssuer: string): Promise<string> {
    const expected = normalizeIssuer(expectedIssuer);
    const actual = normalizeIssuer(this.#deps.client.issuer);
    if (expected === undefined || actual === undefined || expected !== actual)
      throw new IssuerMismatchError();
    const tokens = this.#tokens;
    if (tokens !== undefined && tokens.expiresAt - this.#now() > REFRESH_MARGIN_MS)
      return tokens.accessToken;
    return (await this.#renew()).accessToken;
  }

  signIn(): Promise<AccountStatus> {
    if (this.#signing !== undefined) return this.#signing.done;
    const controller = new AbortController();
    const done = this.#signInOnce(controller.signal).finally(() => {
      this.#signing = undefined;
    });
    this.#signing = { controller, done };
    return done;
  }

  cancelSignIn(): void {
    this.#signing?.controller.abort();
  }

  async signOut(): Promise<void> {
    this.#signing?.controller.abort();
    this.#epoch++;
    const saved = this.#saved;
    if (saved === undefined) return this.#gate("signed_out");
    await this.#runHooks(saved, "sign_out");
    await this.#forget(saved);
    this.#gate("signed_out");
    const revoked = await this.#revoke(saved.refreshToken);
    this.#track("signed_out", { revoked });
  }

  async #signInOnce(signal: AbortSignal): Promise<AccountStatus> {
    const { problem: _problem, switched: _switched, ...before } = this.#status;
    this.#set({ ...before, signingIn: true });
    const epoch = this.#epoch;
    try {
      const endpoints = await this.#discover();
      let attempt: Attempt | undefined;
      const outcome = await authorizeInBrowser({
        start: async (redirectUri) => {
          attempt = newAttempt(redirectUri);
          return {
            flowId: "sso",
            authorizationUrl: authorizeUrl(endpoints, this.#deps.client, attempt),
          };
        },
        finish: async ({ code, state, error }) => {
          if (error !== undefined || attempt === undefined) return undefined;
          if (state === undefined || !sameSecret(state, attempt.state))
            throw new Refused("The sign-in came back for another request", "invalid_state");
          if (code === undefined)
            throw new Refused("The sign-in came back without a code", "no_code");
          const tokens = await exchangeCode(
            this.#fetch,
            endpoints,
            this.#deps.client,
            attempt,
            code,
            this.#now,
          );
          if (tokens.idToken === undefined)
            throw new Refused("The sign-in gave no ID token", "no_id_token");
          if (tokens.refreshToken === undefined)
            throw new Refused("The sign-in gave no refresh token", "no_refresh_token");
          const identity = identityOf(tokens.idToken, this.#deps.client, {
            nonce: attempt.nonce,
            now: this.#now(),
          });
          return { tokens, identity };
        },
        open: this.#deps.open,
        signal,
        ...(this.#deps.signInTimeoutMs !== undefined
          ? { timeoutMs: this.#deps.signInTimeoutMs }
          : {}),
      });
      if (outcome.kind !== "done" || outcome.value === undefined) {
        const result = outcome.kind === "refused" ? "failed" : "cancelled";
        this.#track("signed_in", { result });
        return this.#set({
          ...this.#status,
          signingIn: false,
          ...(result === "failed" ? { problem: "failed" as const } : {}),
        });
      }
      if (epoch !== this.#epoch) {
        void this.#revoke(outcome.value.tokens.refreshToken);
        return this.#set({ ...this.#status, signingIn: false });
      }
      this.#epoch++;
      const { tokens, identity } = outcome.value;
      const previous = this.#saved;
      const switched = previous !== undefined && previous.sub !== identity.sub;
      if (switched) await this.#runHooks(previous, "account_switch");
      if (previous?.refreshToken !== undefined) void this.#revoke(previous.refreshToken);
      const saved: SavedAccount = {
        issuer: this.#deps.client.issuer,
        clientId: this.#deps.client.clientId,
        sub: identity.sub,
        name: identity.name,
        email: identity.email,
        renewedAt: this.#now(),
        refreshToken: tokens.refreshToken as string,
      };
      try {
        await this.#deps.store.save(saved);
      } catch (error) {
        this.#log(`the login could not be kept (${kindOf(error)})`);
      }
      this.#saved = saved;
      this.#tokens = tokens;
      this.#track("signed_in", { result: "ok" });
      if (previous !== undefined) this.#track("account_switched", { switched });
      const done = this.#set({
        state: "signed-in",
        open: true,
        signingIn: false,
        user: userOf(saved),
        ...(switched ? { switched: true } : {}),
      });
      for (const hook of [...this.#signInHooks]) {
        try {
          hook();
        } catch (error) {
          this.#log(`a sign-in step failed (${kindOf(error)})`);
        }
      }
      return done;
    } catch (error) {
      this.#log(`sign-in failed (${kindOf(error)})`);
      this.#track("signed_in", { result: "failed" });
      return this.#set({
        ...this.#status,
        signingIn: false,
        problem: error instanceof Unreachable ? "unreachable" : "failed",
      });
    }
  }

  #renew(): Promise<Tokens> {
    if (this.#renewing !== undefined) return this.#renewing;
    const run = this.#renewOnce().finally(() => {
      this.#renewing = undefined;
    });
    this.#renewing = run;
    return run;
  }

  async #renewOnce(): Promise<Tokens> {
    const saved = this.#saved;
    const epoch = this.#epoch;
    if (saved?.refreshToken === undefined) throw new SignInRequired("Not signed in");
    let tokens: Tokens;
    try {
      tokens = await refreshTokens(
        this.#fetch,
        await this.#discover(),
        this.#deps.client,
        saved.refreshToken,
        this.#now,
      );
    } catch (error) {
      if (epoch !== this.#epoch) throw error;
      if (error instanceof SignInRequired) {
        await this.#refused(saved, "revoked");
      } else {
        this.#endpoints = undefined;
        this.#offline();
      }
      throw error;
    }
    if (epoch !== this.#epoch) {
      if (tokens.refreshToken !== undefined) void this.#revoke(tokens.refreshToken);
      throw new SignInRequired("The login changed during a renewal");
    }
    const sub = subjectOf(tokens);
    if (sub !== undefined && sub !== saved.sub) {
      if (tokens.refreshToken !== undefined) void this.#revoke(tokens.refreshToken);
      await this.#refused(saved, "changed_account");
      throw new SignInRequired("The renewal was for someone else");
    }
    const next: SavedAccount = {
      ...saved,
      renewedAt: this.#now(),
      ...(tokens.refreshToken !== undefined ? { refreshToken: tokens.refreshToken } : {}),
    };
    try {
      await this.#deps.store.save(next);
    } catch (error) {
      this.#log(`the renewed login could not be saved (${kindOf(error)})`);
    }
    this.#saved = next;
    this.#tokens = tokens;
    this.#set({
      ...this.#status,
      state: this.#status.open ? "signed-in" : this.#status.state,
      user: userOf(next),
    });
    return tokens;
  }

  async #refused(saved: SavedAccount, reason: "revoked" | "changed_account"): Promise<void> {
    this.#log(`the login was refused (${reason})`);
    this.#tokens = undefined;
    await this.#forget(saved);
    if (!this.#starting) this.#track("sign_in_required", { reason });
    this.#set({ ...this.#status, state: "reauth" });
  }

  #offline(): void {
    if (this.#status.state !== "signed-in") return;
    this.#track("offline_grace", {});
    this.#set({ ...this.#status, state: "offline" });
  }

  async #forget(saved: SavedAccount): Promise<void> {
    const { refreshToken: _, ...kept } = saved;
    this.#saved = kept;
    this.#tokens = undefined;
    try {
      await this.#deps.store.save(kept);
    } catch (error) {
      this.#log(`the login could not be removed (${kindOf(error)})`);
    }
  }

  async #revoke(refreshToken: string | undefined): Promise<boolean> {
    if (refreshToken === undefined) return false;
    try {
      await revokeToken(this.#fetch, await this.#discover(), this.#deps.client, refreshToken);
      return true;
    } catch (error) {
      this.#endpoints = undefined;
      this.#log(`the refresh token could not be revoked (${kindOf(error)})`);
      return false;
    }
  }

  async #runHooks(saved: SavedAccount, reason: "sign_out" | "account_switch"): Promise<void> {
    for (const hook of [...this.#hooks]) {
      try {
        await hook({ sub: saved.sub, reason, switched: reason === "account_switch" });
      } catch (error) {
        this.#log(`a sign-out step failed (${kindOf(error)})`);
      }
    }
  }

  #discover(): Promise<Endpoints> {
    if (this.#endpoints === undefined) {
      const reading = discover(this.#fetch, this.#deps.client.issuer);
      reading.catch(() => {
        if (this.#endpoints === reading) this.#endpoints = undefined;
      });
      this.#endpoints = reading;
    }
    return this.#endpoints;
  }

  #tick(): void {
    const saved = this.#saved;
    if (saved?.refreshToken === undefined || !this.#status.open) return;
    if (this.#status.state === "offline" || this.#now() - saved.renewedAt > KEEP_ALIVE_MS)
      void this.#renew().catch(() => undefined);
  }

  #gate(reason: "new" | "signed_out" | "expired" | "revoked"): void {
    this.#tokens = undefined;
    this.#track("sign_in_shown", { reason });
    this.#set({
      state: "signed-out",
      open: false,
      signingIn: false,
      ...(reason === "expired" || reason === "revoked" ? { reason } : {}),
    });
  }

  #set(status: AccountStatus): AccountStatus {
    const clean = Object.fromEntries(
      Object.entries(status).filter(([, value]) => value !== undefined),
    ) as AccountStatus;
    this.#status = clean;
    this.#deps.onChange?.(clean);
    return clean;
  }

  #track(name: AccountEvent, props: Record<string, string | boolean>): void {
    this.#deps.track?.(name, props);
  }

  #log(message: string): void {
    this.#deps.log?.(message);
  }

  renewNow(): Promise<Tokens> {
    return this.#renew();
  }
}

export const ssoClientFor = (
  env: Record<string, string | undefined>,
): { client: OidcClient; test: boolean } => {
  const issuer = env.CYCLE_SSO_ISSUER;
  if (issuer === undefined || issuer === "") return { client: CYCLE_GATEWAY_SSO, test: false };
  const parsed = URL.canParse(issuer) ? new URL(issuer) : undefined;
  if (parsed === undefined || parsed.protocol !== "http:" || !allowedEndpoint(issuer))
    throw new Error("CYCLE_SSO_ISSUER must be an http address on this machine (a test's stand-in)");
  return { client: { issuer, clientId: CYCLE_GATEWAY_SSO.clientId }, test: true };
};

const userOf = (saved: SavedAccount) => ({ name: saved.name, email: saved.email });
