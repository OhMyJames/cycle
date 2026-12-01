import { expect, test } from "bun:test";
import type { LinkHandlers } from "../src/agent-link.ts";
import { AgentStandby } from "../src/agent-standby.ts";
import { silentLogger } from "../src/logger.ts";
import { fakeAgent } from "./fake-agent.ts";

const handlers: LinkHandlers = {
  update: () => {},
  permission: async () => ({ outcome: { outcome: "cancelled" } }),
  elicitation: async () => ({ action: "cancel" }),
  worktree: async () => ({}),
  closed: () => {},
};

// Each launch has already entered the adapter when invalidated. Make the three completions
// arrive in every order, both with a session waiting for the last one and across daemon shutdown.
for (const order of ["012", "021", "102", "120", "201", "210"]) {
  for (const shutdown of [false, true]) {
    test(`standby ownership survives completion order ${order}, shutdown=${shutdown}`, async () => {
      const pool = new AgentStandby(60_000, silentLogger);
      const { definition } = fakeAgent();
      const slots = Array.from({ length: 3 }, () => ({
        entered: Promise.withResolvers<void>(),
        finish: Promise.withResolvers<void>(),
        kills: 0,
      }));
      const starts: Promise<void>[] = [];
      for (const [index, slot] of slots.entries()) {
        starts.push(
          pool.prewarm({
            ...definition,
            standby: true,
            launch: async () => {
              slot.entered.resolve();
              await slot.finish.promise;
              return {
                ...(await definition.launch()),
                kill: () => {
                  slot.kills++;
                },
              };
            },
          }),
        );
        await slot.entered.promise;
        if (index < 2) {
          const waiting = pool.take(definition.id, handlers);
          pool.invalidate(definition.id);
          expect(await waiting).toBeUndefined();
        }
      }
      const waiting = [pool.take(definition.id, handlers), pool.take(definition.id, handlers)];
      if (shutdown) pool.clear();
      for (const i of [...order].map(Number)) {
        const slot = slots[i];
        if (!slot) throw new Error(`invalid launch index ${i}`);
        slot.finish.resolve();
        await starts[i];
      }
      const links = (await Promise.all(waiting)).filter((link) => link !== undefined);
      expect(links).toHaveLength(shutdown ? 0 : 1);
      pool.clear();
      expect(slots.map((slot) => slot.kills)).toEqual([1, 1, shutdown ? 1 : 0]);
      for (const link of links) link.kill();
      expect(slots.map((slot) => slot.kills)).toEqual([1, 1, 1]);
    });
  }
}

test("invalidation during the availability probe prevents the launch entirely", async () => {
  const { definition, log } = fakeAgent();
  const pool = new AgentStandby(60_000, silentLogger);
  const probe = Promise.withResolvers<boolean>();
  const starting = pool.prewarm({ ...definition, standby: true, available: () => probe.promise });
  pool.invalidate(definition.id);
  probe.resolve(true);
  await starting;
  expect(log.launchRequests).toBe(0);
});
