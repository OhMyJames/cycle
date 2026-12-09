import { readFileSync, realpathSync, statSync } from "node:fs";
import { extname, join, sep } from "node:path";
import { deflateSync } from "node:zlib";
import type { WebAppConfig } from "./config.ts";
import { json, methodNotAllowed } from "./http.ts";

export type WebStaticHandler = { handle(req: Request, path: string): Response | null };

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

const STATIC_ASSET_EXTS = new Set([
  ".js",
  ".mjs",
  ".css",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".svg",
  ".ico",
  ".webp",
  ".woff",
  ".woff2",
  ".map",
  ".webmanifest",
]);

const DEFAULT_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="112" fill="#141415"/><circle cx="256" cy="256" r="132" fill="none" stroke="#fc4c01" stroke-width="48"/></svg>`;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = (CRC_TABLE[(c ^ (buf[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}

const pngCache = new Map<number, Uint8Array<ArrayBuffer>>();

function buildCycleIconPng(size: number): Uint8Array<ArrayBuffer> {
  const cached = pngCache.get(size);
  if (cached) return cached;
  const raw = new Uint8Array((1 + size * 3) * size);
  const cx = (size - 1) / 2;
  const outer = size * 0.31;
  const inner = size * 0.21;
  const outerSq = outer * outer;
  const innerSq = inner * inner;
  for (let y = 0; y < size; y++) {
    const row = y * (1 + size * 3);
    raw[row] = 0;
    const dy = y - cx;
    for (let x = 0; x < size; x++) {
      const dx = x - cx;
      const d2 = dx * dx + dy * dy;
      const ring = d2 <= outerSq && d2 >= innerSq;
      const idx = row + 1 + x * 3;
      raw[idx] = ring ? 0xfc : 0x14;
      raw[idx + 1] = ring ? 0x4c : 0x14;
      raw[idx + 2] = ring ? 0x01 : 0x15;
    }
  }
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, size, false);
  iv.setUint32(4, size, false);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const chunks = [
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", new Uint8Array(0)),
  ];
  const total = chunks.reduce((n, b) => n + b.length, 0);
  const png = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    png.set(c, off);
    off += c.length;
  }
  pngCache.set(size, png);
  return png;
}

function buildManifestJson(publicPrefix: string): string {
  const base = `${publicPrefix}/`;
  return JSON.stringify({
    name: "Cycle",
    short_name: "Cycle",
    description: "Cycle projects and Artifacts",
    start_url: base,
    scope: base,
    display: "standalone",
    background_color: "#141415",
    theme_color: "#141415",
    icons: [
      { src: `${base}icon-192.png`, sizes: "192x192", type: "image/png", purpose: "any" },
      { src: `${base}icon-512.png`, sizes: "512x512", type: "image/png", purpose: "any" },
      { src: `${base}icon.svg`, sizes: "any", type: "image/svg+xml", purpose: "any" },
    ],
  });
}

function buildServiceWorkerJs(publicPrefix: string): string {
  const appPrefix = JSON.stringify(`${publicPrefix}/`);
  return `const CACHE_NAME = "cycle-app-shell-v1";
const APP_PREFIX = ${appPrefix};
const SHELL_URLS = [
  APP_PREFIX,
  APP_PREFIX + "manifest.webmanifest",
  APP_PREFIX + "icon.svg",
  APP_PREFIX + "icon-192.png",
  APP_PREFIX + "icon-512.png",
];
const ASSET_RE = /\\.(?:js|mjs|css|svg|png|ico|webp|woff2?|webmanifest)$/i;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_URLS)).then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET" || req.headers.has("authorization")) return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (!url.pathname.startsWith(APP_PREFIX)) return;
  if (url.pathname === APP_PREFIX + "sw.js") return;

  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const ct = res.headers.get("content-type") || "";
          if (res.ok && ct.includes("text/html")) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(APP_PREFIX, copy));
          }
          return res;
        })
        .catch(() => caches.match(APP_PREFIX)),
    );
    return;
  }

  if (url.pathname.startsWith(APP_PREFIX + "assets/") || ASSET_RE.test(url.pathname)) {
    event.respondWith(
      caches.open(CACHE_NAME).then((cache) =>
        cache.match(req).then((hit) => {
          if (hit) return hit;
          return fetch(req).then((res) => {
            if (res.ok && (res.type === "basic" || res.type === "default")) {
              cache.put(req, res.clone());
            }
            return res;
          });
        }),
      ),
    );
  }
});
`;
}

function sendBody(
  method: string,
  body: Uint8Array<ArrayBuffer> | string,
  contentType: string,
  cacheControl: string,
  extra?: Record<string, string>,
): Response {
  const headers: Record<string, string> = {
    "content-type": contentType,
    "cache-control": cacheControl,
    ...extra,
  };
  return new Response(method === "HEAD" ? null : body, { status: 200, headers });
}

type SafeFileResult =
  | { kind: "ok"; bytes: Uint8Array<ArrayBuffer> }
  | { kind: "missing" }
  | { kind: "blocked" };

function readSafeFile(rootDir: string, relFile: string): SafeFileResult {
  let realRoot: string;
  try {
    realRoot = realpathSync(rootDir);
  } catch {
    return { kind: "missing" };
  }
  const candidate = join(realRoot, relFile);
  let realFile: string;
  try {
    realFile = realpathSync(candidate);
  } catch {
    return { kind: "missing" };
  }
  const prefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
  if (!realFile.startsWith(prefix)) return { kind: "blocked" };
  try {
    if (!statSync(realFile).isFile()) return { kind: "missing" };
    return { kind: "ok", bytes: new Uint8Array(readFileSync(realFile)) };
  } catch {
    return { kind: "missing" };
  }
}

export function createWebStatic(opts: {
  basePath: string;
  webApp: WebAppConfig;
}): WebStaticHandler {
  const { basePath, webApp } = opts;
  const appPath = webApp.path;
  const publicPrefix = `${basePath}${appPath}`;
  const manifestBody = buildManifestJson(publicPrefix);
  const swBody = buildServiceWorkerJs(publicPrefix);

  const serveIndex = (method: string): Response => {
    const html = readSafeFile(webApp.dir, "index.html");
    if (html.kind !== "ok") return json(404, { error: "not_found" });
    return sendBody(method, html.bytes, "text/html; charset=utf-8", "no-cache");
  };

  return {
    handle(req, path) {
      if (path !== appPath && !path.startsWith(`${appPath}/`)) return null;
      if (req.method !== "GET" && req.method !== "HEAD") return methodNotAllowed("GET, HEAD");
      if (path === appPath) {
        const search = new URL(req.url).search;
        return new Response(null, {
          status: 302,
          headers: { location: `${publicPrefix}/${search}`, "cache-control": "no-cache" },
        });
      }

      let rel: string;
      try {
        rel = decodeURIComponent(path.slice(appPath.length));
      } catch {
        return json(400, { error: "bad_request" });
      }
      if (rel.includes("\0") || rel.includes("\\")) return json(400, { error: "bad_request" });
      const segments = rel.split("/").slice(1);
      if (segments.some((s) => s === "." || s === "..")) return json(400, { error: "bad_request" });

      if (rel === "/manifest.webmanifest") {
        return sendBody(
          req.method,
          manifestBody,
          "application/manifest+json; charset=utf-8",
          "no-cache",
        );
      }
      if (rel === "/sw.js") {
        return sendBody(req.method, swBody, "text/javascript; charset=utf-8", "no-cache", {
          "service-worker-allowed": `${publicPrefix}/`,
        });
      }
      if (rel === "/") return serveIndex(req.method);

      const relFile = rel.slice(1);
      const ext = extname(relFile).toLowerCase();
      const diskFile = readSafeFile(webApp.dir, relFile);
      if (diskFile.kind === "blocked") return json(404, { error: "not_found" });
      if (diskFile.kind === "ok") {
        const contentType = CONTENT_TYPES[ext] ?? "application/octet-stream";
        const cacheControl =
          ext === ".html"
            ? "no-cache"
            : rel.startsWith("/assets/")
              ? "public, max-age=31536000, immutable"
              : "public, max-age=3600";
        return sendBody(req.method, diskFile.bytes, contentType, cacheControl);
      }

      if (rel === "/icon.svg") {
        return sendBody(req.method, DEFAULT_ICON_SVG, "image/svg+xml", "public, max-age=86400");
      }
      if (rel === "/icon-192.png") {
        return sendBody(req.method, buildCycleIconPng(192), "image/png", "public, max-age=86400");
      }
      if (rel === "/icon-512.png") {
        return sendBody(req.method, buildCycleIconPng(512), "image/png", "public, max-age=86400");
      }

      if (rel.startsWith("/assets/") || STATIC_ASSET_EXTS.has(ext)) {
        return json(404, { error: "not_found" });
      }
      return serveIndex(req.method);
    },
  };
}
