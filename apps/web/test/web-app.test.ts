import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createHttpWebBridge,
  documentTitleOf,
  inferGatewayBase,
  sortDocumentsNewestFirst,
  WebUnauthorizedError,
} from "../src/bridge.ts";
import { formatHashRoute, parseHashRoute } from "../src/route.ts";

describe("web bridge helpers", () => {
  test("infers gateway base path from /app and prefixed /gw/app paths", () => {
    expect(inferGatewayBase("/app")).toBe("");
    expect(inferGatewayBase("/app/")).toBe("");
    expect(inferGatewayBase("/gw/app/")).toBe("/gw");
    expect(inferGatewayBase("/team/cycle/app")).toBe("/team/cycle");
  });

  test("sorts documents newest first using updatedAt fallback to createdAt", () => {
    const sorted = sortDocumentsNewestFirst([
      {
        id: "a",
        projectKey: "p",
        path: "a.md",
        createdBy: "u",
        createdAt: "2026-12-01T00:00:00.000Z",
        latestVersion: 1,
      },
      {
        id: "b",
        projectKey: "p",
        path: "b.md",
        createdBy: "u",
        createdAt: "2026-12-02T00:00:00.000Z",
        updatedAt: "2026-12-05T00:00:00.000Z",
        latestVersion: 2,
      },
      {
        id: "c",
        projectKey: "p",
        path: "c.md",
        createdBy: "u",
        createdAt: "2026-12-04T00:00:00.000Z",
        latestVersion: 1,
      },
    ]);
    expect(sorted.map((d) => d.id)).toEqual(["b", "c", "a"]);
  });

  test("derives document title from explicit title or filename", () => {
    expect(documentTitleOf({ path: "docs/plan.md" })).toBe("plan.md");
    expect(documentTitleOf({ path: "docs/plan.md", title: "Release Plan" })).toBe("Release Plan");
  });

  test("parses and formats hash routes", () => {
    expect(parseHashRoute("")).toEqual({ view: "projects" });
    expect(parseHashRoute("#/projects/alpha")).toEqual({ view: "documents", projectKey: "alpha" });
    expect(parseHashRoute("#/projects/alpha/docs/doc-1?v=3")).toEqual({
      view: "document",
      projectKey: "alpha",
      documentId: "doc-1",
      version: 3,
    });
    expect(
      formatHashRoute({ view: "document", projectKey: "alpha", documentId: "doc-1", version: 2 }),
    ).toBe("#/projects/alpha/docs/doc-1?v=2");
  });

  test("HTTP bridge handles session, CSRF logout, and 401 unauthorized errors", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const navigated: string[] = [];
    const bridge = createHttpWebBridge({
      gatewayBase: "/gw",
      currentPath: () => "/gw/app/",
      navigate: (u) => navigated.push(u),
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, ...(init ? { init } : {}) });
        if (url === "/gw/web/session") return new Response("{}", { status: 401 });
        if (url === "/gw/v1/projects") return new Response("{}", { status: 401 });
        if (url === "/gw/web/logout") return new Response('{"ok":true}', { status: 200 });
        return new Response("{}", { status: 404 });
      }) as typeof fetch,
    });

    expect(await bridge.getSession()).toBeNull();
    bridge.signIn();
    expect(navigated).toEqual(["/gw/web/login?next=%2Fgw%2Fapp%2F"]);

    await expect(bridge.listProjects()).rejects.toBeInstanceOf(WebUnauthorizedError);

    await bridge.signOut("csrf-123");
    const logoutCall = calls.find((c) => c.url === "/gw/web/logout");
    expect(logoutCall?.init?.method).toBe("POST");
    const headers = (logoutCall?.init?.headers ?? {}) as Record<string, string>;
    expect(headers["x-csrf-token"]).toBe("csrf-123");
  });
});

describe("web bundle hygiene (no analytics or desktop APIs)", () => {
  test("apps/web package.json has no analytics or desktop dependencies", () => {
    const pkgPath = join(import.meta.dirname, "../package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const allDeps = [
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.devDependencies ?? {}),
    ];
    for (const forbidden of [
      "@cycle/analytics",
      "posthog-js",
      "posthog-node",
      "electron",
      "@cycle/desktop",
      "@cycle/daemon",
      "@cycle/client",
      "@cycle/protocol",
      "@cycle/oidc",
    ]) {
      expect(allDeps).not.toContain(forbidden);
    }
  });

  test("built web bundle contains no analytics or desktop-only modules", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "cycle-web-bundle-"));
    try {
      const result = await Bun.build({
        entrypoints: [join(import.meta.dirname, "../src/main.tsx")],
        outdir: outDir,
        target: "browser",
        format: "esm",
        splitting: true,
        metafile: true,
        define: { "process.env.NODE_ENV": JSON.stringify("production") },
      });
      expect(result.success).toBe(true);
      const inputs = Object.keys(result.metafile?.inputs ?? {});
      expect(inputs.length).toBeGreaterThan(0);
      for (const forbidden of [
        "posthog",
        "packages/analytics",
        "@cycle/analytics",
        "electron",
        "apps/desktop",
        "apps/daemon",
        "@xterm",
        "@lexical",
        "/lexical/",
        "packages/ui/src/react/analytics.tsx",
        "packages/ui/src/store/store.ts",
      ]) {
        const hits = inputs.filter((p) => p.includes(forbidden));
        expect(hits).toEqual([]);
      }
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});
