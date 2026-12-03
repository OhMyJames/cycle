import { z } from "zod";
import { META } from "./meta.ts";
import { cycleMethod as cm } from "./method.ts";
import { PlanUsageSchema } from "./session-state.ts";
import { fields, zEnum } from "./shape.ts";

const [obj, arr, lit] = [z.object, z.array, z.literal];
const [S, B, Int] = [z.string(), z.boolean(), z.number().int()];
const [S1, BO, N0, D] = [S.min(1), B.optional(), Int.nonnegative(), obj({})];
const S1O = S1.optional();

export const AgentBinarySourceSchema = zEnum("builtin configured path missing");
export type AgentBinarySource = z.infer<typeof AgentBinarySourceSchema>;
export const AgentBinaryProblemSchema = zEnum("missing version_too_old probe_failed");
export type AgentBinaryProblem = z.infer<typeof AgentBinaryProblemSchema>;
export const AgentBinaryStatusSchema = obj({
  source: AgentBinarySourceSchema,
  ...fields("path version minVersion", S1O),
  problem: AgentBinaryProblemSchema.optional(),
});
export type AgentBinaryStatus = z.infer<typeof AgentBinaryStatusSchema>;

export const AgentAuthStateSchema = zEnum(
  "binary_unavailable signed_out signing_in signed_in signing_out auth_unknown",
);
export type AgentAuthState = z.infer<typeof AgentAuthStateSchema>;
export const AgentAuthUnknownReasonSchema = zEnum("network_error timeout probe_failed");
export type AgentAuthUnknownReason = z.infer<typeof AgentAuthUnknownReasonSchema>;
export const AgentAuthMethodSchema = zEnum(
  "subscription api_key oauth_token third_party none unknown",
);
export type AgentAuthMethod = z.infer<typeof AgentAuthMethodSchema>;
export const AgentAuthModeSchema = zEnum("browser code device_code");
export type AgentAuthMode = z.infer<typeof AgentAuthModeSchema>;
export const AgentSignInModeSchema = obj({ mode: AgentAuthModeSchema, requiresLocalLoopback: B });
export type AgentSignInMode = z.infer<typeof AgentSignInModeSchema>;

export const AgentAccountInfoSchema = obj({
  ...fields("email organization plan", S1O),
  ...fields("expiresAt tierObservedAt", N0.optional()),
});
export type AgentAccountInfo = z.infer<typeof AgentAccountInfoSchema>;

export const AgentAuthStatusSchema = obj({
  state: AgentAuthStateSchema,
  unknownReason: AgentAuthUnknownReasonSchema.optional(),
  method: AgentAuthMethodSchema,
  viaEnv: S1O,
  account: AgentAccountInfoSchema.optional(),
  signInModes: arr(AgentSignInModeSchema),
  canSignOut: B,
  loginCommand: S1,
}).refine((a) => a.state !== "auth_unknown" || a.unknownReason !== undefined, {
  message: "auth_unknown requires unknownReason",
  path: ["unknownReason"],
});
export type AgentAuthStatus = z.infer<typeof AgentAuthStatusSchema>;

export const AgentRuntimeValueSchema = z.union([B, z.number(), S]);
export type AgentRuntimeValue = z.infer<typeof AgentRuntimeValueSchema>;
export const RuntimeApplyScopeSchema = zEnum(
  "immediate next_session next_idle_restart daemon_restart",
);
export type RuntimeApplyScope = z.infer<typeof RuntimeApplyScopeSchema>;
export const RuntimeEnabledWhenSchema = obj({ key: S1, equals: AgentRuntimeValueSchema });
export type RuntimeEnabledWhen = z.infer<typeof RuntimeEnabledWhenSchema>;
export const RuntimePropertyMetaSchema = obj({
  [META.applyScope]: RuntimeApplyScopeSchema.optional(),
  [META.enabledWhen]: RuntimeEnabledWhenSchema.optional(),
  [META.danger]: BO,
});
export type RuntimePropertyMeta = z.infer<typeof RuntimePropertyMetaSchema>;

const PropCommon = {
  title: S1,
  description: S.optional(),
  _meta: RuntimePropertyMetaSchema.optional(),
};
export const RuntimeBooleanPropertySchema = obj({
  type: lit("boolean"),
  ...PropCommon,
  default: B,
});
export type RuntimeBooleanProperty = z.infer<typeof RuntimeBooleanPropertySchema>;
export const RuntimeIntegerPropertySchema = obj({
  type: lit("integer"),
  ...PropCommon,
  ...fields("minimum maximum default", Int),
  multipleOf: Int.positive().optional(),
}).refine((p) => p.minimum <= p.maximum && p.default >= p.minimum && p.default <= p.maximum, {
  message: "integer runtime property bounds and default must be ordered",
});
export type RuntimeIntegerProperty = z.infer<typeof RuntimeIntegerPropertySchema>;
export const RuntimeStringChoiceSchema = obj({
  const: S,
  title: S1,
  description: S.optional(),
  _meta: obj({ [META.danger]: BO }).optional(),
});
export const RuntimeStringEnumPropertySchema = obj({
  type: lit("string"),
  ...PropCommon,
  oneOf: arr(RuntimeStringChoiceSchema).min(1),
  default: S,
});
export type RuntimeStringEnumProperty = z.infer<typeof RuntimeStringEnumPropertySchema>;
export const RuntimePropertySchema = z.union([
  RuntimeBooleanPropertySchema,
  RuntimeIntegerPropertySchema,
  RuntimeStringEnumPropertySchema,
]);
export type RuntimeProperty = z.infer<typeof RuntimePropertySchema>;

const ValMap = { values: z.record(S, AgentRuntimeValueSchema), overrides: arr(S), revision: N0 };
export const AgentRuntimeSnapshotSchema = obj({
  schemaVersion: lit(1),
  schema: obj({ type: lit("object"), properties: z.record(S, z.unknown()) }),
  ...ValMap,
  fileError: S1O,
});
export type AgentRuntimeSnapshot = z.infer<typeof AgentRuntimeSnapshotSchema>;
export const AgentRuntimePatchValueSchema = z.union([AgentRuntimeValueSchema, z.null()]);
export type AgentRuntimePatchValue = z.infer<typeof AgentRuntimePatchValueSchema>;

export const agentSetupSetRuntime = cm(
  "_cycle/agent_setup/set_runtime",
  obj({ agent: S1, patch: z.record(S, AgentRuntimePatchValueSchema), expectedRevision: N0 }),
  obj(ValMap),
);
export const AGENT_SETUP_CHANGED = "_cycle/agent_setup_changed";
export const AgentSetupChangedSchema = obj({ agent: S1, revision: N0.optional() });
export type AgentSetupChanged = z.infer<typeof AgentSetupChangedSchema>;

export const AgentConfigFileStatusSchema = obj({
  path: S1,
  ...fields("exists stale", B),
  error: S1O,
});
export type AgentConfigFileStatus = z.infer<typeof AgentConfigFileStatusSchema>;
export const AgentEnvironmentDiagnosticsSchema = obj({
  configFile: AgentConfigFileStatusSchema,
  dataDir: S1,
  customDataDir: B,
  ...fields("allowEnv envNames", arr(S)),
});
export type AgentEnvironmentDiagnostics = z.infer<typeof AgentEnvironmentDiagnosticsSchema>;

export const AgentSetupSnapshotSchema = obj({
  ...fields("agent name", S1),
  ...fields("available canRefreshUsage", B),
  binary: AgentBinaryStatusSchema,
  auth: AgentAuthStatusSchema,
  planUsage: PlanUsageSchema.optional(),
  runtime: AgentRuntimeSnapshotSchema,
  environment: AgentEnvironmentDiagnosticsSchema,
});
export type AgentSetupSnapshot = z.infer<typeof AgentSetupSnapshotSchema>;
export const agentSetupRead = cm(
  "_cycle/agent_setup/read",
  obj({ agent: S1, ...fields("refreshUsage forceRefresh", BO) }),
  AgentSetupSnapshotSchema,
);

export const AgentSetupInvalidParamReasonSchema = zEnum(
  "unknown_agent unsupported_mode flow_not_found flow_forbidden flow_consumed flow_not_active revision_conflict",
);
export type AgentSetupInvalidParamReason = z.infer<typeof AgentSetupInvalidParamReasonSchema>;
export const AgentAuthFailureReasonSchema = zEnum(
  "binary_unavailable auth_in_progress parse_failed invalid_code expired cancelled process_failed timeout",
);
export type AgentAuthFailureReason = z.infer<typeof AgentAuthFailureReasonSchema>;

export const AgentAuthStartResultSchema = obj({
  flowId: S1,
  mode: AgentAuthModeSchema,
  expiresAt: N0,
  ...fields("authorizationUrl verificationUrl userCode", S1O),
});
export type AgentAuthStartResult = z.infer<typeof AgentAuthStartResultSchema>;

export const agentAuthStart = cm(
  "_cycle/agent_auth/start",
  obj({ agent: S1, mode: AgentAuthModeSchema.optional() }),
  AgentAuthStartResultSchema,
);
export const agentAuthSubmit = cm(
  "_cycle/agent_auth/submit",
  obj(fields("flowId code", S1)),
  obj({ ok: lit(true) }),
);
export const agentAuthCancel = cm("_cycle/agent_auth/cancel", obj({ flowId: S1 }), D);
export const agentAuthLogout = cm("_cycle/agent_auth/logout", obj({ agent: S1 }), D);
export const agentPrewarm = cm("_cycle/agent_setup/prewarm", obj({ agent: S1 }), D);

export const AGENT_AUTH_COMPLETED = "_cycle/agent_auth_completed";
export const AgentAuthCompletedSchema = obj({
  ...fields("flowId agent", S1),
  ok: B,
  reason: AgentAuthFailureReasonSchema.optional().catch("process_failed"),
});
export type AgentAuthCompleted = z.infer<typeof AgentAuthCompletedSchema>;
