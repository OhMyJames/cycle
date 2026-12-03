import { randomUUID } from "node:crypto";
import {
  agent as acpAgent,
  methods,
  RequestError,
  type SessionUpdate,
} from "@agentclientprotocol/sdk/experimental/v2";
import type { EffortLevel } from "@anthropic-ai/claude-agent-sdk";
import { assertNoReplayFrom } from "@cycle/harness/adapter";
import {
  ADVISOR_OPTIONS,
  type AdvisorModel,
  configOptions,
  DEFAULT_PERMISSION_MODE,
  effortOptions,
  PERMISSION_MODES,
  type PermissionMode,
} from "./config-options.ts";
import { CLAUDE_PROMPT_CAPABILITIES, toSdkContent } from "./content.ts";
import { announceConfigOptions } from "./events.ts";
import { Lifecycle } from "./lifecycle.ts";
import { type AdapterConfig, newSession, newTurn, notify, type QueryFn } from "./session.ts";
import { NO_SETUP, setupOf } from "./setup.ts";

export {
  CLAUDE_ADVISORS,
  CLAUDE_EFFORT_LEVELS,
  CLAUDE_MODELS,
  CLAUDE_PERMISSION_MODES,
  DEFAULT_EFFORT_LEVEL,
  DEFAULT_PERMISSION_MODE,
  EFFORTS_META,
} from "./config-options.ts";
export type { AdapterConfig, QueryFn, SessionInfo } from "./session.ts";

export { CLAUDE_PROMPT_CAPABILITIES };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PROPOSED_ID = "cycle/sessionId";
const HAD_TURN = "cycle/hadTurn";
const STEER = "cycle/steer";
const PROMPT_SUGGESTIONS = "cycle/promptSuggestions";

const metaOf = (params: { _meta?: unknown }) =>
  params._meta as Record<string, unknown> | null | undefined;

export const createAdapter = (config: AdapterConfig, runQuery: QueryFn) => {
  const lifecycle = new Lifecycle(config, runQuery);
  const { sessions } = lifecycle;

  const app = acpAgent({ name: "cycle-claude-adapter" })
    .onRequest(methods.agent.initialize, ({ params }) => {
      lifecycle.canElicit = params.capabilities?.elicitation?.form != null;
      return {
        protocolVersion: 2,
        info: { name: "cycle-claude-adapter", version: "0.0.0" },
        capabilities: {
          session: {
            prompt: CLAUDE_PROMPT_CAPABILITIES,
            mcp: { stdio: {}, http: {} },
            additionalDirectories: {},
            systemPrompt: {},
          },
        },
      };
    })
    .onRequest(methods.agent.session.new, ({ params, client }) => {
      const proposed = metaOf(params)?.[PROPOSED_ID];
      const id = typeof proposed === "string" && UUID.test(proposed) ? proposed : randomUUID();
      const session = newSession({
        id,
        cwd: params.cwd,
        started: false,
        mode: DEFAULT_PERMISSION_MODE,
        setup: setupOf(params),
      });
      sessions.set(id, session);
      if (config.warmStart === true) {
        try {
          lifecycle.warmStart(client, session, config.maxWarm ?? 3);
        } catch {}
      }
      return { sessionId: id, configOptions: configOptions(session, lifecycle.models) };
    })
    .onRequest(methods.agent.session.resume, async ({ params, client }) => {
      assertNoReplayFrom(params.replayFrom);
      const hadTurn = metaOf(params)?.[HAD_TURN] === true;
      const started =
        sessions.has(params.sessionId) ||
        (await lifecycle.recordOf(params.sessionId, params.cwd, hadTurn));
      const session =
        sessions.get(params.sessionId) ??
        newSession({
          id: params.sessionId,
          cwd: params.cwd,
          started,
          mode: "default",
          setup: NO_SETUP,
        });
      session.setup = setupOf(params);
      sessions.set(session.id, session);
      await notify(client, session.id, {
        sessionUpdate: "state_update",
        state: session.turn ? "running" : "idle",
      } as SessionUpdate);
      return { configOptions: configOptions(session, lifecycle.models) };
    })
    .onRequest(methods.agent.session.prompt, ({ params, client }) => {
      const session = lifecycle.require(params.sessionId);
      const running = session.turn;
      if (metaOf(params)?.[STEER] === true) {
        const live = session.live;
        if (
          running === undefined ||
          running.done ||
          running.cancelled ||
          !running.pushed ||
          live === undefined
        ) {
          throw new RequestError(-32600, "No turn is running to take it", {
            sessionId: session.id,
          });
        }
        const content = toSdkContent(params.prompt);
        const messageId = randomUUID();
        running.steers.add(messageId);
        live.push(content, messageId, "next");
        void notify(client, session.id, {
          sessionUpdate: "user_message",
          messageId,
          content: params.prompt,
        } as SessionUpdate).catch(() => undefined);
        return { messageId };
      }
      if (running !== undefined) {
        throw new RequestError(-32600, "A turn is already running", { sessionId: session.id });
      }
      const content = toSdkContent(params.prompt);
      lifecycle.wantSuggestions(session, metaOf(params)?.[PROMPT_SUGGESTIONS] === true);
      const messageId = randomUUID();
      const turn = newTurn(session);
      session.turn = turn;
      void (async () => {
        try {
          await notify(client, session.id, {
            sessionUpdate: "user_message",
            messageId,
            content: params.prompt,
          } as SessionUpdate);
          await notify(client, session.id, {
            sessionUpdate: "state_update",
            state: "running",
          } as SessionUpdate);
          await lifecycle.runTurn(client, session, turn, content, messageId);
        } catch {}
      })();
      return { messageId };
    })
    .onNotification(methods.agent.session.cancel, async ({ params, client }) => {
      for (const parent of sessions.has(params.sessionId) ? [] : sessions.values()) {
        if (!parent.subagents.running(params.sessionId)) continue;
        await parent.live?.query.stopTask(params.sessionId).catch(() => undefined);
        return;
      }
      const session = sessions.get(params.sessionId);
      if (session !== undefined) await lifecycle.cancel(client, session);
    })
    .onRequest(methods.agent.session.setConfigOption, ({ params, client }) => {
      const session = lifecycle.require(params.sessionId);
      const value = "value" in params ? params.value : undefined;
      let modelChanged = false;
      if (params.configId === "mode") {
        if (!PERMISSION_MODES.includes(value as PermissionMode)) {
          throw new RequestError(-32602, "Unknown permission mode", { value });
        }
        session.mode = value as PermissionMode;
        session.modeChanging++;
        lifecycle
          .apply(session, (query) => query.setPermissionMode(session.mode))
          .finally(() => {
            session.modeChanging--;
          });
      } else if (params.configId === "model" && typeof value === "string") {
        session.model = value === "default" ? undefined : value;
        session.contextSize = undefined;
        modelChanged = true;
        const model = session.model;
        lifecycle.apply(session, (query) => query.setModel(model));
        lifecycle.reconcileEffort(session);
      } else if (params.configId === "effort") {
        const allowed = effortOptions(session, lifecycle.models);
        if (typeof value !== "string" || !allowed.some((option) => option.value === value)) {
          throw new RequestError(-32602, "Unknown effort level", { value });
        }
        session.effort = value === "default" ? undefined : (value as EffortLevel);
        lifecycle.applyEffort(session);
      } else if (params.configId === "advisor") {
        if (typeof value !== "string" || !ADVISOR_OPTIONS.includes(value)) {
          throw new RequestError(-32602, "Unknown advisor", { value });
        }
        session.advisor = value === "off" ? undefined : (value as AdvisorModel);
        lifecycle.applyAdvisor(session);
      } else {
        throw new RequestError(-32602, "Unknown configuration option", {
          configId: params.configId,
        });
      }
      const nextOptions = configOptions(session, lifecycle.models);
      if (modelChanged && lifecycle.models !== undefined) {
        void announceConfigOptions(client, session, lifecycle.models).catch(() => undefined);
      }
      return { configOptions: nextOptions };
    })
    .onRequest(methods.agent.session.close, async ({ params }) => {
      const session = sessions.get(params.sessionId);
      if (session) lifecycle.close(session);
      return {};
    });

  return {
    app,
    close: () => {
      for (const session of [...sessions.values()]) {
        lifecycle.close(session);
      }
    },
  };
};

export const createAgent = (config: AdapterConfig, runQuery: QueryFn) =>
  createAdapter(config, runQuery).app;
