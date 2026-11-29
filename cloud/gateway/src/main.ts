import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { loadOrCreateSigningKey } from "./keys.ts";
import { createGatewayHandler } from "./server.ts";
import { SqliteGatewayStore } from "./store/sqlite.ts";

const config = loadConfig(process.env);
const key = loadOrCreateSigningKey(config.dataDir);
const store = new SqliteGatewayStore(join(config.dataDir, "gateway.db"));
const server = Bun.serve({
  hostname: config.host,
  port: config.port,
  // Streaming inference responses can pause while a reasoning model thinks; avoid Bun's 10s default cut.
  idleTimeout: 255,
  fetch: createGatewayHandler({ config, store, key }),
});
console.log(`cycle gateway listening on ${server.hostname}:${server.port} (${config.baseUrl})`);

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  await server.stop();
  store.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
