import { expect, test } from "bun:test";
import { packagedReady } from "./integration/packaged-ready.ts";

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
