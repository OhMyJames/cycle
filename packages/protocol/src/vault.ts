import { z } from "zod";
import { VARIABLE_NAME } from "./environment.ts";
import { cycleMethod } from "./method.ts";
import { DoneSchema } from "./methods.ts";

export const VaultKeySchema = z.string().max(128).regex(VARIABLE_NAME);

export const VAULT_VALUE_MAX = 8192;
export const VaultValueSchema = z
  .string()
  .max(VAULT_VALUE_MAX)
  .refine((v) => !/[\n\r\0]/.test(v), "A value is one line");

export const vaultList = cycleMethod(
  "_cycle/vault/list",
  z.object({}),
  z.object({ items: z.array(z.object({ key: z.string() })) }),
);

export const vaultSet = cycleMethod(
  "_cycle/vault/set",
  z.object({ key: VaultKeySchema, value: VaultValueSchema }),
  DoneSchema,
);

export const vaultRemove = cycleMethod(
  "_cycle/vault/remove",
  z.object({ key: VaultKeySchema }),
  DoneSchema,
);
