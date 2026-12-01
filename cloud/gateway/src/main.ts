import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { IMPORT_COMMAND, runImportLoopDb } from "./import-loop-db.ts";
import { loadOrCreateSigningKey } from "./keys.ts";
import { createGatewayApp, stopServerGracefully } from "./server.ts";
import { SqliteGatewayStore } from "./store/sqlite.ts";

// An offline command instead of the server: nothing below runs.
if (process.argv[2] === IMPORT_COMMAND) {
  process.exit(runImportLoopDb(process.argv.slice(3), process.env, console.log, console.error));
}

const config = loadConfig(process.env);
const key = loadOrCreateSigningKey(config.dataDir);
const store = new SqliteGatewayStore(join(config.dataDir, "gateway.db"));
const app = await createGatewayApp({ config, store, key });
const server = Bun.serve({
  hostname: config.host,
  port: config.port,
  fetch(request, srv) {
    return app.fetch(request, srv);
  },
  websocket: app.websocket,
});
console.log(`cycle gateway listening on ${server.hostname}:${server.port} (${config.baseUrl})`);

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  app.loop.stop();
  await app.executorHub.close();
  await stopServerGracefully(server);
  await app.loop.close();
  store.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
