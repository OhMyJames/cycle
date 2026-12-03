import { existsSync } from "node:fs";
import { join } from "node:path";
import { importProjectDb, ProjectImportRefused } from "@cycle/loop";
import { errMsg } from "./http.ts";
import { PROJECT_KEY_PATTERN } from "./loop-control.ts";
import { SqliteGatewayStore } from "./store/sqlite.ts";

export const IMPORT_COMMAND = "import-loop-db";
const U0 = `usage: ${IMPORT_COMMAND} <old loop.db> <project key> [<target loop directory>]`;
const U1 = "  Imports the history of a standalone Loop as one Project into <target>/loop.db";
const USAGE = `${U0}\n${U1}\n  (default: $CYCLE_GATEWAY_DATA_DIR/loop). Stop the gateway first. Run it before create_project.`;
type Env = Record<string, string | undefined>;
type Log = (line: string) => void;
export const runImportLoopDb = (args: string[], env: Env, out: Log, err: Log): number => {
  const fail = (c: number, m: string) => {
    err(m);
    return c;
  };
  const [source, key, target, ...rest] = args;
  if (!source || !key || rest.length) return fail(2, USAGE);
  const dataDir = env.CYCLE_GATEWAY_DATA_DIR?.trim();
  const loopDir = target ?? (dataDir ? join(dataDir, "loop") : undefined);
  if (!loopDir)
    return fail(
      2,
      `no target: give <target loop directory> or set CYCLE_GATEWAY_DATA_DIR\n${USAGE}`,
    );
  if (!PROJECT_KEY_PATTERN.test(key)) {
    const m = `"${key}" is not a Project key: use the key create_project will be given, such as infra.CYC`;
    return fail(2, m);
  }
  const gwDb = dataDir ? join(dataDir, "gateway.db") : undefined;
  if (gwDb && existsSync(gwDb)) {
    const store = new SqliteGatewayStore(gwDb);
    try {
      if (store.getProject(key)) {
        const m = `refused: the Project ${key} already exists, so the Loop may have started on it. Import before create_project (delete_project first if it has done nothing yet).`;
        return fail(1, m);
      }
    } finally {
      store.close();
    }
  }
  try {
    const r = importProjectDb({ source, projectKey: key, loopDir });
    out(`imported ${source} as ${key} into ${join(loopDir, "loop.db")}`);
    for (const [t, n] of Object.entries(r.counts)) out(`  ${t}: ${n}`);
    const detMsg = `blocked runs let go of the old machine's worktree and sessions (put back, they are claimed again): ${r.detached.join(", ")}`;
    if (r.detached.length) out(detMsg);
    return 0;
  } catch (e) {
    const m = errMsg(e);
    return fail(1, e instanceof ProjectImportRefused ? `refused: ${m}` : `failed: ${m}`);
  }
};
