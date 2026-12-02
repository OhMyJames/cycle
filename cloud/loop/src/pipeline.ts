import { Engine } from "./engine/engine.ts";
import type { Deps } from "./engine/flow.ts";
import { devFlow } from "./flows/dev/index.ts";
import { PrFlow } from "./flows/pr/index.ts";
import { designFlow, ResearchFlow } from "./flows/research/index.ts";
import { todoIntake } from "./flows/ticket.ts";
import { PlanFlow } from "./operator/plan/index.ts";

export type { Deps, StepResult } from "./engine/flow.ts";
export class Pipeline extends Engine {
  constructor(deps: Deps) {
    super(deps, (h) => ({
      flows: { dev: devFlow(h), research: new ResearchFlow(h), design: designFlow(h) },
      todo: todoIntake(h),
      plan: new PlanFlow(h),
      pr: new PrFlow(h),
    }));
  }
}
