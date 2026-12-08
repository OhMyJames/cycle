import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = join(import.meta.dir, "../../..");
const readRepoFile = (rel: string) => readFileSync(join(REPO_ROOT, rel), "utf8");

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

  test("Dockerfile.dockerignore whitelists apps/web and packages/ui build inputs", () => {
    const dockerignore = readRepoFile("deploy/gateway/Dockerfile.dockerignore");
    const lines = new Set(dockerignore.split(/\r?\n/).map((line) => line.trim()));

    for (const required of [
      "!tsconfig.json",
      "!tsconfig.base.json",
      "!apps/web/package.json",
      "!apps/web/scripts/**",
      "!apps/web/src/**",
      "!packages/ui/package.json",
      "!packages/ui/scripts/**",
      "!packages/ui/src/**",
      "!packages/analytics/package.json",
    ]) {
      expect(lines.has(required)).toBe(true);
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
