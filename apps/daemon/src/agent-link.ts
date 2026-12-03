import {
  AgentApp,
  type ClientContext,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  client,
  type InitializeResponse,
  methods,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionUpdate,
  type Stream,
} from "@agentclientprotocol/sdk/experimental/v2";
import type { AgentDefinition, LaunchContext } from "@cycle/harness";
import { z } from "zod";
import type { NativeWorktreeCall } from "./worktree-host.ts";

export const WORKTREE_HOOK = "_cycle/worktree/hook";
const WorktreeHookParams = z.object({
  phase: z.enum(["before", "after"]),
  tool: z.string(),
  toolUseId: z.string(),
  input: z.unknown().optional(),
  response: z.unknown().optional(),
});

export type LinkHandlers = {
  update: (update: SessionUpdate, sessionId: string) => void;
  permission: (
    params: RequestPermissionRequest,
    signal?: AbortSignal,
  ) => Promise<RequestPermissionResponse>;
  elicitation: (
    params: CreateElicitationRequest,
    signal?: AbortSignal,
  ) => Promise<CreateElicitationResponse>;
  worktree: (call: NativeWorktreeCall) => Promise<{ note?: string }>;
  closed: () => void;
};

export class AgentLink {
  readonly agent: ClientContext;
  readonly mcpHttp: boolean;
  readonly #close: () => void;
  readonly #kill: (() => void) | undefined;
  readonly #rebind: (handlers: LinkHandlers) => void;

  private constructor(
    agent: ClientContext,
    mcpHttp: boolean,
    close: () => void,
    kill: (() => void) | undefined,
    rebind: (handlers: LinkHandlers) => void,
  ) {
    this.agent = agent;
    this.mcpHttp = mcpHttp;
    this.#close = close;
    this.#kill = kill;
    this.#rebind = rebind;
  }

  adopt(handlers: LinkHandlers): void {
    this.#rebind(handlers);
  }

  static async connect(
    definition: AgentDefinition,
    handlers: LinkHandlers,
    context?: LaunchContext,
  ): Promise<AgentLink> {
    const launched = await definition.launch(context);
    let current = handlers;
    const app = client({ name: "cycle" })
      .onNotification(methods.client.session.update, ({ params }) => {
        current.update(params.update, params.sessionId);
      })
      .onRequest(methods.client.session.requestPermission, ({ params, signal }) =>
        current.permission(params, signal),
      )
      .onRequest(methods.client.elicitation.create, ({ params, signal }) =>
        current.elicitation(params, signal),
      )
      .onRequest<z.output<typeof WorktreeHookParams>, { note?: string }>(
        WORKTREE_HOOK,
        WorktreeHookParams,
        ({ params }) => current.worktree(params as NativeWorktreeCall),
      );
    const connection =
      launched.target instanceof AgentApp
        ? app.connect(launched.target)
        : app.connect(launched.target as Stream);
    const closed = () => current.closed();
    void connection.closed.then(closed, closed);
    let initialized: InitializeResponse;
    try {
      initialized = await connection.agent.request(methods.agent.initialize, {
        protocolVersion: 2,
        info: { name: "cycle", version: "0.0.0" },
        capabilities: { elicitation: { form: {} } },
      });
    } catch (error) {
      connection.close();
      launched.kill?.();
      throw error;
    }
    const mcpHttp = initialized.capabilities?.session?.mcp?.http != null;
    return new AgentLink(
      connection.agent,
      mcpHttp,
      () => connection.close(),
      launched.kill,
      (next) => {
        current = next;
      },
    );
  }

  kill(): void {
    this.#close();
    this.#kill?.();
  }
}
