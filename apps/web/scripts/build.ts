import { cp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const dist = join(root, "dist");
await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });

const result = await Bun.build({
  entrypoints: [join(root, "src/main.tsx")],
  outdir: dist,
  target: "browser",
  format: "esm",
  splitting: true,
  naming: {
    entry: "web.js",
    chunk: "assets/[name]-[hash].js",
    asset: "assets/[name]-[hash].[ext]",
  },
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

await cp(join(root, "src/index.html"), join(dist, "index.html"));

const css = Bun.spawn(
  ["bun", join(root, "../../packages/ui/scripts/build-css.ts"), join(dist, "app.css")],
  { stdout: "inherit", stderr: "inherit" },
);
if ((await css.exited) !== 0) process.exit(1);

console.log("built", dist);
