import type { AgentDefinition } from "@cycle/harness";
import { AgentLink, type LinkHandlers } from "./agent-link.ts";
import { errorText, type Logger } from "./logger.ts";

type Slot = {
  ready: ReturnType<typeof Promise.withResolvers<void>>;
  link?: AgentLink;
  timer?: ReturnType<typeof setTimeout>;
};

/** Owns links from prewarm until a session takes them. A slot identifies one launch across awaits. */
export class AgentStandby {
  readonly #slots = new Map<string, Slot>();
  constructor(
    private readonly ttl: number,
    private readonly log: Logger,
  ) {}

  async prewarm(definition: AgentDefinition): Promise<void> {
    if (!definition.standby) return;
    const id = definition.id;
    const current = this.#slots.get(id);
    if (current) {
      current.timer?.refresh();
      return current.ready.promise;
    }
    const slot: Slot = { ready: Promise.withResolvers<void>() };
    this.#slots.set(id, slot);
    try {
      if (!((await definition.available?.()) ?? true) || this.#slots.get(id) !== slot) return;
      const link = await AgentLink.connect(definition, {
        update: () => {},
        permission: async () => ({ outcome: { outcome: "cancelled" } }),
        elicitation: async () => ({ action: "cancel" }),
        worktree: async () => ({}),
        closed: () => this.#release(id, slot),
      });
      if (this.#slots.get(id) !== slot) return link.kill();
      slot.link = link;
      slot.timer = setTimeout(() => {
        if (this.#slots.get(id) !== slot) return;
        this.log.info("agent_standby_expired", { agent: id });
        this.invalidate(id);
      }, this.ttl);
      slot.timer.unref();
      this.log.info("agent_standby_ready", { agent: id });
    } catch (error) {
      this.log.warn("agent_standby_failed", { agent: id, error: errorText(error) });
    } finally {
      if (!slot.link) this.#release(id, slot);
      slot.ready.resolve();
    }
  }

  async take(id: string, handlers: LinkHandlers): Promise<AgentLink | undefined> {
    const slot = this.#slots.get(id);
    if (!slot) return;
    await slot.ready.promise;
    const link = this.#release(id, slot);
    if (link) {
      link.adopt(handlers);
      this.log.info("agent_standby_taken", { agent: id });
    }
    return link;
  }

  invalidate(id: string): void {
    const slot = this.#slots.get(id);
    if (slot) this.#release(id, slot)?.kill();
  }

  clear(): void {
    for (const id of this.#slots.keys()) this.invalidate(id);
  }

  #release(id: string, slot: Slot): AgentLink | undefined {
    if (this.#slots.get(id) !== slot) return;
    this.#slots.delete(id);
    clearTimeout(slot.timer);
    slot.ready.resolve();
    return slot.link;
  }
}
