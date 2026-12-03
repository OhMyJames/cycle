import { dirname } from "node:path";

export const sdkBundledClaude = (): string | undefined => {
  try {
    const sdk = dirname(
      Bun.resolveSync("@anthropic-ai/claude-agent-sdk/package.json", import.meta.dir),
    );
    const { platform, arch } = process;
    const report = process.report?.getReport?.() as
      | { header?: { glibcVersionRuntime?: string } }
      | undefined;
    const musl = platform === "linux" && report?.header?.glibcVersionRuntime === undefined;
    const names =
      platform === "linux"
        ? musl
          ? [`linux-${arch}-musl`, `linux-${arch}`]
          : [`linux-${arch}`, `linux-${arch}-musl`]
        : [`${platform}-${arch}`];
    const ext = platform === "win32" ? ".exe" : "";
    for (const name of names) {
      try {
        return Bun.resolveSync(`@anthropic-ai/claude-agent-sdk-${name}/claude${ext}`, sdk);
      } catch {}
    }
  } catch {}
  return undefined;
};
