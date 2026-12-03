import { z } from "zod";

export type Split<S extends string, A extends string = never> = S extends `${infer H} ${infer T}`
  ? Split<T, A | H>
  : A | S;

export const words = <K extends string>(keys: K) => keys.split(" ") as [Split<K>, ...Split<K>[]];
export const zEnum = <K extends string>(keys: K) => z.enum(words(keys));
export const fields = <K extends string, T extends z.ZodType>(keys: K, schema: T) =>
  Object.fromEntries(keys.split(" ").map((k) => [k, schema])) as { [P in Split<K>]: T };
