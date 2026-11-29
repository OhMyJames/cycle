import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { loadOrCreateSigningKey } from "./keys.ts";
import { createGatewayHandler, stopServerGracefully } from "./server.ts";
import { SqliteGatewayStore } from "./store/sqlite.ts";

const config = loadConfig(process.env);
const key = loadOrCreateSigningKey(config.dataDir);
const store = new SqliteGatewayStore(join(config.dataDir, "gateway.db"));
const handler = createGatewayHandler({ config, store, key });
const server = Bun.serve({
  hostname: config.host,
  port: config.port,
  fetch(request, srv) {
    return handler(request, srv);
  },
});
console.log(`cycle gateway listening on ${server.hostname}:${server.port} (${config.baseUrl})`);

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  await stopServerGracefully(server);
  store.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
