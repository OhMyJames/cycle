import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  deliverEnv,
  GIT_SAFE,
  ghEnv,
  gitCleanEnv,
  gitDeliverAuthArgs,
  gitDeliverEnv,
  verifyEnv,
} from "../src/env.ts";
import { runCommand } from "../src/runner.ts";

const source = {
  PATH: process.env.PATH ?? "/bin",
  HOME: "/home/u",
  LANG: "en_US.UTF-8",
  LC_ALL: "en_US.UTF-8",
  TERM: "xterm-256color",
  TMPDIR: "/tmp",
  TZ: "UTC",
  GH_TOKEN: "gh",
  GITHUB_TOKEN: "gh2",
  SSH_AUTH_SOCK: "/s",
  AUTO_LOOP_PLAN_KEY: "secret",
  ANTHROPIC_API_KEY: "secret",
};

const temps: string[] = [];
afterEach(async () => {
  while (temps.length > 0) {
    await rm(temps.pop() as string, { recursive: true, force: true });
  }
});

test("commands that run session-written code see no credentials", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "loop-env-"));
  temps.push(stateDir);
  const env = verifyEnv(source);
  expect(env.HOME).toBe("/home/u");
  expect(env.CI).toBe("1");
  expect(env.GH_TOKEN).toBeUndefined();
  expect(env.GITHUB_TOKEN).toBeUndefined();
  expect(env.SSH_AUTH_SOCK).toBeUndefined();
  expect(env.AUTO_LOOP_PLAN_KEY).toBeUndefined();
  expect(env.ANTHROPIC_API_KEY).toBeUndefined();

  const out = await runCommand(
    [
      process.execPath,
      "-e",
      "console.log(JSON.stringify({GH_TOKEN:process.env.GH_TOKEN,GITHUB_TOKEN:process.env.GITHUB_TOKEN,SSH_AUTH_SOCK:process.env.SSH_AUTH_SOCK,CI:process.env.CI}))",
    ],
    { cwd: stateDir, env, timeoutMs: 10_000 },
  );
  expect(out.code).toBe(0);
  expect(JSON.parse(out.output.trim())).toEqual({ CI: "1" });
});

test("GIT_SAFE disables core.quotePath and memoizes gitconfig / gh dirs per stateDir", async () => {
  expect(GIT_SAFE).toContain("core.quotePath=false");
  const stateDir = await mkdtemp(join(tmpdir(), "loop-env-memo-"));
  temps.push(stateDir);
  const clean = gitCleanEnv(source, stateDir);
  expect(clean.GIT_CONFIG_GLOBAL).toBe(join(stateDir, "gitconfig"));
  expect(existsSync(join(stateDir, "gitconfig"))).toBe(true);
  const gh = ghEnv(source, stateDir);
  expect(gh.GH_CONFIG_DIR).toBe(join(stateDir, "gh"));
  expect(existsSync(join(stateDir, "gh-cwd"))).toBe(true);
});

test("gitDeliverAuthArgs & gitDeliverEnv support per-project GitHub and GitLab tokens without leaking into argv", () => {
  const ghAuth = {
    forge: "github" as const,
    repoUrl: "https://github.enterprise.local/acme/repo.git",
    token: "ghp_proj_secret_123",
  };
  const ghArgs = gitDeliverAuthArgs({}, ghAuth);
  expect(ghArgs.join(" ")).toContain("credential.https://github.enterprise.local.helper=");
  expect(ghArgs.join(" ")).toContain("x-access-token");
  expect(ghArgs.join(" ")).not.toContain("ghp_proj_secret_123");
  expect(gitDeliverEnv({}, undefined, ghAuth).LOOP_GIT_TOKEN).toBe("ghp_proj_secret_123");

  const glAuth = {
    forge: "gitlab" as const,
    repoUrl: "https://gitlab.example.com:8443/group/sub/repo.git",
    token: "glpat_proj_secret_456",
  };
  const glArgs = gitDeliverAuthArgs({}, glAuth);
  expect(glArgs.join(" ")).toContain("credential.https://gitlab.example.com:8443.helper=");
  expect(glArgs.join(" ")).toContain("oauth2");
  expect(glArgs.join(" ")).not.toContain("glpat_proj_secret_456");
  expect(gitDeliverEnv({}, undefined, glAuth).LOOP_GIT_TOKEN).toBe("glpat_proj_secret_456");
});

test("push and pr create see git's credentials and nothing of the tracker's or a model's", () => {
  const env = deliverEnv(source);
  expect(env.GH_TOKEN).toBe("gh");
  expect(env.SSH_AUTH_SOCK).toBe("/s");
  expect(Object.keys(env)).not.toContain("AUTO_LOOP_PLAN_KEY");
  expect(Object.keys(env)).not.toContain("ANTHROPIC_API_KEY");
});
