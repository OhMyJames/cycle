import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type MockIdp, startMockIdp } from "@cycle/oidc/mock-idp";
import { loadConfig } from "../src/config.ts";
import { sha256Hex } from "../src/http.ts";
import { generateSigningKey } from "../src/keys.ts";
import { createGatewayHandler } from "../src/server.ts";
import { SqliteGatewayStore } from "../src/store/sqlite.ts";
import { WEB_CSRF_HEADER, WEB_SESSION_COOKIE } from "../src/web-session.ts";

const PREFIX = "/gateway";
const SECRET = "upstream-secret-value";

let idp: MockIdp;
let store: SqliteGatewayStore;
let gateway: ReturnType<typeof Bun.serve>;
let base: string;
let origin: string;
let clock: number;
const tempDirs: string[] = [];

const makeDataDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "gw-web-session-"));
  tempDirs.push(dir);
  return dir;
};

function getSetCookies(res: Response): string[] {
  return res.headers.getSetCookie();
}

function findCookieHeader(res: Response, name: string): string | undefined {
  return getSetCookies(res).find((c) => c.startsWith(`${name}=`));
}

function cookieValue(setCookie: string | undefined): string {
  if (!setCookie) return "";
  const first = setCookie.split(";")[0] ?? "";
  const idx = first.indexOf("=");
  return idx >= 0 ? first.slice(idx + 1) : "";
}

async function runBrowserLogin(
  opts: {
    next?: string;
    existingSessionCookie?: string;
    tamperCallback?: (cbUrl: URL) => void;
    dropLoginCookie?: boolean;
    overrideLoginCookie?: string;
  } = {},
) {
  const loginUrl = opts.next
    ? `${base}/web/login?next=${encodeURIComponent(opts.next)}`
    : `${base}/web/login`;
  const loginRes = await fetch(loginUrl, { redirect: "manual" });
  expect(loginRes.status).toBe(302);
  const idpAuthUrl = loginRes.headers.get("location") ?? "";
  expect(idpAuthUrl).toContain(idp.issuer);

  const loginCookieHdr = findCookieHeader(loginRes, "cycle_web_login");
  expect(loginCookieHdr).toBeDefined();
  const loginCookieVal = cookieValue(loginCookieHdr);

  const idpRes = await fetch(idpAuthUrl, { redirect: "manual" });
  expect(idpRes.status).toBe(302);
  const cbUrl = new URL(idpRes.headers.get("location") ?? "");
  opts.tamperCallback?.(cbUrl);

  const cookies: string[] = [];
  if (!opts.dropLoginCookie) {
    cookies.push(`cycle_web_login=${opts.overrideLoginCookie ?? loginCookieVal}`);
  }
  if (opts.existingSessionCookie) {
    cookies.push(`${WEB_SESSION_COOKIE}=${opts.existingSessionCookie}`);
  }
  const cbRes = await fetch(cbUrl.href, {
    redirect: "manual",
    headers: cookies.length ? { cookie: cookies.join("; ") } : {},
  });
  return { loginRes, idpAuthUrl, cbUrl, cbRes, loginCookieVal };
}

beforeEach(async () => {
  clock = Date.now();
  idp = await startMockIdp({
    user: { sub: "authentik-web-1", name: "Ada", email: "Ada@Example.com" },
    redirectPaths: [`${PREFIX}/web/callback`],
    requireOfflineAccess: false,
  });
  store = new SqliteGatewayStore(":memory:", { now: () => new Date(clock) });
  let handler: (r: Request) => Promise<Response> = async () =>
    new Response("starting", { status: 503 });
  gateway = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) => handler(r) });
  origin = `http://127.0.0.1:${gateway.port}`;
  base = `${origin}${PREFIX}`;
  const config = loadConfig({
    CYCLE_GATEWAY_BASE_URL: base,
    CYCLE_GATEWAY_DATA_DIR: makeDataDir(),
    CYCLE_GATEWAY_UPSTREAM_ISSUER: idp.issuer,
    CYCLE_GATEWAY_UPSTREAM_CLIENT_ID: idp.clientId,
    CYCLE_GATEWAY_UPSTREAM_CLIENT_SECRET: SECRET,
    CYCLE_GATEWAY_ADMIN_EMAILS: "ada@example.com",
  });
  const key = generateSigningKey();
  handler = createGatewayHandler({ config, store, key, now: () => clock });
});

afterEach(async () => {
  gateway.stop(true);
  store.close();
  await idp.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("criterion 1: unauthenticated access & callback state/replay validation", () => {
  test("unauthenticated request to /web/session and /web/logout returns 401", async () => {
    const sRes = await fetch(`${base}/web/session`);
    expect(sRes.status).toBe(401);
    expect(await sRes.json()).toEqual({ error: "unauthorized" });

    const lRes = await fetch(`${base}/web/logout`, {
      method: "POST",
      headers: { origin },
    });
    expect(lRes.status).toBe(401);
  });

  test("login redirects to upstream with PKCE S256, state, nonce, and configured callback", async () => {
    const res = await fetch(`${base}/web/login`, { redirect: "manual" });
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("location") ?? "");
    expect(loc.searchParams.get("response_type")).toBe("code");
    expect(loc.searchParams.get("client_id")).toBe(idp.clientId);
    expect(loc.searchParams.get("redirect_uri")).toBe(`${base}/web/callback`);
    expect(loc.searchParams.get("code_challenge_method")).toBe("S256");
    expect(loc.searchParams.get("code_challenge")?.length).toBeGreaterThan(20);
    expect(loc.searchParams.get("state")?.length).toBeGreaterThan(20);
    expect(loc.searchParams.get("nonce")?.length).toBeGreaterThan(20);
  });

  test("rejects forged callback with unknown state or missing/mismatched login cookie", async () => {
    const forged = await fetch(`${base}/web/callback?code=fake&state=unknown-state`, {
      redirect: "manual",
    });
    expect(forged.status).toBe(400);
    expect(findCookieHeader(forged, WEB_SESSION_COOKIE)).toBeUndefined();

    const tamperedState = await runBrowserLogin({
      tamperCallback: (u) => u.searchParams.set("state", "tampered-state"),
    });
    expect(tamperedState.cbRes.status).toBe(400);
    expect(findCookieHeader(tamperedState.cbRes, WEB_SESSION_COOKIE)).toBeUndefined();

    const missingCookie = await runBrowserLogin({ dropLoginCookie: true });
    expect(missingCookie.cbRes.status).toBe(400);
    expect(findCookieHeader(missingCookie.cbRes, WEB_SESSION_COOKIE)).toBeUndefined();

    const wrongCookie = await runBrowserLogin({ overrideLoginCookie: "wrong-binding-cookie" });
    expect(wrongCookie.cbRes.status).toBe(400);
    expect(findCookieHeader(wrongCookie.cbRes, WEB_SESSION_COOKIE)).toBeUndefined();
  });

  test("rejects replayed callback URL", async () => {
    const { cbUrl, cbRes, loginCookieVal } = await runBrowserLogin();
    expect(cbRes.status).toBe(302);
    expect(findCookieHeader(cbRes, WEB_SESSION_COOKIE)).toBeDefined();

    const replay = await fetch(cbUrl.href, {
      redirect: "manual",
      headers: { cookie: `cycle_web_login=${loginCookieVal}` },
    });
    expect(replay.status).toBe(400);
    expect(findCookieHeader(replay, WEB_SESSION_COOKIE)).toBeUndefined();
  });

  test("rejects open redirect in next parameter", async () => {
    const { cbRes } = await runBrowserLogin({ next: "https://evil.example/phish" });
    expect(cbRes.status).toBe(302);
    expect(cbRes.headers.get("location")).toBe(`${PREFIX}/app`);

    const protoRel = await runBrowserLogin({ next: "//evil.example/phish" });
    expect(protoRel.cbRes.status).toBe(302);
    expect(protoRel.cbRes.headers.get("location")).toBe(`${PREFIX}/app`);

    const safeRel = await runBrowserLogin({ next: `${PREFIX}/app/projects/cyc` });
    expect(safeRel.cbRes.status).toBe(302);
    expect(safeRel.cbRes.headers.get("location")).toBe(`${PREFIX}/app/projects/cyc`);
  });
});

describe("criterion 2: cookie security attributes, opaque hashed id, rotation & logout", () => {
  test("sets HttpOnly, Secure, SameSite=Lax, path-scoped opaque cookie with hashed DB storage", async () => {
    const { cbRes } = await runBrowserLogin();
    expect(cbRes.status).toBe(302);

    const setCookie = findCookieHeader(cbRes, WEB_SESSION_COOKIE);
    expect(setCookie).toBeDefined();
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain(`Path=${PREFIX}`);

    const rawId = cookieValue(setCookie);
    expect(rawId).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    expect(rawId).not.toContain(".");
    const decoded = Buffer.from(rawId, "base64url").toString("utf8").toLowerCase();
    expect(rawId.toLowerCase()).not.toContain("ada@example.com");
    expect(rawId.toLowerCase()).not.toContain("authentik");
    expect(decoded).not.toContain("ada@example.com");
    expect(decoded).not.toContain("authentik");

    const stored = store.getWebSessionAuthByHash(sha256Hex(rawId));
    expect(stored).not.toBeNull();
    expect(stored?.session.sessionHash).toBe(sha256Hex(rawId));
    expect(stored?.session.sessionHash).not.toBe(rawId);
    expect(stored?.user.email).toBe("Ada@Example.com");
    expect(stored?.user.role).toBe("admin");

    const sRes = await fetch(`${base}/web/session`, {
      headers: { cookie: `${WEB_SESSION_COOKIE}=${rawId}` },
    });
    expect(sRes.status).toBe(200);
    const body = (await sRes.json()) as {
      user: { id: string; email: string; name: string; role: string };
      csrfToken: string;
      expiresAt: string;
    };
    expect(body.user.email).toBe("Ada@Example.com");
    expect(body.user.role).toBe("admin");
    expect(body.csrfToken.length).toBeGreaterThanOrEqual(32);
    expect(JSON.stringify(body)).not.toContain(rawId);
  });

  test("rotates session id on re-login and invalidates previous session", async () => {
    const first = await runBrowserLogin();
    const firstId = cookieValue(findCookieHeader(first.cbRes, WEB_SESSION_COOKIE));
    expect(firstId).not.toBe("");

    const second = await runBrowserLogin({ existingSessionCookie: firstId });
    expect(second.cbRes.status).toBe(302);
    const secondId = cookieValue(findCookieHeader(second.cbRes, WEB_SESSION_COOKIE));
    expect(secondId).not.toBe("");
    expect(secondId).not.toBe(firstId);

    const oldCheck = await fetch(`${base}/web/session`, {
      headers: { cookie: `${WEB_SESSION_COOKIE}=${firstId}` },
    });
    expect(oldCheck.status).toBe(401);

    const newCheck = await fetch(`${base}/web/session`, {
      headers: { cookie: `${WEB_SESSION_COOKIE}=${secondId}` },
    });
    expect(newCheck.status).toBe(200);
  });

  test("logout deletes server session, clears cookie, and invalidates subsequent requests", async () => {
    const { cbRes } = await runBrowserLogin();
    const rawId = cookieValue(findCookieHeader(cbRes, WEB_SESSION_COOKIE));

    const sRes = await fetch(`${base}/web/session`, {
      headers: { cookie: `${WEB_SESSION_COOKIE}=${rawId}` },
    });
    const { csrfToken } = (await sRes.json()) as { csrfToken: string };

    const outRes = await fetch(`${base}/web/logout`, {
      method: "POST",
      headers: {
        origin,
        cookie: `${WEB_SESSION_COOKIE}=${rawId}`,
        [WEB_CSRF_HEADER]: csrfToken,
      },
    });
    expect(outRes.status).toBe(200);
    const cleared = findCookieHeader(outRes, WEB_SESSION_COOKIE);
    expect(cleared).toContain("Max-Age=0");
    expect(cleared).toContain("HttpOnly");
    expect(cleared).toContain("Secure");

    expect(store.getWebSessionAuthByHash(sha256Hex(rawId))).toBeNull();

    const after = await fetch(`${base}/web/session`, {
      headers: { cookie: `${WEB_SESSION_COOKIE}=${rawId}` },
    });
    expect(after.status).toBe(401);
  });

  test("session expires after sliding TTL and respects 7-day absolute cap", async () => {
    const { cbRes } = await runBrowserLogin();
    const rawId = cookieValue(findCookieHeader(cbRes, WEB_SESSION_COOKIE));

    clock += 11 * 3_600_000;
    const stillValid = await fetch(`${base}/web/session`, {
      headers: { cookie: `${WEB_SESSION_COOKIE}=${rawId}` },
    });
    expect(stillValid.status).toBe(200);

    clock += 11 * 3_600_000;
    const slidValid = await fetch(`${base}/web/session`, {
      headers: { cookie: `${WEB_SESSION_COOKIE}=${rawId}` },
    });
    expect(slidValid.status).toBe(200);

    clock += 13 * 3_600_000;
    const expired = await fetch(`${base}/web/session`, {
      headers: { cookie: `${WEB_SESSION_COOKIE}=${rawId}` },
    });
    expect(expired.status).toBe(401);
  });

  test("session respects 7-day absolute cap despite continuous sliding activity", async () => {
    const capped = await runBrowserLogin();
    expect(capped.cbRes.status).toBe(302);
    const cappedId = cookieValue(findCookieHeader(capped.cbRes, WEB_SESSION_COOKIE));
    for (let i = 0; i < 16; i++) {
      clock += 10 * 3_600_000;
      const res = await fetch(`${base}/web/session`, {
        headers: { cookie: `${WEB_SESSION_COOKIE}=${cappedId}` },
      });
      expect(res.status).toBe(200);
    }
    clock += 9 * 3_600_000;
    const pastCap = await fetch(`${base}/web/session`, {
      headers: { cookie: `${WEB_SESSION_COOKIE}=${cappedId}` },
    });
    expect(pastCap.status).toBe(401);
  });

  test("rejects expired login state and upstream denial or outage", async () => {
    const loginRes = await fetch(`${base}/web/login`, { redirect: "manual" });
    const loginCookieVal = cookieValue(findCookieHeader(loginRes, "cycle_web_login"));
    const idpRes = await fetch(loginRes.headers.get("location") ?? "", { redirect: "manual" });
    const cbUrl = new URL(idpRes.headers.get("location") ?? "");
    clock += 601_000;
    const expiredCb = await fetch(cbUrl.href, {
      redirect: "manual",
      headers: { cookie: `cycle_web_login=${loginCookieVal}` },
    });
    expect(expiredCb.status).toBe(400);
    expect(findCookieHeader(expiredCb, WEB_SESSION_COOKIE)).toBeUndefined();

    idp.controls.deny = true;
    const denied = await runBrowserLogin();
    expect(denied.cbRes.status).toBe(403);
    expect(findCookieHeader(denied.cbRes, WEB_SESSION_COOKIE)).toBeUndefined();
    idp.controls.deny = false;
  });

  test("config validates same-origin CYCLE_GATEWAY_WEB_CALLBACK_URL", () => {
    const ok = loadConfig(
      {
        CYCLE_GATEWAY_BASE_URL: "https://cycle.example/gateway",
        CYCLE_GATEWAY_UPSTREAM_ISSUER: "https://idp.example/",
        CYCLE_GATEWAY_UPSTREAM_CLIENT_ID: "cid",
        CYCLE_GATEWAY_UPSTREAM_CLIENT_SECRET: "sec",
        CYCLE_GATEWAY_WEB_CALLBACK_URL: "https://cycle.example/custom/callback",
      },
      { mkdir: false },
    );
    expect(ok.web.callbackUrl).toBe("https://cycle.example/custom/callback");

    expect(() =>
      loadConfig(
        {
          CYCLE_GATEWAY_BASE_URL: "https://cycle.example/gateway",
          CYCLE_GATEWAY_UPSTREAM_ISSUER: "https://idp.example/",
          CYCLE_GATEWAY_UPSTREAM_CLIENT_ID: "cid",
          CYCLE_GATEWAY_UPSTREAM_CLIENT_SECRET: "sec",
          CYCLE_GATEWAY_WEB_CALLBACK_URL: "https://evil.example/gateway/web/callback",
        },
        { mkdir: false },
      ),
    ).toThrow(/CYCLE_GATEWAY_WEB_CALLBACK_URL/);
  });

  test("disabled user cannot log in and existing web session is invalidated", async () => {
    const { cbRes } = await runBrowserLogin();
    const rawId = cookieValue(findCookieHeader(cbRes, WEB_SESSION_COOKIE));
    const user = store.getWebSessionAuthByHash(sha256Hex(rawId))?.user;
    if (!user) throw new Error("expected user");
    store.upsertIdentityUser({
      provider: "authentik",
      subject: "other-admin",
      email: "boss@example.com",
      name: "Boss",
      adminEmails: ["boss@example.com"],
    });
    store.setUserStatus(user.id, "disabled");

    const afterDisable = await fetch(`${base}/web/session`, {
      headers: { cookie: `${WEB_SESSION_COOKIE}=${rawId}` },
    });
    expect(afterDisable.status).toBe(401);

    const retryLogin = await runBrowserLogin();
    expect(retryLogin.cbRes.status).toBe(403);
    expect(findCookieHeader(retryLogin.cbRes, WEB_SESSION_COOKIE)).toBeUndefined();
  });
});

describe("criterion 3: CSRF protection on writes & GET requests do not mutate state", () => {
  test("POST /web/logout rejects missing or mismatched Origin and CSRF header without revoking session", async () => {
    const { cbRes } = await runBrowserLogin();
    const rawId = cookieValue(findCookieHeader(cbRes, WEB_SESSION_COOKIE));

    const sRes = await fetch(`${base}/web/session`, {
      headers: { cookie: `${WEB_SESSION_COOKIE}=${rawId}` },
    });
    const { csrfToken } = (await sRes.json()) as { csrfToken: string };

    const noOrigin = await fetch(`${base}/web/logout`, {
      method: "POST",
      headers: {
        cookie: `${WEB_SESSION_COOKIE}=${rawId}`,
        [WEB_CSRF_HEADER]: csrfToken,
      },
    });
    expect(noOrigin.status).toBe(403);

    const evilOrigin = await fetch(`${base}/web/logout`, {
      method: "POST",
      headers: {
        origin: "https://evil.example",
        cookie: `${WEB_SESSION_COOKIE}=${rawId}`,
        [WEB_CSRF_HEADER]: csrfToken,
      },
    });
    expect(evilOrigin.status).toBe(403);

    const noCsrf = await fetch(`${base}/web/logout`, {
      method: "POST",
      headers: {
        origin,
        cookie: `${WEB_SESSION_COOKIE}=${rawId}`,
      },
    });
    expect(noCsrf.status).toBe(403);

    const wrongCsrf = await fetch(`${base}/web/logout`, {
      method: "POST",
      headers: {
        origin,
        cookie: `${WEB_SESSION_COOKIE}=${rawId}`,
        [WEB_CSRF_HEADER]: "wrong-csrf-token",
      },
    });
    expect(wrongCsrf.status).toBe(403);

    const stillAlive = await fetch(`${base}/web/session`, {
      headers: { cookie: `${WEB_SESSION_COOKIE}=${rawId}` },
    });
    expect(stillAlive.status).toBe(200);
  });

  test("GET /web/logout returns 405 and does not log out the session", async () => {
    const { cbRes } = await runBrowserLogin();
    const rawId = cookieValue(findCookieHeader(cbRes, WEB_SESSION_COOKIE));

    const getLogout = await fetch(`${base}/web/logout`, {
      method: "GET",
      headers: { cookie: `${WEB_SESSION_COOKIE}=${rawId}` },
    });
    expect(getLogout.status).toBe(405);
    expect(getLogout.headers.get("allow")).toBe("POST");

    const stillAlive = await fetch(`${base}/web/session`, {
      headers: { cookie: `${WEB_SESSION_COOKIE}=${rawId}` },
    });
    expect(stillAlive.status).toBe(200);
  });
});
