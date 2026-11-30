import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  type Api,
  type AssistantMessageEvent,
  type Context,
  createModels,
  createProvider,
  type Model,
  type Models,
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { CUSTOM_PI_PROVIDER, type Effort } from "./catalog.ts";
import {
  type CallSignatures,
  failure,
  type ResponseEvent,
  type ResponsesRequest,
  toContext,
  toResponseEvents,
} from "./responses.ts";
import { withoutRefusedFields } from "./team/company-request.ts";
import { TEAM_MODEL_PREFIX, TEAM_PI_PROVIDER } from "./team/portal-models.ts";

export interface StreamRequest {
  apiKey: string | null;
  effort: Effort | null;
  sessionId: string | null;
  signal: AbortSignal;
}

/** Asks a model. The real one is pi-ai; a test gives its own. */
export type ModelStream = (
  model: Model<Api>,
  context: Context,
  request: StreamRequest,
) => AsyncIterable<AssistantMessageEvent>;

export interface GatewayOptions {
  /** What the bearer of a request must be. */
  token: string;
  /** The model a request names and the key for it, or null when the owner offers no such model. */
  resolve(model: string): { model: Model<Api>; apiKey: string | null } | null;
  /**
   * Called once when an upstream model call fails with HTTP 401 before any content event is emitted.
   * Return `true` when credentials have been refreshed so the gateway re-resolves the model and retries once.
   */
  onUnauthorized?: (modelRef: string, failedApiKey: string | null) => Promise<boolean>;
  /**
   * Called when an upstream model call fails with HTTP 403 `account_disabled` before any content event is emitted.
   */
  onAccountDisabled?: (modelRef: string, failedApiKey: string | null) => void;
  stream?: ModelStream;
  port?: number;
}

export interface Gateway {
  /** The address codex takes as a model provider's `base_url`. */
  readonly url: string;
  stop(): void;
}

let shared: Models | null = null;

/** Every service pi-ai knows, and one provider for the endpoints the owner describes. */
function piModels(): Models {
  if (shared) return shared;
  const models = createModels();
  for (const provider of builtinProviders()) models.setProvider(provider);
  models.setProvider(
    createProvider({
      id: CUSTOM_PI_PROVIDER,
      // The key comes with each request, and an endpoint on this machine may need none.
      auth: { apiKey: { name: "Custom endpoint", resolve: async () => ({ auth: {} }) } },
      models: [],
      api: {
        "openai-completions": openAICompletionsApi(),
        "openai-responses": openAIResponsesApi(),
        "anthropic-messages": anthropicMessagesApi(),
      },
    }),
  );
  models.setProvider(
    createProvider({
      id: TEAM_PI_PROVIDER,
      auth: { apiKey: { name: "Team models", resolve: async () => ({ auth: {} }) } },
      models: [],
      api: {
        "openai-completions": withoutRefusedFields(openAICompletionsApi()),
        "openai-responses": withoutRefusedFields(openAIResponsesApi()),
      },
    }),
  );
  shared = models;
  return models;
}

export const piStream: ModelStream = (model, context, request) =>
  piModels().streamSimple(model, context, {
    signal: request.signal,
    ...(request.apiKey ? { apiKey: request.apiKey } : {}),
    ...(request.effort && model.reasoning ? { reasoning: request.effort } : {}),
    ...(request.sessionId ? { sessionId: request.sessionId } : {}),
  });

/** Extracts a leading HTTP status from a pi-ai error (`401: ...` or `<provider> API error (401): ...`), never body text. */
const LEADING_STATUS = /^(?:[\w -]+ API error \((\d{3})\):|(\d{3})(?:\s|:|$))/i;
const REFUSAL_STATUSES = new Set([400, 401, 403, 404, 422]);

function errorStatusOf(message: string): number | null {
  const match = LEADING_STATUS.exec(message);
  if (!match) return null;
  const code = Number(match[1] ?? match[2]);
  return Number.isInteger(code) ? code : null;
}

function isAccountDisabledError(status: number | null, message: string): boolean {
  if (status !== 403) return false;
  const jsonStart = message.indexOf("{");
  if (jsonStart !== -1) {
    try {
      const parsed = JSON.parse(message.slice(jsonStart)) as Record<string, unknown>;
      const nested = parsed.error as Record<string, unknown> | undefined;
      if (parsed.type === "account_disabled" || nested?.type === "account_disabled") return true;
    } catch {
      // fall through to token check when message is not valid JSON
    }
  }
  return /\baccount_disabled\b/.test(message);
}

function missingModelMessage(modelRef: string): string {
  const prefix = `${TEAM_MODEL_PREFIX}/`;
  if (modelRef.startsWith(prefix)) {
    const id = modelRef.slice(prefix.length) || modelRef;
    return `The team model "${id}" is no longer available from the company gateway. Switch to another model in session settings.`;
  }
  return `No provider in Cycle's settings offers the model "${modelRef}". Choose another model.`;
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function refuse(status: number, message: string): Response {
  return Response.json({ error: { message } }, { status });
}

/**
 * Holds back the answer until the model says something, so a request the
 * provider refuses outright (a bad key, an unknown model) is an HTTP error
 * codex reports once, instead of a stream it retries.
 */
async function firstEvents(events: AsyncGenerator<ResponseEvent>): Promise<{
  head: ResponseEvent[];
  refused: string | null;
  unauthorized: boolean;
  accountDisabled: boolean;
}> {
  const head: ResponseEvent[] = [];
  for (;;) {
    const next = await events.next();
    if (next.done) return { head, refused: null, unauthorized: false, accountDisabled: false };
    head.push(next.value);
    if (next.value.type === "response.failed") {
      const response = next.value.response as { error: { code: string; message: string } };
      const status = errorStatusOf(response.error.message);
      // Only what asking again cannot mend is refused. The rest codex reads and retries, and
      // when the conversation is too long it makes room first.
      const final = status !== null && REFUSAL_STATUSES.has(status);
      const overflow = response.error.code === "context_length_exceeded";
      return {
        head,
        refused: final && !overflow ? response.error.message : null,
        unauthorized: status === 401 && !overflow,
        accountDisabled: !overflow && isAccountDisabledError(status, response.error.message),
      };
    }
    if (next.value.type !== "response.created") {
      return { head, refused: null, unauthorized: false, accountDisabled: false };
    }
  }
}

/**
 * A model provider for codex on loopback: it takes the Responses API requests
 * codex makes and answers them with whichever provider of the owner's the
 * model belongs to. It holds the owner's keys' reach, so it answers only the
 * bearer of its token.
 */
export function startGateway(options: GatewayOptions): Gateway {
  const stream = options.stream ?? piStream;
  const expected = digest(`Bearer ${options.token}`);
  const signatures: CallSignatures = new Map();
  const server = Bun.serve({
    port: options.port ?? 0,
    hostname: "127.0.0.1",
    idleTimeout: 255,
    async fetch(request, bunServer) {
      const hosts = [`127.0.0.1:${bunServer.port}`, `localhost:${bunServer.port}`];
      if (!hosts.includes(request.headers.get("host") ?? "")) return refuse(403, "forbidden");
      if (!timingSafeEqual(digest(request.headers.get("authorization") ?? ""), expected)) {
        return refuse(401, "unauthorized");
      }
      const { pathname } = new URL(request.url);
      if (request.method !== "POST" || !pathname.endsWith("/responses")) {
        return refuse(404, "not found");
      }
      let body: ResponsesRequest;
      try {
        body = (await request.json()) as ResponsesRequest;
      } catch {
        return refuse(400, "The request is not JSON.");
      }
      if (!Array.isArray(body?.input)) return refuse(400, "The request has no input.");
      const target = options.resolve(body.model);
      if (!target) return refuse(400, missingModelMessage(body.model));

      const originOf = (model: Model<Api>) => ({
        api: model.api,
        provider: model.provider,
        model: model.id,
        contextWindow: model.contextWindow,
      });
      const sameOrigin = (a: ReturnType<typeof originOf>, b: ReturnType<typeof originOf>) =>
        a.api === b.api &&
        a.provider === b.provider &&
        a.model === b.model &&
        a.contextWindow === b.contextWindow;

      const initialOrigin = originOf(target.model);
      const initialTranslated = toContext(body, Date.now(), initialOrigin, signatures);
      const openStream = (
        resolved: { model: Model<Api>; apiKey: string | null },
        responseId: string,
        reused?: ReturnType<typeof toContext>,
      ) => {
        const origin = originOf(resolved.model);
        const translated = reused ?? toContext(body, Date.now(), origin, signatures);
        return toResponseEvents(
          stream(resolved.model, translated.context, {
            apiKey: resolved.apiKey,
            effort: translated.effort,
            sessionId: translated.sessionId,
            signal: request.signal,
          }),
          responseId,
          translated.names,
          origin,
          signatures,
        );
      };

      let responseId = `resp_${randomUUID()}`;
      let activeApiKey = target.apiKey;
      let events = openStream(target, responseId, initialTranslated);
      let first: Awaited<ReturnType<typeof firstEvents>>;
      try {
        first = await firstEvents(events);
      } catch (error) {
        return refuse(502, error instanceof Error ? error.message : String(error));
      }

      if (first.unauthorized && options.onUnauthorized && !request.signal.aborted) {
        void events.return(undefined);
        let recovered = false;
        try {
          recovered = await options.onUnauthorized(body.model, activeApiKey);
        } catch {
          recovered = false;
        }
        if (recovered && !request.signal.aborted) {
          const retried = options.resolve(body.model);
          if (!retried) return refuse(400, missingModelMessage(body.model));
          responseId = `resp_${randomUUID()}`;
          activeApiKey = retried.apiKey;
          const reused = sameOrigin(initialOrigin, originOf(retried.model))
            ? initialTranslated
            : undefined;
          events = openStream(retried, responseId, reused);
          try {
            first = await firstEvents(events);
          } catch (error) {
            return refuse(502, error instanceof Error ? error.message : String(error));
          }
        }
      }

      if (first.accountDisabled && options.onAccountDisabled && !request.signal.aborted) {
        try {
          options.onAccountDisabled(body.model, activeApiKey);
        } catch {
          // Notification failure must not mask the upstream refusal.
        }
      }

      if (first.refused !== null) {
        void events.return(undefined);
        return refuse(400, first.refused);
      }
      const encoder = new TextEncoder();
      const frame = (event: ResponseEvent) =>
        encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      const activeEvents = events;
      const activeResponseId = responseId;
      const sse = new ReadableStream<Uint8Array>({
        async start(controller) {
          try {
            for (const event of first.head) controller.enqueue(frame(event));
            for await (const event of activeEvents) controller.enqueue(frame(event));
          } catch (error) {
            controller.enqueue(
              frame(
                failure(activeResponseId, error instanceof Error ? error.message : String(error)),
              ),
            );
          }
          controller.close();
        },
        cancel() {
          void activeEvents.return(undefined);
        },
      });
      return new Response(sse, {
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
      });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/v1`,
    stop: () => void server.stop(true),
  };
}
