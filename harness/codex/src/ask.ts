import { isJsonObject } from "@cycle/harness";
import type { FormAnswer } from "@cycle/harness/adapter";
import type * as W from "./wire.generated.ts";

export type { FormAnswer };
export type Form = { message: string; requestedSchema: Record<string, unknown> };

export function questionForm(params: W.ToolRequestUserInputParams): Form {
  const properties: Record<string, unknown> = {};
  for (const [i, q] of params.questions.entries()) {
    const opts = q.options ?? [];
    if (opts.length > 0) {
      const oneOf = opts.map((o) => ({
        const: o.label,
        title: o.label,
        ...(o.description ? { description: o.description } : {}),
      }));
      properties[`q${i}`] = {
        type: "string",
        title: q.header || q.question,
        description: q.question,
        oneOf,
      };
    }
    if (q.isOther || !opts.length)
      properties[`q${i}_other`] = {
        type: "string",
        title: opts.length > 0 ? "Other" : q.header || q.question,
        description: opts.length > 0 ? "Your own answer, if none of the choices fits" : q.question,
        maxLength: 2000,
      };
  }
  const message =
    params.questions.length === 1
      ? (params.questions[0]?.question ?? "Codex has a question")
      : "Codex has some questions";
  return { message, requestedSchema: { type: "object", properties } };
}

export function questionAnswers(
  params: W.ToolRequestUserInputParams,
  answer: FormAnswer,
): W.ToolRequestUserInputResponse {
  const answers: W.ToolRequestUserInputResponse["answers"] = {};
  if (typeof answer !== "object" || answer.action !== "accept") return { answers };
  for (const [i, q] of params.questions.entries()) {
    const [w, chosen] = [answer.content?.[`q${i}_other`], answer.content?.[`q${i}`]];
    const other = typeof w === "string" ? w.trim().slice(0, 2000) : "";
    const val = other || (typeof chosen === "string" ? chosen : "");
    if (val) answers[q.id] = { answers: [val] };
  }
  return { answers };
}

export const elicitationForm = (p: W.McpServerElicitationRequestParams): Form | undefined =>
  p.mode === "form" && isJsonObject(p.requestedSchema)
    ? { message: p.message, requestedSchema: p.requestedSchema }
    : undefined;

export const elicitationAnswer = (
  a: FormAnswer | undefined,
): W.McpServerElicitationRequestResponse =>
  a === undefined || a === "unavailable"
    ? { action: "decline", content: null, _meta: null }
    : a === "aborted"
      ? { action: "cancel", content: null, _meta: null }
      : {
          action: a.action,
          content: a.action === "accept" ? ((a.content ?? {}) as never) : null,
          _meta: null,
        };
