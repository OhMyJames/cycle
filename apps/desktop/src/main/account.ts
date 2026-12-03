import * as O from "@cycle/oidc";
import type { AccountStatus } from "@cycle/ui/api";
import { authorizeInBrowser, type OpenBrowser } from "./connector-auth.ts";

export const [GRACE_MS, REFRESH_MARGIN_MS, STARTUP_CHECK_MS] = [30 * 86_400_000, 120_000, 5_000];
const [RETRY_MS, KEEP_ALIVE_MS] = [300_000, 86_400_000];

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
  client: O.OidcClient;
  store: AccountStore;
  open: OpenBrowser;
  fetch?: O.Fetch;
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
export type SignOutHook = (a: {
  sub: string;
  reason: "sign_out" | "account_switch";
  switched: boolean;
}) => Promise<void>;
export type SignInHook = () => void;

const kindOf = (e: unknown): string =>
  e instanceof Error ? e.name : typeof e === "string" ? "string" : "unknown";
const userOf = (s: SavedAccount) => ({ name: s.name, email: s.email });

export class IssuerMismatchError extends Error {
  override name = "IssuerMismatchError";
  constructor() {
    super("Target service issuer does not match the signed-in account issuer");
  }
}

export const normalizeIssuer = (issuer: string): string | undefined => {
  if (/[\s?#]/.test(issuer) || !URL.canParse(issuer)) return undefined;
  const p = new URL(issuer);
  if ((p.protocol !== "https:" && p.protocol !== "http:") || p.username || p.password)
    return undefined;
  return `${p.origin}${p.pathname.replace(/\/+$/, "")}`;
};

export class Account {
  readonly #d: AccountDeps;
  readonly #fetch: O.Fetch;
  readonly #now: () => number;
  #saved: SavedAccount | undefined;
  #tokens: O.Tokens | undefined;
  #endpoints: Promise<O.Endpoints> | undefined;
  #renewing: Promise<O.Tokens> | undefined;
  #signing: { controller: AbortController; done: Promise<AccountStatus> } | undefined;
  #epoch = 0;
  #starting = false;
  #timer: ReturnType<typeof setInterval> | undefined;
  readonly #hooks = new Set<SignOutHook>();
  readonly #signInHooks = new Set<SignInHook>();
  #status: AccountStatus = { state: "signed-out", open: false, signingIn: false };

  constructor(deps: AccountDeps) {
    this.#d = deps;
    this.#fetch = deps.fetch ?? fetch;
    this.#now = deps.now ?? Date.now;
  }

  status = () => this.#status;
  sub = () =>
    this.#status.open && this.#saved?.refreshToken !== undefined ? this.#saved.sub : undefined;
  client = () => this.#d.client;
  identity = () =>
    this.#saved?.refreshToken === undefined
      ? undefined
      : { sub: this.#saved.sub, email: this.#saved.email };
  renewNow = () => this.#renew();

  onSignOut(hook: SignOutHook): () => void {
    this.#hooks.add(hook);
    return () => this.#hooks.delete(hook);
  }
  onSignIn(hook: SignInHook): () => void {
    this.#signInHooks.add(hook);
    return () => this.#signInHooks.delete(hook);
  }

  async start(): Promise<AccountStatus> {
    let saved = await this.#d.store.load().catch((e) => {
      this.#log(`the saved login could not be read (${kindOf(e)})`);
      return undefined;
    });
    if (
      saved &&
      (saved.issuer !== this.#d.client.issuer || saved.clientId !== this.#d.client.clientId)
    )
      saved = undefined;
    this.#saved = saved;
    if (saved?.refreshToken === undefined) this.#gate(saved === undefined ? "new" : "signed_out");
    else if (this.#now() - saved.renewedAt > GRACE_MS) this.#gate("expired");
    else {
      this.#set({ state: "signed-in", open: true, signingIn: false, user: userOf(saved) });
      this.#starting = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const wait = new Promise<void>((r) => {
        timer = setTimeout(r, STARTUP_CHECK_MS);
      });
      await Promise.race([
        this.#renew().then(
          () => undefined,
          () => undefined,
        ),
        wait,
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
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    this.#signing?.controller.abort();
  }

  async tokenFor(expectedIssuer: string): Promise<string> {
    const [exp, act] = [normalizeIssuer(expectedIssuer), normalizeIssuer(this.#d.client.issuer)];
    if (!exp || !act || exp !== act) throw new IssuerMismatchError();
    if (this.#tokens && this.#tokens.expiresAt - this.#now() > REFRESH_MARGIN_MS)
      return this.#tokens.accessToken;
    return (await this.#renew()).accessToken;
  }

  signIn(): Promise<AccountStatus> {
    if (this.#signing) return this.#signing.done;
    const controller = new AbortController();
    const done = this.#signInOnce(controller.signal).finally(() => {
      this.#signing = undefined;
    });
    this.#signing = { controller, done };
    return done;
  }
  cancelSignIn = () => this.#signing?.controller.abort();

  async signOut(): Promise<void> {
    this.#signing?.controller.abort();
    this.#epoch++;
    const saved = this.#saved;
    if (!saved) return this.#gate("signed_out");
    await this.#runHooks(saved, "sign_out");
    await this.#forget(saved);
    this.#gate("signed_out");
    this.#track("signed_out", { revoked: await this.#revoke(saved.refreshToken) });
  }

  async #signInOnce(signal: AbortSignal): Promise<AccountStatus> {
    const { problem: _p, switched: _s, ...before } = this.#status;
    this.#set({ ...before, signingIn: true });
    const epoch = this.#epoch;
    try {
      const endpoints = await this.#discover();
      let attempt: O.Attempt | undefined;
      const outcome = await authorizeInBrowser({
        start: async (redirectUri) => {
          attempt = O.newAttempt(redirectUri);
          return {
            flowId: "sso",
            authorizationUrl: O.authorizeUrl(endpoints, this.#d.client, attempt),
          };
        },
        finish: async ({ code, state, error }) => {
          if (error !== undefined || !attempt) return undefined;
          if (!state || !O.sameSecret(state, attempt.state))
            throw new O.Refused("The sign-in came back for another request", "invalid_state");
          if (!code) throw new O.Refused("The sign-in came back without a code", "no_code");
          const tokens = await O.exchangeCode(
            this.#fetch,
            endpoints,
            this.#d.client,
            attempt,
            code,
            this.#now,
          );
          if (!tokens.idToken) throw new O.Refused("The sign-in gave no ID token", "no_id_token");
          if (!tokens.refreshToken)
            throw new O.Refused("The sign-in gave no refresh token", "no_refresh_token");
          const identity = O.identityOf(tokens.idToken, this.#d.client, {
            nonce: attempt.nonce,
            now: this.#now(),
          });
          return { tokens, identity };
        },
        open: this.#d.open,
        signal,
        ...(this.#d.signInTimeoutMs !== undefined ? { timeoutMs: this.#d.signInTimeoutMs } : {}),
      });
      if (outcome.kind !== "done" || !outcome.value) {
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
      const prev = this.#saved;
      const switched = prev !== undefined && prev.sub !== identity.sub;
      if (switched) await this.#runHooks(prev, "account_switch");
      if (prev?.refreshToken) void this.#revoke(prev.refreshToken);
      const saved: SavedAccount = {
        issuer: this.#d.client.issuer,
        clientId: this.#d.client.clientId,
        sub: identity.sub,
        name: identity.name,
        email: identity.email,
        renewedAt: this.#now(),
        refreshToken: tokens.refreshToken as string,
      };
      await this.#save(saved, "the login could not be kept");
      [this.#saved, this.#tokens] = [saved, tokens];
      this.#track("signed_in", { result: "ok" });
      if (prev) this.#track("account_switched", { switched });
      const done = this.#set({
        state: "signed-in",
        open: true,
        signingIn: false,
        user: userOf(saved),
        ...(switched ? { switched: true } : {}),
      });
      for (const h of [...this.#signInHooks]) {
        try {
          h();
        } catch (e) {
          this.#log(`a sign-in step failed (${kindOf(e)})`);
        }
      }
      return done;
    } catch (e) {
      this.#log(`sign-in failed (${kindOf(e)})`);
      this.#track("signed_in", { result: "failed" });
      return this.#set({
        ...this.#status,
        signingIn: false,
        problem: e instanceof O.Unreachable ? "unreachable" : "failed",
      });
    }
  }

  #renew(): Promise<O.Tokens> {
    this.#renewing ??= this.#renewOnce().finally(() => {
      this.#renewing = undefined;
    });
    return this.#renewing;
  }

  async #renewOnce(): Promise<O.Tokens> {
    const [saved, epoch] = [this.#saved, this.#epoch];
    if (!saved?.refreshToken) throw new O.SignInRequired("Not signed in");
    let tokens: O.Tokens;
    try {
      tokens = await O.refreshTokens(
        this.#fetch,
        await this.#discover(),
        this.#d.client,
        saved.refreshToken,
        this.#now,
      );
    } catch (e) {
      if (epoch === this.#epoch) {
        if (e instanceof O.SignInRequired) await this.#refused(saved, "revoked");
        else {
          this.#endpoints = undefined;
          if (this.#status.state === "signed-in") {
            this.#track("offline_grace", {});
            this.#set({ ...this.#status, state: "offline" });
          }
        }
      }
      throw e;
    }
    if (epoch !== this.#epoch) {
      if (tokens.refreshToken) void this.#revoke(tokens.refreshToken);
      throw new O.SignInRequired("The login changed during a renewal");
    }
    const sub = O.subjectOf(tokens);
    if (sub !== undefined && sub !== saved.sub) {
      if (tokens.refreshToken) void this.#revoke(tokens.refreshToken);
      await this.#refused(saved, "changed_account");
      throw new O.SignInRequired("The renewal was for someone else");
    }
    const next: SavedAccount = {
      ...saved,
      renewedAt: this.#now(),
      ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
    };
    await this.#save(next, "the renewed login could not be saved");
    [this.#saved, this.#tokens] = [next, tokens];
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

  async #forget(saved: SavedAccount): Promise<void> {
    const { refreshToken: _, ...kept } = saved;
    [this.#saved, this.#tokens] = [kept, undefined];
    await this.#save(kept, "the login could not be removed");
  }

  async #save(a: SavedAccount, msg: string) {
    try {
      await this.#d.store.save(a);
    } catch (e) {
      this.#log(`${msg} (${kindOf(e)})`);
    }
  }

  async #revoke(rt: string | undefined): Promise<boolean> {
    if (!rt) return false;
    try {
      await O.revokeToken(this.#fetch, await this.#discover(), this.#d.client, rt);
      return true;
    } catch (e) {
      this.#endpoints = undefined;
      this.#log(`the refresh token could not be revoked (${kindOf(e)})`);
      return false;
    }
  }

  async #runHooks(saved: SavedAccount, reason: "sign_out" | "account_switch"): Promise<void> {
    for (const h of [...this.#hooks]) {
      try {
        await h({ sub: saved.sub, reason, switched: reason === "account_switch" });
      } catch (e) {
        this.#log(`a sign-out step failed (${kindOf(e)})`);
      }
    }
  }

  #discover(): Promise<O.Endpoints> {
    if (!this.#endpoints) {
      const r = O.discover(this.#fetch, this.#d.client.issuer);
      r.catch(() => {
        if (this.#endpoints === r) this.#endpoints = undefined;
      });
      this.#endpoints = r;
    }
    return this.#endpoints;
  }

  #tick(): void {
    const saved = this.#saved;
    if (!saved?.refreshToken || !this.#status.open) return;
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
      Object.entries(status).filter(([, v]) => v !== undefined),
    ) as AccountStatus;
    this.#status = clean;
    this.#d.onChange?.(clean);
    return clean;
  }
  #track = (name: AccountEvent, props: Record<string, string | boolean>) =>
    this.#d.track?.(name, props);
  #log = (m: string) => this.#d.log?.(m);
}

export const ssoClientFor = (
  env: Record<string, string | undefined>,
): { client: O.OidcClient; test: boolean } => {
  const issuer = env.CYCLE_SSO_ISSUER;
  if (!issuer) return { client: O.CYCLE_GATEWAY_SSO, test: false };
  const p = URL.canParse(issuer) ? new URL(issuer) : undefined;
  if (p?.protocol !== "http:" || !O.allowedEndpoint(issuer))
    throw new Error("CYCLE_SSO_ISSUER must be an http address on this machine (a test's stand-in)");
  return { client: { issuer, clientId: O.CYCLE_GATEWAY_SSO.clientId }, test: true };
};
