type PackagedReadyResult = { ok: true } | { ok: false; reason: string };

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
