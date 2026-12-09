import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "../../..");
const readRepoFile = (rel: string) => readFileSync(join(REPO_ROOT, rel), "utf8");

function parseContextCopySources(dockerfile: string): string[] {
  const sources: string[] = [];
  for (const rawLine of dockerfile.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("COPY ")) continue;
    const tokens = line.split(/\s+/).slice(1);
    if (tokens.some((t) => t.startsWith("--from="))) continue;
    const args = tokens.filter((t) => !t.startsWith("--"));
    if (args.length < 2) continue;
    for (const src of args.slice(0, -1)) {
      sources.push(src.replace(/^\.\//, "").replace(/\/+$/, ""));
    }
  }
  return sources;
}

function isWhitelisted(src: string, isDir: boolean, patterns: Set<string>): boolean {
  if (patterns.has(src)) return true;
  if (isDir && patterns.has(`${src}/**`)) return true;
  const parts = src.split("/");
  for (let i = 1; i < parts.length; i++) {
    const prefix = parts.slice(0, i).join("/");
    if (patterns.has(`${prefix}/**`)) return true;
  }
  return false;
}

describe("gateway image bundles web app", () => {
  test("Dockerfile builds apps/web, copies dist into runtime image, and sets CYCLE_GATEWAY_WEB_APP_DIR", () => {
    const dockerfile = readRepoFile("deploy/gateway/Dockerfile");

    expect(dockerfile).toMatch(/RUN\s+.*bun\s+run\s+--cwd\s+apps\/web\s+build/);

    const copyMatch = dockerfile.match(
      /COPY\s+--from=\S+\s+--chown=10001:10001\s+\S*apps\/web\/dist\/?\s+(\/app\/[A-Za-z0-9._/-]+)/,
    );
    expect(copyMatch).not.toBeNull();
    const targetDir = copyMatch?.[1]?.replace(/\/+$/, "");
    expect(targetDir).toBeTruthy();

    const runtimeStage = dockerfile.split(/^FROM\s+.*\s+AS\s+runtime\b/m)[1] ?? "";
    expect(runtimeStage).toContain(`CYCLE_GATEWAY_WEB_APP_DIR=${targetDir}`);
  });

  test("Dockerfile.dockerignore whitelists every build-context COPY source in Dockerfile", () => {
    const dockerfile = readRepoFile("deploy/gateway/Dockerfile");
    const dockerignore = readRepoFile("deploy/gateway/Dockerfile.dockerignore");

    const patterns = new Set(
      dockerignore
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.startsWith("!"))
        .map((line) => line.slice(1).replace(/^\.\//, "").replace(/\/+$/, "")),
    );

    const sources = parseContextCopySources(dockerfile);
    expect(sources.length).toBeGreaterThan(0);
    expect(sources).toContain("apps/web/scripts");
    expect(sources).toContain("apps/web/src");
    expect(sources).toContain("packages/ui/scripts");
    expect(sources).toContain("packages/ui/src");

    for (const src of sources) {
      const fullPath = join(REPO_ROOT, src);
      expect(existsSync(fullPath)).toBe(true);
      const isDir = statSync(fullPath).isDirectory();
      expect(isWhitelisted(src, isDir, patterns)).toBe(true);
    }
  });
});

describe("gateway-deploy workflow triggers and smoke-tests web app", () => {
  test("triggers on apps/web and packages/ui changes for both push and pull_request", () => {
    const workflow = readRepoFile(".github/workflows/gateway-deploy.yml");
    const pushSection = workflow.match(/^\s{2}push:\n([\s\S]*?)^\s{2}pull_request:/m)?.[1] ?? "";
    const prSection =
      workflow.match(/^\s{2}pull_request:\n([\s\S]*?)^\s{2}workflow_dispatch:/m)?.[1] ?? "";

    for (const section of [pushSection, prSection]) {
      expect(section).toContain('"apps/web/**"');
      expect(section).toContain('"packages/ui/**"');
    }
  });

  test("smoke test verifies web app entry serves HTML without overriding CYCLE_GATEWAY_WEB_APP_DIR", () => {
    const workflow = readRepoFile(".github/workflows/gateway-deploy.yml");
    const smokeSection =
      workflow.match(/-\s+name:\s+Smoke-test container[\s\S]*?(?=\n\s+-\s+name:)/)?.[0] ?? "";

    expect(smokeSection).toBeTruthy();
    expect(smokeSection).not.toContain("CYCLE_GATEWAY_WEB_APP_DIR");
    expect(smokeSection).toMatch(
      /curl\s+-[^\n]*f[^\n]*http:\/\/127\.0\.0\.1:18170\/gateway\/app\//,
    );
    expect(smokeSection).toContain('<div id="root">');
    expect(smokeSection).toContain("http://127.0.0.1:18170/gateway/app/web.js");
    expect(smokeSection).toContain("http://127.0.0.1:18170/gateway/app/app.css");
  });
});
