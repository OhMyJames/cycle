import { describe, expect, test } from "bun:test";
import {
  assertNoReplayFrom,
  gitPatchFromTexts,
  mcpToolTitle,
  outputHead,
  outputTail,
  PlanUsageNotifier,
  readAdapterConfig,
  retryNotice,
} from "../src/adapter.ts";

describe("@cycle/harness/adapter", () => {
  test("readAdapterConfig validates explicit env", () => {
    expect(() => readAdapterConfig(undefined)).toThrow("CYCLE_ADAPTER_CONFIG is not set");
    expect(() => readAdapterConfig("{}")).toThrow("explicit environment");
    expect(readAdapterConfig('{"env":{"PATH":"/bin"}}')).toEqual({ env: { PATH: "/bin" } });
  });

  test("assertNoReplayFrom allows undefined/null and rejects replay cursors", () => {
    expect(() => assertNoReplayFrom(undefined)).not.toThrow();
    expect(() => assertNoReplayFrom(null)).not.toThrow();
    expect(() => assertNoReplayFrom({ type: "start" })).toThrow("does not replay history");
  });

  test("outputHead and outputTail never split surrogate pairs", () => {
    const emoji = "a😀b";
    expect(outputHead(emoji, 2)).toBe("a\n… 2 more characters not shown");
    expect(outputTail(emoji, 2)).toBe("… 2 earlier characters not shown\nb");
  });

  test("gitPatchFromTexts builds unified diffs and respects maxPatchBytes", () => {
    const added = gitPatchFromTexts("src/a.ts", null, "const x = 1;\n");
    expect(added.created).toBe(true);
    expect(added.additions).toBe(1);
    expect(added.block.patch?.text).toContain("+const x = 1;");

    const huge = gitPatchFromTexts("src/a.ts", "old\n", "new\n", 5);
    expect(huge.block.patch).toBeNull();
  });

  test("mcpToolTitle matches configured server names longest-first", () => {
    expect(mcpToolTitle("mcp__plugin_foo_bar__run_tool", ["plugin:foo", "plugin:foo:bar"])).toBe(
      "plugin:foo:bar · run_tool",
    );
    expect(mcpToolTitle("Bash")).toBeUndefined();
  });

  test("PlanUsageNotifier deduplicates windows and rolls back on failure", async () => {
    const notifier = new PlanUsageNotifier();
    const seen: unknown[] = [];
    const windows = [{ kind: "five_hour", utilization: 0.2, resetsAt: 1_000 }];
    await notifier.emit(windows, () => {
      throw new Error("dropped");
    });
    await notifier.emit(windows, (u) => {
      seen.push(u);
    });
    await notifier.emit(windows, (u) => {
      seen.push(u);
    });
    expect(seen).toHaveLength(1);
  });

  test("retryNotice attaches cycle/retry metadata", () => {
    expect(retryNotice({ attempt: 2, maxRetries: 5, delayMs: 1000, status: 529 })).toMatchObject({
      sessionUpdate: "notice",
      severity: "info",
      title: "Retrying the request (attempt 2 of 5)",
      _meta: { "cycle/retry": { attempt: 2, maxRetries: 5, delayMs: 1000, status: 529 } },
    });
  });
});
