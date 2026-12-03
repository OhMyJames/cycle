import { CHILD_UPDATE, META, ToolResultSchema } from "@cycle/protocol";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const checkToolResult = (kind: string, data: unknown): unknown => {
  if (kind === "update" && isObject(data) && data.sessionUpdate === CHILD_UPDATE) {
    const update = checkToolResult(kind, data.update);
    return update === data.update ? data : { ...data, update };
  }
  if (kind !== "update" || !isObject(data) || data.sessionUpdate !== "tool_call_update")
    return data;
  const meta = data._meta;
  if (!isObject(meta) || !(META.toolResult in meta)) return data;
  if (ToolResultSchema.safeParse(meta[META.toolResult]).success) return data;
  const { [META.toolResult]: _dropped, ...rest } = meta;
  const { _meta: _old, ...update } = data;
  return Object.keys(rest).length > 0 ? { ...update, _meta: rest } : update;
};
