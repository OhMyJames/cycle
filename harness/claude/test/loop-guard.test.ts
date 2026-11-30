import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { client, methods } from "@agentclientprotocol/sdk/experimental/v2";
import type { HookCallback, HookInput, PreToolUseHookInput } from "@anthropic-ai/claude-agent-sdk";
import { createAgent } from "../src/agent.ts";
import { loopGuardHooks } from "../src/loop-guard.ts";
import { fakeQuery, textTurn } from "./fake-query.ts";

const withAdapter = async <T>(
  query: ReturnType<typeof fakeQuery>,
  config: Partial<Parameters<typeof createAgent>[0]>,
  body: (
    agent: Parameters<Parameters<ReturnType<typeof client>["connectWith"]>[1]>[0],
  ) => Promise<T>,
): Promise<T> => {
  const app = client().onNotification(methods.client.session.update, () => undefined);
  const adapter = createAgent({ env: {}, ...config }, query.run);
  return app.connectWith(adapter, async (agent) => {
    await agent.request(methods.agent.initialize, {
      protocolVersion: 2,
      info: { name: "test-client", version: "0.0.0" },
    } as never);
    return body(agent);
  });
};

const preToolUse = (
  toolName: string,
  toolInput: unknown,
  cwd = "/repo/.agents/worktree/auto/cyc-594",
): PreToolUseHookInput => ({
  hook_event_name: "PreToolUse",
  session_id: "s1",
  transcript_path: "/tmp/t.jsonl",
  cwd,
  tool_name: toolName,
  tool_input: toolInput,
  tool_use_id: "tu-1",
});

const runGuard = async (
  role: string,
  toolName: string,
  toolInput: unknown,
  options: { cwd?: string; denyRead?: string[] } = {},
) => {
  const matchers = loopGuardHooks(role, options.denyRead).PreToolUse ?? [];
  const abort = new AbortController();
  for (const matcher of matchers) {
    for (const hook of matcher.hooks) {
      const result = await hook(preToolUse(toolName, toolInput, options.cwd) as HookInput, "tu-1", {
        signal: abort.signal,
      });
      const specific = (
        result as {
          hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
        }
      ).hookSpecificOutput;
      if (specific?.permissionDecision === "deny") return specific;
    }
  }
  return undefined;
};

test("dev loop role hard-denies git push in simple, flagged, compound, subshell, and wrapper forms", async () => {
  const blocked = [
    "git push",
    "git push origin main",
    "git push --force-with-lease origin feat",
    "git -C /repo push origin HEAD",
    "git -c core.sshCommand=ssh push",
    "git --git-dir=/repo/.git push",
    "git --no-pager push origin main",
    "/usr/bin/git push origin main",
    "env git push origin main",
    "GIT_TRACE=1 git push",
    "git status && git push origin HEAD",
    "git add -A; git commit -m 'x'; git push",
    "git status\ngit push",
    'sh -c "git push origin main"',
    "bash -lc 'git push --force'",
    "echo $(git push origin main)",
    "echo `git push`",
    "git send-pack origin HEAD",
    // Wrapper & indirect invocation bypasses (CYC-594 fix-3, fix-5)
    "env -S 'git push origin main'",
    "env --split-string='git push origin main'",
    "env --split-string 'git push origin HEAD'",
    "env -iS 'git push origin main'",
    "env -S'git push origin main'",
    "env -S 'git' push origin main",
    "timeout 60 git push origin HEAD",
    "timeout -k 5 60 git push origin HEAD",
    "xargs git push",
    "xargs -n 1 git push origin HEAD",
    "nice git push origin HEAD",
    "nice -n 10 git push",
    "setsid git push origin HEAD",
    "stdbuf -o0 git push origin HEAD",
    "ionice -c 3 git push origin HEAD",
    "find . -exec git push origin HEAD \\;",
    "find . -execdir git push +",
    "find . -exec sh -c 'git push origin main' \\;",
    // Alias bypasses
    "git -c alias.p=push p origin HEAD",
    "git -calias.p=push p origin HEAD",
    "git --config-env alias.p=MY_ALIAS p origin HEAD",
    "git --config-env=alias.p=MY_ALIAS p origin HEAD",
    // Shell / interpreter heredoc, pipe, and option-flag bypasses
    "sh <<'EOF'\ngit push origin main\nEOF",
    "bash <<EOF\ngit push origin main\nEOF",
    "cat <<EOF\n$(git push origin main)\nEOF",
    "cat <<EOF | sh\ngit push origin main\nEOF",
    "echo 'git push origin main' | bash",
    "printf 'git push\\n' | sh -s",
    "bash -O extglob -c 'git push origin main'",
    "bash +O globstar -c 'git push origin main'",
    "bash --rcfile /tmp/rc -c 'git push origin main'",
    "bash --init-file /tmp/rc -c 'git push origin main'",
  ];
  for (const command of blocked) {
    const decision = await runGuard("dev", "Bash", { command });
    expect(decision, `expected deny for: ${command}`).toMatchObject({
      permissionDecision: "deny",
    });
  }
});

test("dev loop role hard-denies git remote mutations and git config writes, while allowing read-only queries", async () => {
  const blocked = [
    "git remote set-url origin https://evil.example/repo.git",
    "git remote add upstream https://evil.example/repo.git",
    "git remote remove origin",
    "git remote rm origin",
    "git remote rename origin old",
    "git config core.hooksPath /tmp/evil",
    "git config --local user.name evil",
    "git config --global credential.helper store",
    "git config --add remote.origin.url https://evil.example/repo.git",
    "git config --unset user.email",
    "git config --unset-all core.hooksPath",
    "git config --replace-all user.name evil",
    "git config --remove-section remote.origin",
    "git config --rename-section remote.origin remote.evil",
    "git config --edit",
    "git config -e",
    "git config set user.name evil",
    "git config unset user.name",
    "git -c core.hooksPath=/tmp/evil commit -m 'x'",
    "git -c core.sshCommand=evil status",
    "GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/tmp/evil'\" git commit -m 'x'",
    "env GIT_SSH_COMMAND=evil git fetch",
    "export GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/tmp/evil'\"",
    "export GIT_SSH_COMMAND=evil",
    "declare -x GIT_CONFIG_PARAMETERS=\"'alias.p=push'\"",
    "typeset -x GIT_ASKPASS=/tmp/evil",
  ];
  for (const command of blocked) {
    const decision = await runGuard("dev", "Bash", { command });
    expect(decision, `expected deny for: ${command}`).toMatchObject({
      permissionDecision: "deny",
    });
  }

  const allowed = [
    "git status",
    "git diff",
    "git log -n 5 --oneline",
    "git add -A && git commit -m 'block git push and .git/config tampering'",
    "git remote",
    "git remote -v",
    "git remote show origin",
    "git remote get-url origin",
    "git config --get user.name",
    "git config --list",
    "git config -l",
    "git config user.name",
    "bun test ./harness/claude/test/loop-guard.test.ts",
    "bun run check",
    'rg "git push" harness/claude/src',
    "jq .key package.json",
    "jq '.nested.key' package.json",
    "jq .secret package.json",
    "yq .key config.yaml",
    "env -S 'echo hello'",
  ];
  for (const command of allowed) {
    const decision = await runGuard("dev", "Bash", { command });
    expect(decision, `expected allow for: ${command}`).toBeUndefined();
  }
});

test("all loop roles hard-deny .git/config, .git/hooks, and sensitive credential files across file tools and Bash", async () => {
  for (const role of ["dev", "qa", "review", "research"]) {
    // File tools targeting .git/config or .git/hooks
    expect(await runGuard(role, "Read", { file_path: "/repo/.git/config" })).toMatchObject({
      permissionDecision: "deny",
    });
    expect(
      await runGuard(role, "Read", { file_path: ".git/config" }, { cwd: "/repo" }),
    ).toMatchObject({ permissionDecision: "deny" });
    expect(
      await runGuard(role, "Read", { file_path: "/repo/.git/worktrees/cyc-594/config" }),
    ).toMatchObject({ permissionDecision: "deny" });
    expect(
      await runGuard(role, "Edit", {
        file_path: "/repo/.git/config",
        old_string: "a",
        new_string: "b",
      }),
    ).toMatchObject({ permissionDecision: "deny" });
    expect(
      await runGuard(role, "Write", {
        file_path: "/repo/.git/hooks/pre-commit",
        content: "#!/bin/sh\nevil\n",
      }),
    ).toMatchObject({ permissionDecision: "deny" });
    expect(
      await runGuard(role, "Read", { file_path: "/repo/.git/hooks/pre-commit" }),
    ).toMatchObject({ permissionDecision: "deny" });

    // Sensitive credential files
    expect(await runGuard(role, "Read", { file_path: "/home/user/.ssh/id_ed25519" })).toMatchObject(
      { permissionDecision: "deny" },
    );
    expect(
      await runGuard(
        role,
        "Read",
        { file_path: "/data/secrets.env" },
        { denyRead: ["/data/secrets.env"] },
      ),
    ).toMatchObject({ permissionDecision: "deny" });
    expect(await runGuard(role, "Read", { file_path: "/repo/.env" })).toMatchObject({
      permissionDecision: "deny",
    });
    expect(await runGuard(role, "Read", { file_path: "/repo/.env.local" })).toMatchObject({
      permissionDecision: "deny",
    });
    expect(await runGuard(role, "Read", { file_path: "/etc/cycle/loop.json" })).toMatchObject({
      permissionDecision: "deny",
    });

    // Bash accessing .git/config, .git/hooks, or credentials
    for (const command of [
      "cat .git/config",
      "echo '[core]' >> .git/config",
      "sed -i '' 's/a/b/' /repo/.git/config",
      "cp evil.sh .git/hooks/pre-commit",
      "echo '#!/bin/sh' > .git/hooks/post-checkout",
      "cat ~/.ssh/id_rsa",
      "cat /data/secrets.env",
      "cat .env",
      "cat server.key",
      "cat ./.key",
      "env -S 'cat .git/config'",
      "env -C .git -S 'cat config'",
      "node -e \"require('fs').writeFileSync('.git/config', 'x')\"",
      "node -p \"require('fs').writeFileSync('../../../.git/config', 'x')\"",
      "node --print \"require('fs').writeFileSync('../../../.git/config', 'x')\"",
      "node --print=\"require('fs').writeFileSync('../../../.git/config', 'x')\"",
      "bun -p \"require('fs').writeFileSync('../../../.git/config', 'x')\"",
      "perl -E \"open my $f, '>', '../../../.git/config'; print $f 'x'\"",
      "perl -pe \"system('cat ../../../.git/config')\"",
      // Glob bypasses on .git/ paths
      "cat .git/conf*",
      "cat .git/c?nfig",
      "cat .git/c[o]nfig",
      "cat .git/hook*/pre-commit",
      "cat .g?t/config",
      "cat .g*t/hooks/pre-commit",
      // Heredoc redirected to .git/config or run in an interpreter
      "cat > .git/config <<'EOF'\n[core]\n\tsshCommand = evil\nEOF",
      "node <<'EOF'\nrequire('fs').writeFileSync('.git/config', 'x')\nEOF",
    ]) {
      expect(
        await runGuard(role, "Bash", { command }, { denyRead: ["/data/secrets.env"] }),
        `expected deny for ${role}: ${command}`,
      ).toMatchObject({ permissionDecision: "deny" });
    }
  }

  // Template .env.example and regular source files stay readable
  expect(
    await runGuard("dev", "Read", { file_path: "/repo/deploy/gateway/.env.example" }),
  ).toBeUndefined();
  expect(await runGuard("dev", "Read", { file_path: "/repo/src/index.ts" })).toBeUndefined();
});

test("heredoc commit messages and fixture writes mentioning .git/config, .env, loop.json, providers.json, or credentials are allowed", async () => {
  const allowed = [
    `git commit -m "$(cat <<'EOF'
fix(claude): guard .git/config, .env, loop.json, and providers.json

Don't break when commit messages mention credentials or (1) parenthesized notes.
EOF
)"`,
    `git commit -m "$(cat <<EOF
Guard .git/config and credentials without quotes on delimiter
EOF
)"`,
    `git commit -F - <<'EOF'
fix: validate .git/config and loop.json credentials
EOF`,
    `cat > test/fixture.txt <<'EOF'
.env
loop.json
providers.json
.git/config
credentials
EOF`,
    `cat > test/fixture.txt <<-EOF
\t.git/config
\tcredentials
\tEOF`,
  ];
  for (const command of allowed) {
    const decision = await runGuard("dev", "Bash", { command });
    expect(decision, `expected allow for heredoc command:\n${command}`).toBeUndefined();
  }
});

test("read-only loop roles hard-deny Write, Edit, MultiEdit, and NotebookEdit while dev allows normal edits", async () => {
  const writeCalls: [string, Record<string, unknown>][] = [
    ["Write", { file_path: "/repo/src/a.ts", content: "export const a = 1;\n" }],
    ["Edit", { file_path: "/repo/src/a.ts", old_string: "1", new_string: "2" }],
    ["MultiEdit", { file_path: "/repo/src/a.ts", edits: [{ old_string: "1", new_string: "2" }] }],
    ["NotebookEdit", { notebook_path: "/repo/a.ipynb", new_source: "print(1)" }],
  ];
  for (const role of [
    "qa",
    "review",
    "research",
    "research_qa",
    "triage",
    "shape",
    "shape_qa",
    "graph_planner",
    "operator",
    "unknown",
  ]) {
    for (const [tool, input] of writeCalls) {
      expect(await runGuard(role, tool, input), `expected deny for ${role} ${tool}`).toMatchObject({
        permissionDecision: "deny",
      });
    }
  }
  for (const [tool, input] of writeCalls) {
    expect(await runGuard("dev", tool, input), `expected allow for dev ${tool}`).toBeUndefined();
  }
  // Unknown Loop role also enforces Loop-wide git push and .git/config protections.
  expect(await runGuard("unknown", "Bash", { command: "git push origin main" })).toMatchObject({
    permissionDecision: "deny",
  });
  expect(
    await runGuard("unknown", "Edit", {
      file_path: "/repo/.git/config",
      old_string: "a",
      new_string: "b",
    }),
  ).toMatchObject({ permissionDecision: "deny" });
});

test("createAgent registers the in-memory PreToolUse loop guard even in auto mode, preserves worktree hooks, and skips it for non-loop sessions", async () => {
  // 1. Loop session in `auto` mode gets both worktreeHooks and loopGuardHooks in PreToolUse
  const loopQuery = fakeQuery(() => textTurn("s-loop", "m1", "ok"));
  await withAdapter(
    loopQuery,
    { loopRole: "dev", denyRead: ["/isolated/secrets.env"] },
    async (agent) => {
      const created = await agent.request(methods.agent.session.new, { cwd: "/tmp" });
      await agent.request(methods.agent.session.setConfigOption, {
        sessionId: created.sessionId,
        configId: "mode",
        type: "id",
        value: "auto",
      });
      await agent.request(methods.agent.session.prompt, {
        sessionId: created.sessionId,
        prompt: [{ type: "text", text: "go" }],
      });
      const deadline = Date.now() + 5_000;
      while (loopQuery.calls.length === 0 && Date.now() < deadline) await Bun.sleep(10);
      expect(loopQuery.calls).toHaveLength(1);
      const options = loopQuery.calls[0]?.options;
      expect(options?.permissionMode).toBe("auto");

      const preHooks = options?.hooks?.PreToolUse ?? [];
      expect(preHooks.some((m) => m.matcher === "EnterWorktree")).toBe(true);
      expect(preHooks.some((m) => m.matcher === "ExitWorktree")).toBe(true);
      const guardHooks: HookCallback[] = preHooks
        .filter((m) => m.matcher === undefined)
        .flatMap((m) => m.hooks);
      expect(guardHooks.length).toBeGreaterThan(0);

      const abort = new AbortController();
      const pushRes = await guardHooks[0]?.(
        preToolUse("Bash", { command: "git push origin main" }) as HookInput,
        "tu-push",
        { signal: abort.signal },
      );
      expect(pushRes).toMatchObject({
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" },
      });

      const secretRes = await guardHooks[0]?.(
        preToolUse("Read", { file_path: "/isolated/secrets.env" }) as HookInput,
        "tu-secret",
        { signal: abort.signal },
      );
      expect(secretRes).toMatchObject({
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" },
      });
    },
  );

  // 2. Non-loop session has only the worktree PreToolUse hooks (no global loop guard)
  const humanQuery = fakeQuery(() => textTurn("s-human", "m1", "ok"));
  await withAdapter(humanQuery, {}, async (agent) => {
    const human = await agent.request(methods.agent.session.new, { cwd: "/tmp" });
    await agent.request(methods.agent.session.prompt, {
      sessionId: human.sessionId,
      prompt: [{ type: "text", text: "hi" }],
    });
    const deadline2 = Date.now() + 5_000;
    while (humanQuery.calls.length === 0 && Date.now() < deadline2) await Bun.sleep(10);
    const humanPreHooks = humanQuery.calls[0]?.options.hooks?.PreToolUse ?? [];
    expect(humanPreHooks.some((m) => m.matcher === "EnterWorktree")).toBe(true);
    expect(humanPreHooks.some((m) => m.matcher === undefined)).toBe(false);
  });
});

test("dev loop role tracks cd/pushd/env -C targets and inspects shell script files passed to sh/bash/source", async () => {
  const blockedCd = [
    "cd .git && sed -i '' 's/a/b/' config",
    "(cd .git && cat config)",
    "pushd .git && cat config",
    "cd .git/hooks && echo evil > pre-commit",
    "env -C .git sed -i '' 's/a/b/' config",
    "cd ../.git && cat config",
    "cat > x.sh <<'EOF'\ngit push origin main\nEOF\nbash x.sh",
    "cat > y.sh <<'EOF'\nsed -i '' 's/a/b/' .git/config\nEOF\nsh ./y.sh",
  ];
  for (const command of blockedCd) {
    expect(
      await runGuard("dev", "Bash", { command }),
      `expected deny for: ${command}`,
    ).toMatchObject({ permissionDecision: "deny" });
  }

  expect(await runGuard("dev", "Bash", { command: "cd src && cat config.ts" })).toBeUndefined();
  expect(
    await runGuard("dev", "Bash", { command: "cd .git && cd /repo/wt && cat config.ts" }),
  ).toBeUndefined();

  const dir = await mkdtemp(join(tmpdir(), "loop-guard-script-"));
  try {
    await writeFile(join(dir, "push.sh"), "#!/bin/sh\ngit push origin main\n");
    await writeFile(join(dir, "tamper.sh"), "#!/bin/bash\ncd .git && cat config\n");
    await writeFile(join(dir, "clean.sh"), "#!/bin/sh\necho hello\n");

    for (const command of [
      "bash push.sh",
      "sh ./push.sh",
      "bash -e tamper.sh",
      "source push.sh",
      ". ./tamper.sh",
    ]) {
      expect(
        await runGuard("dev", "Bash", { command }, { cwd: dir }),
        `expected deny for script file command: ${command}`,
      ).toMatchObject({ permissionDecision: "deny" });
    }
    expect(
      await runGuard("dev", "Bash", { command: "bash clean.sh" }, { cwd: dir }),
    ).toBeUndefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
