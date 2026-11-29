import type { Api, Model, ProviderStreams, StreamOptions } from "@earendil-works/pi-ai";
import { fieldOf, recordOf } from "./fields.ts";
import { isOpenAiModel } from "./portal-models.ts";

/**
 * What the team models' requests leave out, whatever else edits the body before:
 * - `service_tier`: fast mode's field, which is OpenAI's own priority tier, not the company's.
 * - the `prompt_cache` family, on the models the gateway answers for with OpenAI's API.
 *
 * NOT here: `reasoning_effort` (pi-ai builds it per server, it is the thinking level the person picked) and `store` (on
 * OpenAI's API a request that says nothing is kept, so `store: false` stays).
 */
const OUT_OF_EVERY_REQUEST = ["service_tier"] as const;
const OUT_OF_OPENAI_REQUESTS = [
  "prompt_cache_options",
  "prompt_cache_retention",
  "prompt_cache_key",
] as const;

/**
 * The input of an OpenAI-API request with `logprobs: []` on each earlier answer's text, where pi-ai sends none; undefined
 * when there is nothing to add. The gateway fills the missing field with `null` on some streamed requests and its codex
 * upstream refuses that; an empty list is OpenAI's value for "none".
 */
export function withAnswerLogprobs(input: unknown): unknown[] | undefined {
  if (!Array.isArray(input)) return undefined;
  let added = false;
  const items = input.map((item: unknown) => {
    const content = fieldOf(item, "content");
    if (
      fieldOf(item, "type") !== "message" ||
      fieldOf(item, "role") !== "assistant" ||
      !Array.isArray(content)
    ) {
      return item;
    }
    return {
      ...recordOf(item),
      content: content.map((part: unknown) => {
        if (fieldOf(part, "type") !== "output_text" || fieldOf(part, "logprobs") !== undefined) {
          return part;
        }
        added = true;
        return { ...recordOf(part), logprobs: [] };
      }),
    };
  });
  return added ? items : undefined;
}

/** The body a team request goes out with, or undefined when it needs no change. */
export function refusedFieldsOut(body: unknown, model: Pick<Model<Api>, "api">): unknown {
  if (typeof body !== "object" || body === null) return undefined;
  const openAi = isOpenAiModel(model);
  const out = [...OUT_OF_EVERY_REQUEST, ...(openAi ? OUT_OF_OPENAI_REQUESTS : [])].filter(
    (field) => field in body,
  );
  const input = openAi ? withAnswerLogprobs(fieldOf(body, "input")) : undefined;
  if (out.length === 0 && input === undefined) return undefined;
  const kept = recordOf(body);
  for (const field of out) delete kept[field];
  if (input !== undefined) kept.input = input;
  return kept;
}

/** The provider's requests without those fields, whatever else edits the body before. */
export function withoutRefusedFields(api: ProviderStreams): ProviderStreams {
  const strip = <O extends StreamOptions>(options: O | undefined): O => ({
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the caller's own options, only `onPayload` is added.
    ...(options as O),
    onPayload: async (payload: unknown, model: Model<Api>) => {
      const replaced = await options?.onPayload?.(payload, model);
      return refusedFieldsOut(replaced ?? payload, model) ?? replaced;
    },
  });
  return {
    ...api,
    stream: (model, context, options) => api.stream(model, context, strip(options)),
    streamSimple: (model, context, options) => api.streamSimple(model, context, strip(options)),
  };
}
