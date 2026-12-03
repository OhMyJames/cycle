import type { z } from "zod";

export type CycleMethod<P extends z.ZodType = z.ZodType, R extends z.ZodType = z.ZodType> = {
  readonly name: `_cycle/${string}`;
  readonly params: P;
  readonly result: R;
};

export const cycleMethod = <P extends z.ZodType, R extends z.ZodType>(
  name: `_cycle/${string}`,
  params: P,
  result: R,
): CycleMethod<P, R> => ({ name, params, result });

export type ParamsOf<M extends CycleMethod> = z.input<M["params"]>;
export type ResultOf<M extends CycleMethod> = z.input<M["result"]>;
