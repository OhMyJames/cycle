// `import-loop-db`: the offline command that brings a standalone Loop's history into this gateway's `loop.db` as one
// Project (CYC-616). It lives in the gateway, not in `cloud/loop`, because the gateway image ships only the gateway's
// bundle: `docker compose run --rm cycle-gateway import-loop-db ...` is the one way to run code against the volume.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { importProjectDb, ProjectImportRefused } from "@cycle/loop";
import { PROJECT_KEY_PATTERN } from "./loop-control.ts";
import { SqliteGatewayStore } from "./store/sqlite.ts";

export const IMPORT_COMMAND = "import-loop-db";

const USAGE = `usage: ${IMPORT_COMMAND} <old loop.db> <project key> [<target loop directory>]
  Imports the history of a standalone Loop as one Project into <target>/loop.db
  (default: $CYCLE_GATEWAY_DATA_DIR/loop). Stop the gateway first. Run it before create_project.`;

/** Runs the command; returns the exit code. Writes the outcome to `out`, failures to `err`. */
export const runImportLoopDb = (
  args: string[],
  env: Record<string, string | undefined>,
  out: (line: string) => void,
  err: (line: string) => void,
): number => {
  const [source, key, target, ...rest] = args;
  if (source === undefined || key === undefined || rest.length > 0) {
    err(USAGE);
    return 2;
  }
  const dataDir = env.CYCLE_GATEWAY_DATA_DIR?.trim();
  const loopDir = target ?? (dataDir ? join(dataDir, "loop") : undefined);
  if (loopDir === undefined) {
    err(`no target: give <target loop directory> or set CYCLE_GATEWAY_DATA_DIR\n${USAGE}`);
    return 2;
  }
  if (!PROJECT_KEY_PATTERN.test(key)) {
    err(
      `"${key}" is not a Project key: use the key create_project will be given, such as infra.CYC`,
    );
    return 2;
  }
  // Once the Project exists the Loop works on it at start, so its history has to be in place first.
  const gatewayDb = dataDir ? join(dataDir, "gateway.db") : undefined;
  if (target === undefined && gatewayDb !== undefined && existsSync(gatewayDb)) {
    const store = new SqliteGatewayStore(gatewayDb);
    try {
      if (store.getProject(key) !== null) {
        err(
          `refused: the Project ${key} already exists, so the Loop may have started on it. Import before create_project (delete_project first if it has done nothing yet).`,
        );
        return 1;
      }
    } finally {
      store.close();
    }
  }
  try {
    const result = importProjectDb({ source, projectKey: key, loopDir });
    out(`imported ${source} as ${key} into ${join(loopDir, "loop.db")}`);
    for (const [table, n] of Object.entries(result.counts)) out(`  ${table}: ${n}`);
    if (result.detached.length > 0)
      out(
        `blocked runs let go of the old machine's worktree and sessions (put back, they are claimed again): ${result.detached.join(", ")}`,
      );
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    err(error instanceof ProjectImportRefused ? `refused: ${message}` : `failed: ${message}`);
    return 1;
  }
};
