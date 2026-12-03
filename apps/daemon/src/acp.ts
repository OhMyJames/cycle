import type {
  AgentApp,
  AgentContext,
  ContentBlock,
  CreateElicitationResponse,
  ElicitationAcceptAction,
  McpServer,
  RequestPermissionOutcome,
  SystemPrompt,
} from "@agentclientprotocol/sdk/experimental/v2";
import type { CycleMethod } from "@cycle/protocol";
import type { z } from "zod";
import { INTERNAL_ERROR, RpcError } from "./errors.ts";
import type { SessionEntry } from "./index-file.ts";
import type { Logger } from "./logger.ts";
import type { ClientConn } from "./session.ts";

export const clientConn = (
  id: string,
  client: AgentContext,
  options: { executor?: boolean } = {},
): ClientConn => ({
  id,
  notify: (method, params) => client.notify<unknown, string>(method, params),
  request: (method, params) => client.request<unknown, unknown, string>(method, params),
  elicitation: false,
  ackReturns: false,
  updateNotify: false,
  ...(options.executor === true ? { executor: true } : {}),
});

export const asPrompt = (blocks: readonly unknown[]): ContentBlock[] => blocks as ContentBlock[];

export const madeWith = (
  entry: SessionEntry,
): { mcpServers?: McpServer[]; systemPrompt?: SystemPrompt | null } => ({
  ...(entry.mcpServers !== undefined ? { mcpServers: entry.mcpServers as McpServer[] } : {}),
  ...(entry.systemPrompt !== undefined
    ? { systemPrompt: entry.systemPrompt as SystemPrompt | null }
    : {}),
});

const CANCELLED: RequestPermissionOutcome = { outcome: "cancelled" };

export const permissionOutcome =
  (offered: readonly { optionId: string }[]) =>
  (response: unknown): RequestPermissionOutcome => {
    const outcome = (response as { outcome?: unknown } | null | undefined)?.outcome as
      | { outcome?: unknown; optionId?: unknown }
      | null
      | undefined;
    const optionId = outcome?.optionId;
    if (
      outcome?.outcome === "selected" &&
      typeof optionId === "string" &&
      offered.some((option) => option.optionId === optionId)
    )
      return { outcome: "selected", optionId };
    return CANCELLED;
  };

export const PERMISSION_CANCELLED = CANCELLED;

export const elicitationAnswer = (response: unknown): CreateElicitationResponse => {
  const r = (typeof response === "object" && response !== null ? response : {}) as {
    action?: unknown;
    content?: unknown;
  };
  if (r.action === "accept" && typeof r.content === "object" && r.content !== null)
    return {
      action: "accept",
      content: r.content as NonNullable<ElicitationAcceptAction["content"]>,
    };
  if (r.action === "accept") return { action: "accept" };
  if (r.action === "decline") return { action: "decline" };
  return { action: "cancel" };
};

export type CycleHandler<P extends z.ZodType, R extends z.ZodType> = (
  params: z.output<P>,
) => Promise<z.input<R>> | z.input<R>;

export const cycleOn =
  (app: AgentApp, log: Logger) =>
  <In extends z.ZodType, Out extends z.ZodType>(
    m: CycleMethod<In, Out>,
    h: CycleHandler<In, Out>,
  ): void =>
    onCycle(app, log, m, h);

export const onCycle = <P extends z.ZodType, R extends z.ZodType>(
  app: AgentApp,
  log: Logger,
  method: CycleMethod<P, R>,
  handler: CycleHandler<P, R>,
): void => {
  app.onRequest<z.output<P>, z.input<R>>(method.name, method.params, async ({ params }) => {
    const result = await handler(params);
    const checked = method.result.safeParse(result);
    if (!checked.success) {
      log.error("result_invalid", {
        method: method.name,
        paths: checked.error.issues.map((issue) => issue.path.join(".") || "(root)").join(","),
      });
      throw new RpcError(INTERNAL_ERROR, "The daemon's answer did not match the method's schema", {
        method: method.name,
      });
    }
    return result;
  });
};
