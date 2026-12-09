import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_WEB_APP_PATH, loadConfig } from "../src/config.ts";
import { generateSigningKey } from "../src/keys.ts";
import { createGatewayHandler } from "../src/server.ts";
import { SqliteGatewayStore } from "../src/store/sqlite.ts";

const UPSTREAM = {
  CYCLE_GATEWAY_UPSTREAM_ISSUER: "https://auth.example/application/o/cycle/",
  CYCLE_GATEWAY_UPSTREAM_CLIENT_ID: "cid",
  CYCLE_GATEWAY_UPSTREAM_CLIENT_SECRET: "sec",
};

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeAppDir(files: Record<string, string | Uint8Array> = {}): string {
  const dir = makeTempDir("gw-web-app-");
  const defaults: Record<string, string | Uint8Array> = {
    "index.html":
      '<!doctype html><html><head><link rel="manifest" href="./manifest.webmanifest"></head><body><div id="root">Cycle</div></body></html>',
    "assets/app-1234abcd.js": 'console.log("cycle-web");',
    "assets/app-1234abcd.css": "body { margin: 0; }",
    ...files,
  };
  for (const [rel, content] of Object.entries(defaults)) {
    const full = join(dir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

function startGateway(env: Record<string, string>) {
  const store = new SqliteGatewayStore(":memory:");
  let handler: (r: Request) => Promise<Response> = async () =>
    new Response("starting", { status: 503 });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) => handler(r) });
  const origin = `http://127.0.0.1:${server.port}`;
  const basePath = env.CYCLE_GATEWAY_BASE_URL
    ? new URL(env.CYCLE_GATEWAY_BASE_URL).pathname.replace(/\/+$/, "")
    : "/gateway";
  const base = `${origin}${basePath}`;
  const config = loadConfig({
    ...UPSTREAM,
    CYCLE_GATEWAY_BASE_URL: base,
    CYCLE_GATEWAY_DATA_DIR: makeTempDir("gw-web-data-"),
    ...env,
  });
  handler = createGatewayHandler({ config, store, key: generateSigningKey() });
  return {
    base,
    origin,
    config,
    close() {
      server.stop(true);
      store.close();
    },
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("webApp config", () => {
  test("disabled by default and warns if path is set without dir", () => {
    const c = loadConfig({ ...UPSTREAM }, { mkdir: false });
    expect(DEFAULT_WEB_APP_PATH).toBe("/app");
    expect(c.webApp).toBeUndefined();

    const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const c2 = loadConfig({ ...UPSTREAM, CYCLE_GATEWAY_WEB_APP_PATH: "/ui" }, { mkdir: false });
      expect(c2.webApp).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain("CYCLE_GATEWAY_WEB_APP_DIR");
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("normalizes valid path and rejects invalid or reserved paths", () => {
    const dir = makeAppDir();
    const def = loadConfig({ ...UPSTREAM, CYCLE_GATEWAY_WEB_APP_DIR: dir }, { mkdir: false });
    expect(def.webApp).toEqual({ dir, path: "/app" });

    const custom = loadConfig(
      { ...UPSTREAM, CYCLE_GATEWAY_WEB_APP_DIR: dir, CYCLE_GATEWAY_WEB_APP_PATH: "/ui/pwa/" },
      { mkdir: false },
    );
    expect(custom.webApp).toEqual({ dir, path: "/ui/pwa" });

    for (const bad of [
      "/",
      "app",
      "/app/../etc",
      "/app/./x",
      "/app?x=1",
      "/app#frag",
      "/app\\x",
      "/v1",
      "/v1/app",
      "/web",
      "/web/app",
      "/health",
      "/oauth",
      "/.well-known",
      "/mcp",
      "/loop",
    ]) {
      expect(() =>
        loadConfig(
          { ...UPSTREAM, CYCLE_GATEWAY_WEB_APP_DIR: dir, CYCLE_GATEWAY_WEB_APP_PATH: bad },
          { mkdir: false },
        ),
      ).toThrow(/CYCLE_GATEWAY_WEB_APP_PATH/);
    }
  });
});

describe("unconfigured gateway serves nothing for web app or PWA", () => {
  test("returns 404 for /app, /app/, manifest, sw, and icons", async () => {
    const gw = startGateway({});
    try {
      for (const p of [
        "/app",
        "/app/",
        "/app/index.html",
        "/app/manifest.webmanifest",
        "/app/sw.js",
        "/app/icon-192.png",
        "/app/icon-512.png",
        "/app/icon.svg",
      ]) {
        const res = await fetch(`${gw.base}${p}`, { redirect: "manual" });
        expect(res.status).toBe(404);
      }
    } finally {
      gw.close();
    }
  });
});

describe("configured gateway serves web app, PWA manifest, icons, and service worker", () => {
  let appDir: string;
  let gw: ReturnType<typeof startGateway>;

  beforeEach(() => {
    appDir = makeAppDir();
    gw = startGateway({ CYCLE_GATEWAY_WEB_APP_DIR: appDir });
  });

  afterEach(() => {
    gw.close();
  });

  test("serves index.html, redirects bare prefix, handles HEAD and rejects non-GET/HEAD", async () => {
    const bare = await fetch(`${gw.base}/app`, { redirect: "manual" });
    expect(bare.status).toBe(302);
    expect(bare.headers.get("location")).toBe("/gateway/app/");

    const indexRes = await fetch(`${gw.base}/app/`);
    expect(indexRes.status).toBe(200);
    expect(indexRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(indexRes.headers.get("cache-control")).toBe("no-cache");
    expect(await indexRes.text()).toContain('id="root"');

    const headRes = await fetch(`${gw.base}/app/`, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(await headRes.text()).toBe("");

    const postRes = await fetch(`${gw.base}/app/`, { method: "POST" });
    expect(postRes.status).toBe(405);
    expect(postRes.headers.get("allow")).toBe("GET, HEAD");
  });

  test("serves built static assets with proper content types and cache headers", async () => {
    const jsRes = await fetch(`${gw.base}/app/assets/app-1234abcd.js`);
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(jsRes.headers.get("cache-control")).toContain("immutable");
    expect(await jsRes.text()).toContain("cycle-web");

    const cssRes = await fetch(`${gw.base}/app/assets/app-1234abcd.css`);
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(await cssRes.text()).toContain("margin: 0");
  });

  test("supports SPA fallback for app routes and returns 404 for missing static assets", async () => {
    for (const spaPath of ["/app/projects/cyc", "/app/projects/cyc/docs/README.md"]) {
      const res = await fetch(`${gw.base}${spaPath}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(await res.text()).toContain('id="root"');
    }

    for (const missingAsset of ["/app/assets/missing.js", "/app/missing.css", "/app/missing.png"]) {
      const res = await fetch(`${gw.base}${missingAsset}`);
      expect(res.status).toBe(404);
    }
  });

  test("blocks path traversal and symlink escapes outside web app directory", async () => {
    const outsideDir = makeTempDir("gw-web-outside-");
    const secretFile = join(outsideDir, "secret.txt");
    writeFileSync(secretFile, "TOP_SECRET_VALUE");
    symlinkSync(secretFile, join(appDir, "escape.txt"));

    const symRes = await fetch(`${gw.base}/app/escape.txt`);
    expect(symRes.status).toBe(404);
    expect(await symRes.text()).not.toContain("TOP_SECRET_VALUE");

    for (const traversal of [
      "/app/%2e%2e/secret.txt",
      "/app/assets/%2e%2e/%2e%2e/secret.txt",
      "/app/%2e%2e%5csecret.txt",
    ]) {
      const res = await fetch(`${gw.base}${traversal}`);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(await res.text()).not.toContain("TOP_SECRET_VALUE");
    }
  });

  test("serves complete PWA manifest and valid icons scoped to configured path", async () => {
    const res = await fetch(`${gw.base}/app/manifest.webmanifest`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/manifest+json; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-cache");

    const manifest = (await res.json()) as {
      name: string;
      short_name: string;
      description: string;
      start_url: string;
      scope: string;
      display: string;
      background_color: string;
      theme_color: string;
      icons: Array<{ src: string; sizes: string; type: string; purpose?: string }>;
    };

    expect(manifest.name).toBe("Cycle");
    expect(manifest.short_name).toBe("Cycle");
    expect(manifest.description).toBe("Cycle projects and Artifacts");
    expect(manifest.start_url).toBe("/gateway/app/");
    expect(manifest.scope).toBe("/gateway/app/");
    expect(manifest.display).toBe("standalone");
    expect(manifest.background_color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(manifest.theme_color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(manifest.icons.length).toBeGreaterThanOrEqual(2);

    const sizes = manifest.icons.map((i) => i.sizes);
    expect(sizes).toContain("192x192");
    expect(sizes).toContain("512x512");

    for (const icon of manifest.icons) {
      expect(icon.src.startsWith("/gateway/app/")).toBe(true);
      const iconRes = await fetch(`${gw.origin}${icon.src}`);
      expect(iconRes.status).toBe(200);
      expect(iconRes.headers.get("content-type")).toBe(icon.type);
      const bytes = new Uint8Array(await iconRes.arrayBuffer());
      expect(bytes.byteLength).toBeGreaterThan(0);
      if (icon.type === "image/png") {
        expect(Array.from(bytes.slice(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
      } else if (icon.type === "image/svg+xml") {
        expect(new TextDecoder().decode(bytes)).toContain("<svg");
      }
    }
  });

  test("serves custom configured webApp path and custom icon from disk", async () => {
    const customPng = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
    const customDir = makeAppDir({ "icon-192.png": customPng });
    const customGw = startGateway({
      CYCLE_GATEWAY_WEB_APP_DIR: customDir,
      CYCLE_GATEWAY_WEB_APP_PATH: "/reader",
    });
    try {
      expect((await fetch(`${customGw.base}/app/`, { redirect: "manual" })).status).toBe(404);
      const mRes = await fetch(`${customGw.base}/reader/manifest.webmanifest`);
      expect(mRes.status).toBe(200);
      const manifest = (await mRes.json()) as { start_url: string; scope: string };
      expect(manifest.start_url).toBe("/gateway/reader/");
      expect(manifest.scope).toBe("/gateway/reader/");

      const iconRes = await fetch(`${customGw.base}/reader/icon-192.png`);
      expect(iconRes.status).toBe(200);
      expect(new Uint8Array(await iconRes.arrayBuffer())).toEqual(customPng);
    } finally {
      customGw.close();
    }
  });

  test("service worker caches app shell only and never intercepts or caches API responses", async () => {
    const swRes = await fetch(`${gw.base}/app/sw.js`);
    expect(swRes.status).toBe(200);
    expect(swRes.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(swRes.headers.get("cache-control")).toBe("no-cache");
    const swCode = await swRes.text();

    const listeners = new Map<string, (event: unknown) => void>();
    const cacheMap = new Map<string, Map<string, Response>>();
    const getBucket = (name: string) => {
      let bucket = cacheMap.get(name);
      if (!bucket) {
        bucket = new Map();
        cacheMap.set(name, bucket);
      }
      return bucket;
    };
    const keyOf = (req: Request | string) => (typeof req === "string" ? req : req.url);

    let failNetwork = false;
    const mockFetch = async (input: Request | string): Promise<Response> => {
      if (failNetwork) throw new Error("offline");
      const url = new URL(keyOf(input), gw.origin);
      if (url.pathname.endsWith(".js")) {
        return new Response("console.log(1)", {
          status: 200,
          headers: { "content-type": "text/javascript; charset=utf-8" },
        });
      }
      if (url.pathname === "/gateway/app/") {
        return new Response("<html>shell</html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      return new Response(JSON.stringify({ secret: "api-data" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const cachesApi = {
      async open(name: string) {
        const bucket = getBucket(name);
        return {
          async addAll(urls: string[]) {
            for (const u of urls) {
              const full = new URL(u, gw.origin).href;
              bucket.set(full, await mockFetch(full));
            }
          },
          async match(req: Request | string) {
            const full = new URL(keyOf(req), gw.origin).href;
            return bucket.get(full)?.clone();
          },
          async put(req: Request | string, res: Response) {
            const full = new URL(keyOf(req), gw.origin).href;
            bucket.set(full, res.clone());
          },
        };
      },
      async keys() {
        return [...cacheMap.keys()];
      },
      async delete(name: string) {
        return cacheMap.delete(name);
      },
      async match(req: Request | string) {
        const full = new URL(keyOf(req), gw.origin).href;
        for (const bucket of cacheMap.values()) {
          const hit = bucket.get(full);
          if (hit) return hit.clone();
        }
        return undefined;
      },
    };

    const selfMock = {
      location: new URL(`${gw.base}/app/sw.js`),
      addEventListener(type: string, fn: (event: unknown) => void) {
        listeners.set(type, fn);
      },
      skipWaiting: async () => {},
      clients: { claim: async () => {} },
    };

    const runSw = new Function("self", "caches", "fetch", "URL", swCode);
    runSw(selfMock, cachesApi, mockFetch, URL);

    const installPromises: Promise<unknown>[] = [];
    listeners.get("install")?.({ waitUntil: (p: Promise<unknown>) => installPromises.push(p) });
    await Promise.all(installPromises);

    const activatePromises: Promise<unknown>[] = [];
    listeners.get("activate")?.({ waitUntil: (p: Promise<unknown>) => activatePromises.push(p) });
    await Promise.all(activatePromises);

    const dispatchFetch = async (
      req: Request,
    ): Promise<{ handled: boolean; response?: Response }> => {
      const box: { pending: Promise<Response> | null } = { pending: null };
      listeners.get("fetch")?.({
        request: req,
        respondWith(p: Promise<Response>) {
          box.pending = p;
        },
      });
      return box.pending ? { handled: true, response: await box.pending } : { handled: false };
    };

    for (const apiPath of [
      "/gateway/v1/projects",
      "/gateway/v1/projects/cyc/documents",
      "/gateway/web/session",
      "/gateway/web/login",
      "/gateway/oauth/token",
      "/gateway/health",
      "/gateway/app/sw.js",
    ]) {
      const out = await dispatchFetch(new Request(`${gw.origin}${apiPath}`));
      expect(out.handled).toBe(false);
    }

    const authReq = await dispatchFetch(
      new Request(`${gw.base}/app/assets/app-1234abcd.js`, {
        headers: { authorization: "Bearer secret" },
      }),
    );
    expect(authReq.handled).toBe(false);

    const postReq = await dispatchFetch(new Request(`${gw.base}/app/`, { method: "POST" }));
    expect(postReq.handled).toBe(false);

    const assetOut = await dispatchFetch(new Request(`${gw.base}/app/assets/app-1234abcd.js`));
    expect(assetOut.handled).toBe(true);
    expect(assetOut.response?.status).toBe(200);

    failNetwork = true;
    const cachedAsset = await dispatchFetch(new Request(`${gw.base}/app/assets/app-1234abcd.js`));
    expect(cachedAsset.handled).toBe(true);
    expect(cachedAsset.response?.status).toBe(200);
    expect(await cachedAsset.response?.text()).toContain("console.log(1)");

    const navReq = new Request(`${gw.base}/app/projects/cyc`);
    Object.defineProperty(navReq, "mode", { value: "navigate" });
    const offlineNav = await dispatchFetch(navReq);
    expect(offlineNav.handled).toBe(true);
    expect(offlineNav.response?.status).toBe(200);
    expect(await offlineNav.response?.text()).toContain("<html>shell</html>");

    for (const bucket of cacheMap.values()) {
      for (const cachedUrl of bucket.keys()) {
        expect(cachedUrl).not.toContain("/v1/");
        expect(cachedUrl).not.toContain("/web/");
        expect(cachedUrl).not.toContain("/oauth/");
        expect(cachedUrl).not.toContain("/health");
      }
    }
  });
});
