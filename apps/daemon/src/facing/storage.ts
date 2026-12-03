import { storageClean, storageRead } from "@cycle/protocol";
import { cleanStorage, readStorage } from "../storage.ts";
import { type Core, cycleOn } from "./core.ts";

export const registerStorage = (app: Parameters<typeof cycleOn>[0], core: Core): void => {
  const cycle = cycleOn(app, core.log);
  cycle(storageRead, async () => ({ agents: await readStorage(core.agentHomes(), core.dataDir) }));
  const busy = (agent: string): boolean =>
    [...core.sessions.values()].some(
      (s) =>
        s.entry.agent === agent &&
        !s.closed &&
        (s.preparing > 0 ||
          s.starting !== undefined ||
          s.entry.turnOpen === true ||
          s.status() === "running" ||
          s.status() === "requires_action" ||
          s.pending.size > 0 ||
          s.backgroundCount() > 0),
    );
  cycle(storageClean, async (params) => {
    if (busy(params.agent))
      return {
        cleaned: false as const,
        problem: "busy" as const,
        message: "A session of this agent is working. Clean up when it has finished.",
      };
    return cleanStorage(
      core.agentHomes(),
      core.dataDir,
      params.agent,
      () => busy(params.agent),
      core.cacheRemovals,
    );
  });
};
