import { dirname, join } from "node:path";

export function vendorDirectory(): string {
  const pkg = Bun.resolveSync("@openai/codex/package.json", import.meta.dir);
  const platform = Bun.resolveSync(
    `@openai/codex-${process.platform}-${process.arch}/package.json`,
    dirname(pkg),
  );
  return join(
    dirname(platform),
    "vendor",
    `${process.arch === "arm64" ? "aarch64" : "x86_64"}-${process.platform === "darwin" ? "apple-darwin" : "unknown-linux-musl"}`,
  );
}
export const nativeBinary = () => join(vendorDirectory(), "bin", "codex");
