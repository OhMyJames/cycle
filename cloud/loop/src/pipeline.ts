import { Engine } from "./engine/engine.ts";
import type { Deps } from "./engine/flow.ts";
import { devFlow } from "./flows/dev/index.ts";
import { PrFlow } from "./flows/pr/index.ts";
import { designFlow, ResearchFlow } from "./flows/research/index.ts";
import { todoIntake } from "./flows/ticket.ts";
import { PlanFlow } from "./operator/plan/index.ts";
import { projectPrompt } from "./preflight.ts";

export type { Deps, StepResult } from "./engine/flow.ts";

const withProjectPrompts = (deps: Deps): Deps => {
  const v = deps.config.verification;
  const s = deps.sessions;
  if (!v) return deps;
  const sessions: Deps["sessions"] = {
    create: (input) => s.create(input),
    turn: (id, prompt, ctx) => s.turn(id, projectPrompt(prompt, v), ctx),
    ...(s.cancel ? { cancel: (id: string) => s.cancel?.(id) ?? Promise.resolve(false) } : {}),
    ...(s.delete ? { delete: (id: string) => s.delete?.(id) ?? Promise.resolve() } : {}),
    ...(s.updatePending
      ? { updatePending: () => s.updatePending?.() ?? Promise.resolve(null) }
      : {}),
  };
  return { ...deps, sessions };
};

export class Pipeline extends Engine {
  constructor(deps: Deps) {
    super(withProjectPrompts(deps), (h) => ({
      flows: { dev: devFlow(h), research: new ResearchFlow(h), design: designFlow(h) },
      todo: todoIntake(h),
      plan: new PlanFlow(h),
      pr: new PrFlow(h),
    }));
  }
}
