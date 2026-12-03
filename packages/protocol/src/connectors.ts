import { z } from "zod";
import { cycleMethod } from "./method.ts";
import { DoneSchema } from "./methods.ts";

export const ConnectorNameSchema = z.string().regex(/^[a-z0-9_-]{1,32}$/);

const SecretName = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);

export const ConnectorTransportSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("http"), url: z.string().min(1).max(2048) }),
  z.object({
    type: z.literal("stdio"),
    command: z.string().min(1).max(4096),
    args: z.array(z.string().max(4096)).max(64),
    cwd: z.string().min(1).max(4096).optional(),
  }),
]);
export type ConnectorTransport = z.infer<typeof ConnectorTransportSchema>;

export const ConnectorAuthSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("none") }),
  z.object({
    type: z.literal("oauth"),
    clientId: z.string().min(1).max(512).optional(),
    scopes: z.array(z.string().min(1).max(256)).max(32).optional(),
  }),
]);
export type ConnectorAuth = z.infer<typeof ConnectorAuthSchema>;

export const ConnectorErrorReasonSchema = z.enum([
  "unreachable",
  "auth_failed",
  "spawn_failed",
  "protocol",
]);
export type ConnectorErrorReason = z.infer<typeof ConnectorErrorReasonSchema>;

export const ConnectorStatusSchema = z.object({
  state: z.enum(["ready", "needs_auth", "disabled", "error"]),
  reason: ConnectorErrorReasonSchema.optional(),
});
export type ConnectorStatus = z.infer<typeof ConnectorStatusSchema>;

export const ConnectorOriginSchema = z.object({
  type: z.literal("plugin"),
  agentId: z.string(),
  pluginId: z.string(),
  pluginName: z.string().optional(),
  server: z.string(),
});
export type ConnectorOrigin = z.infer<typeof ConnectorOriginSchema>;

export const ConnectorSchema = z.object({
  id: z.string(),
  name: ConnectorNameSchema,
  enabled: z.boolean(),
  transport: ConnectorTransportSchema,
  auth: ConnectorAuthSchema,
  secrets: z.object({ headers: z.array(z.string()), env: z.array(z.string()) }),
  authorized: z.boolean(),
  status: ConnectorStatusSchema,
  origin: ConnectorOriginSchema.optional(),
  requires: z.array(z.string()).optional(),
});
export type Connector = z.infer<typeof ConnectorSchema>;

export const ConnectorSecretsSchema = z.object({
  headers: z.record(SecretName, z.string().max(8192).nullable()).optional(),
  env: z.record(SecretName, z.string().max(8192).nullable()).optional(),
});
export type ConnectorSecrets = z.infer<typeof ConnectorSecretsSchema>;

const ConnectorId = z.string().min(1).max(64);

export const connectorsList = cycleMethod(
  "_cycle/connectors/list",
  z.object({}),
  z.object({ connectors: z.array(ConnectorSchema) }),
);

export const connectorsAdd = cycleMethod(
  "_cycle/connectors/add",
  z.object({
    name: ConnectorNameSchema,
    enabled: z.boolean().optional(),
    transport: ConnectorTransportSchema,
    auth: ConnectorAuthSchema,
    secrets: ConnectorSecretsSchema.optional(),
  }),
  z.object({ connector: ConnectorSchema }),
);

export const connectorsUpdate = cycleMethod(
  "_cycle/connectors/update",
  z.object({
    id: ConnectorId,
    name: ConnectorNameSchema.optional(),
    enabled: z.boolean().optional(),
    transport: ConnectorTransportSchema.optional(),
    auth: ConnectorAuthSchema.optional(),
    secrets: ConnectorSecretsSchema.optional(),
  }),
  z.object({ connector: ConnectorSchema }),
);

export const connectorsRemove = cycleMethod(
  "_cycle/connectors/remove",
  z.object({ id: ConnectorId }),
  DoneSchema,
);

export const connectorsAuthStart = cycleMethod(
  "_cycle/connectors/auth/start",
  z.object({ id: ConnectorId, redirectUri: z.string().min(1).max(2048) }),
  z.object({ flowId: z.string(), authorizationUrl: z.string() }),
);

export const connectorsAuthFinish = cycleMethod(
  "_cycle/connectors/auth/finish",
  z.object({
    flowId: z.string().min(1).max(64),
    code: z.string().min(1).max(4096).optional(),
    state: z.string().min(1).max(512).optional(),
    error: z.string().min(1).max(256).optional(),
  }),
  z.object({ connector: ConnectorSchema }),
);

export const connectorsAuthClear = cycleMethod(
  "_cycle/connectors/auth/clear",
  z.object({ id: ConnectorId }),
  z.object({ connector: ConnectorSchema }),
);

export const CONNECTORS_CHANGED = "_cycle/connectors_changed";
