// The Loop's RPC answered in process, the way `cloud/gateway` calls it: the message goes through JSON both ways, as
// it would over HTTP. The standalone Loop and its unix socket are gone (CYC-610).

import { type LoopApi, LoopApiHandler } from "../src/api.ts";
import type { Config } from "../src/config.ts";
import type { StateDirOf } from "../src/runs.ts";
import { answerLoopMessage } from "../src/server.ts";

export type Reply = {
  result?: unknown;
  error?: { code: number; message: string; data?: { reason?: string } };
};

export const rpc = async (
  config: Config,
  method: string,
  params?: unknown,
  stateDirOf: StateDirOf = () => undefined,
  api?: LoopApi,
): Promise<Reply> =>
  JSON.parse(
    JSON.stringify(
      await answerLoopMessage(
        config,
        {
          id: 1,
          method,
          params: params === undefined ? undefined : JSON.parse(JSON.stringify(params)),
        },
        stateDirOf,
        api === undefined ? undefined : new LoopApiHandler(api),
        api,
      ),
    ),
  ) as Reply;
