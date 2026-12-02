import { expect, test } from "bun:test";
import { packagedReady, packagedRun } from "./integration/packaged-ready.ts";

const unusedLaunchctl = () => {
  throw new Error("launchctl should not be called");
};

const unusedXvfb = () => {
  throw new Error("xvfb lookup should not be called");
};

test("darwin with Aqua graphical session is ready", () => {
  expect(
    packagedReady({
      platform: "darwin",
      launchctlManagerName: () => "Aqua\n",
      hasXvfb: unusedXvfb,
    }),
  ).toEqual({ ok: true });
});

test("darwin with Background session is not ready", () => {
  const result = packagedReady({
    platform: "darwin",
    launchctlManagerName: () => "Background\n",
    hasXvfb: unusedXvfb,
  });
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.reason).toContain("没有 macOS 图形会话(Aqua)");
  }
});

test("darwin with LoginWindow session is not ready", () => {
  const result = packagedReady({
    platform: "darwin",
    launchctlManagerName: () => "LoginWindow\n",
    hasXvfb: unusedXvfb,
  });
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.reason).toContain("没有 macOS 图形会话(Aqua)");
  }
});

test("darwin with empty launchctl output is not ready", () => {
  const result = packagedReady({
    platform: "darwin",
    launchctlManagerName: () => "   \n",
    hasXvfb: unusedXvfb,
  });
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.reason).toContain("没有 macOS 图形会话(Aqua)");
  }
});

test("darwin when launchctl fails is not ready", () => {
  const result = packagedReady({
    platform: "darwin",
    launchctlManagerName: () => {
      throw new Error("launchctl failed");
    },
    hasXvfb: unusedXvfb,
  });
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.reason).toContain("没有 macOS 图形会话(Aqua)");
  }
});

test("linux with xvfb-run available is ready", () => {
  expect(
    packagedReady({
      platform: "linux",
      launchctlManagerName: unusedLaunchctl,
      hasXvfb: () => true,
    }),
  ).toEqual({ ok: true });
});

test("linux without xvfb-run is not ready", () => {
  const result = packagedReady({
    platform: "linux",
    launchctlManagerName: unusedLaunchctl,
    hasXvfb: () => false,
  });
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.reason).toContain("xvfb-run");
  }
});

test("other platforms are not ready", () => {
  const result = packagedReady({
    platform: "win32",
    launchctlManagerName: unusedLaunchctl,
    hasXvfb: unusedXvfb,
  });
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.reason.length).toBeGreaterThan(0);
  }
});

test("packagedRun fails with reason on darwin without Aqua when CYCLE_PACKAGED_APP is set", () => {
  const ready = packagedReady({
    platform: "darwin",
    launchctlManagerName: () => "Background\n",
    hasXvfb: unusedXvfb,
  });
  const decision = packagedRun({ CYCLE_PACKAGED_APP: "/tmp/Cycle.app" }, ready);
  expect(decision.action).toBe("fail");
  if (decision.action === "fail") {
    expect(decision.reason).toContain("要测打包应用,但没有 macOS 图形会话(Aqua)");
  }
});

test("packagedRun fails with reason on linux without xvfb-run when CYCLE_PACKAGED_APP is set", () => {
  const ready = packagedReady({
    platform: "linux",
    launchctlManagerName: unusedLaunchctl,
    hasXvfb: () => false,
  });
  const decision = packagedRun({ CYCLE_PACKAGED_APP: "/tmp/cycle-linux" }, ready);
  expect(decision.action).toBe("fail");
  if (decision.action === "fail") {
    expect(decision.reason).toContain("缺少 xvfb-run");
  }
});

test("packagedRun fails with reason on unsupported platform when CYCLE_PACKAGED_APP is set", () => {
  const ready = packagedReady({
    platform: "win32",
    launchctlManagerName: unusedLaunchctl,
    hasXvfb: unusedXvfb,
  });
  const decision = packagedRun({ CYCLE_PACKAGED_APP: "C:\\Cycle" }, ready);
  expect(decision.action).toBe("fail");
  if (decision.action === "fail") {
    expect(decision.reason).toContain("不支持的平台: win32");
  }
});

test("packagedRun skips with ready reason when CYCLE_PACKAGED_APP is unset", () => {
  const ready = packagedReady({
    platform: "darwin",
    launchctlManagerName: () => "Background\n",
    hasXvfb: unusedXvfb,
  });
  expect(ready.ok).toBe(false);
  if (!ready.ok) {
    expect(packagedRun({}, ready)).toEqual({ action: "skip", reason: ready.reason });
  }
});

test("packagedRun treats empty CYCLE_PACKAGED_APP as unset", () => {
  const ready = packagedReady({
    platform: "darwin",
    launchctlManagerName: () => "Background\n",
    hasXvfb: unusedXvfb,
  });
  expect(ready.ok).toBe(false);
  if (!ready.ok) {
    expect(packagedRun({ CYCLE_PACKAGED_APP: "" }, ready)).toEqual({
      action: "skip",
      reason: ready.reason,
    });
  }
});

test("packagedRun runs when ready regardless of CYCLE_PACKAGED_APP", () => {
  const ready = { ok: true as const };
  expect(packagedRun({}, ready)).toEqual({ action: "run" });
  expect(packagedRun({ CYCLE_PACKAGED_APP: "" }, ready)).toEqual({ action: "run" });
  expect(packagedRun({ CYCLE_PACKAGED_APP: "/tmp/Cycle.app" }, ready)).toEqual({
    action: "run",
  });
});
