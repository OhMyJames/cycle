export type PackagedReadyResult = { ok: true } | { ok: false; reason: string };

export type PackagedRunDecision =
  | { action: "run" }
  | { action: "skip"; reason: string }
  | { action: "fail"; reason: string };

type PackagedReadyDeps = {
  platform?: NodeJS.Platform | string;
  launchctlManagerName?: () => string;
  hasXvfb?: () => boolean;
};

const defaultLaunchctlManagerName = (): string => {
  const result = Bun.spawnSync(["launchctl", "managername"], {
    stdout: "pipe",
    stderr: "ignore",
  });
  if (result.exitCode !== 0) {
    throw new Error(`launchctl managername exited with code ${result.exitCode}`);
  }
  return result.stdout.toString();
};

const defaultHasXvfb = (): boolean => Bun.which("xvfb-run") !== null;

export const packagedReady = (deps: PackagedReadyDeps = {}): PackagedReadyResult => {
  const platform = deps.platform ?? process.platform;

  if (platform === "darwin") {
    const readManagerName = deps.launchctlManagerName ?? defaultLaunchctlManagerName;
    let managerName = "";
    try {
      managerName = readManagerName().trim();
    } catch {
      managerName = "";
    }
    return managerName === "Aqua"
      ? { ok: true }
      : { ok: false, reason: "没有 macOS 图形会话(Aqua)" };
  }

  if (platform === "linux") {
    const hasXvfb = deps.hasXvfb ?? defaultHasXvfb;
    if (hasXvfb()) {
      return { ok: true };
    }
    return { ok: false, reason: "缺少 xvfb-run" };
  }

  return { ok: false, reason: `不支持的平台: ${platform}` };
};

export const packagedRun = (
  env: Record<string, string | undefined>,
  ready: PackagedReadyResult,
): PackagedRunDecision => {
  if (ready.ok) {
    return { action: "run" };
  }
  const target = env.CYCLE_PACKAGED_APP;
  if (target !== undefined && target !== "") {
    return { action: "fail", reason: `要测打包应用,但${ready.reason}` };
  }
  return { action: "skip", reason: ready.reason };
};
