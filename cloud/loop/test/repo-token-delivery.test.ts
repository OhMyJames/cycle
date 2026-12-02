// A GitLab Project's own repo.token for the control plane's git fetch / push (12-02, HUB-33): the delivery git used only
// GH_TOKEN, so a GitLab repository could not be fetched unless its token was smuggled in as GH_TOKEN. The token goes to
// git through a credential helper that names a variable, never the value: not in argv, logs or errors. Without a
// Project token, everything is as before (infra.CYC and other GitHub Projects keep GH_TOKEN).

import { expect, test } from "bun:test";
import {
  deliveryEnvFor,
  gitCleanEnv,
  gitDeliverAuthArgs,
  gitDeliverEnv,
  verifyEnv,
} from "../src/env.ts";
import { gitWorkspace } from "../src/ports/git.ts";
import type { Exec } from "../src/types.ts";

const GH = "ghp_GITHUBTOKENVALUE000000000000000000";
/** The helper line as git gets it: the shell reads the token from `variable`, so the value is never written out. */
const helperLine = (host: string, variable: string) =>
  `credential.https://${host}.helper=!f() { if [ "$1" = get ]; then printf "username=x-access-token\\npassword=%s\\n" "$` +
  `{${variable}}"; fi; }; f`;
const GL = "glpat-GITLABTOKENVALUE0000000";

test("without a Project token the helper is GH_TOKEN's, exactly as before", () => {
  expect(gitDeliverAuthArgs({ GH_TOKEN: GH })).toEqual([
    "-c",
    "credential.https://github.com.helper=",
    "-c",
    helperLine("github.com", "GH_TOKEN:-$GITHUB_TOKEN"),
  ]);
  expect(gitDeliverAuthArgs({})).toEqual([]);
  expect(gitDeliverAuthArgs({ GITHUB_TOKEN: GH, GH_HOST: "ghe.example.com" })[1]).toBe(
    "credential.https://ghe.example.com.helper=",
  );
});

test("a Project token answers for its own host, by variable name; GH_TOKEN keeps github.com", () => {
  const args = gitDeliverAuthArgs({
    GH_TOKEN: GH,
    LOOP_REPO_TOKEN: GL,
    LOOP_REPO_HOST: "code.hicaspian.com",
  });
  expect(args).toEqual([
    "-c",
    "credential.https://code.hicaspian.com.helper=",
    "-c",
    helperLine("code.hicaspian.com", "LOOP_REPO_TOKEN"),
    "-c",
    "credential.https://github.com.helper=",
    "-c",
    helperLine("github.com", "GH_TOKEN:-$GITHUB_TOKEN"),
  ]);
  expect(args.join(" ")).not.toContain(GL);
  expect(args.join(" ")).not.toContain(GH);
});

test("when GH_HOST is the Project's host, only the Project token answers for it", () => {
  const args = gitDeliverAuthArgs({
    GH_TOKEN: GH,
    GH_HOST: "code.hicaspian.com",
    LOOP_REPO_TOKEN: GL,
    LOOP_REPO_HOST: "code.hicaspian.com",
  });
  expect(
    args.filter((a) => a.startsWith("credential.https://code.hicaspian.com.helper=!")),
  ).toEqual([helperLine("code.hicaspian.com", "LOOP_REPO_TOKEN")]);
});

test("a host that is not a plain host name gets no helper", () => {
  expect(
    gitDeliverAuthArgs({ LOOP_REPO_TOKEN: GL, LOOP_REPO_HOST: "evil.example.com/x;rm -rf" }),
  ).toEqual([]);
});

test("deliveryEnvFor adds the token for a GitLab Project that has one, and nothing otherwise", () => {
  const base = { PATH: "/bin", GH_TOKEN: GH };
  const gitlab = { forge: "gitlab", url: "https://code.hicaspian.com/ai/clawdot-hub", token: GL };
  expect(deliveryEnvFor(base, gitlab)).toEqual({
    ...base,
    LOOP_REPO_TOKEN: GL,
    LOOP_REPO_HOST: "code.hicaspian.com",
  });
  // The same object when there is nothing to add: GitHub Projects, GitLab without a token, no repo at all.
  expect(deliveryEnvFor(base, { forge: "github", url: "https://github.com/o/r", token: "x" })).toBe(
    base,
  );
  expect(deliveryEnvFor(base, { forge: "gitlab", url: gitlab.url })).toBe(base);
  expect(deliveryEnvFor(base, undefined)).toBe(base);
});

test("only the authenticated delivery git sees the Project token; verify and plain git do not", () => {
  const env = {
    PATH: "/bin",
    HOME: "/h",
    LOOP_REPO_TOKEN: GL,
    LOOP_REPO_HOST: "code.hicaspian.com",
  };
  expect(gitDeliverEnv(env)).toMatchObject({
    LOOP_REPO_TOKEN: GL,
    LOOP_REPO_HOST: "code.hicaspian.com",
  });
  expect(JSON.stringify(gitCleanEnv(env))).not.toContain(GL);
  expect(JSON.stringify(verifyEnv(env))).not.toContain(GL);
});

test("a fetch with the Project token keeps it out of argv and out of the error", async () => {
  const calls: { argv: string[]; env: Record<string, string> }[] = [];
  const exec: Exec = async (argv, o) => {
    calls.push({ argv, env: o.env });
    return { code: 128, output: `fatal: ${argv.join(" ")}`, timedOut: false };
  };
  const ws = gitWorkspace({
    exec,
    env: deliveryEnvFor(
      { PATH: "/bin" },
      { forge: "gitlab", url: "https://code.hicaspian.com/ai/clawdot-hub", token: GL },
    ),
    repoRoot: "/repo",
    remote: "origin",
  });
  const out = await ws.fetchMain({ cwd: "/repo", timeoutMs: 1000 });
  expect(out.code).not.toBe(0);
  expect(out.output).not.toContain(GL);
  expect(calls[0]?.argv.join(" ")).not.toContain(GL);
  expect(calls[0]?.argv.join(" ")).toContain("credential.https://code.hicaspian.com.helper");
  expect(calls[0]?.env.LOOP_REPO_TOKEN).toBe(GL);
});
