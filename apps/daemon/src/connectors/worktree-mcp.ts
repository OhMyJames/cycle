export const WORKTREE_CONNECTOR_ID = "cycle-worktree";
export const WORKTREE_SERVER_NAME = "cycle-worktree";

export type EnterInput = { name?: string; path?: string };
export type ExitInput = { action: "keep" | "remove"; discard_changes?: boolean };
type EnterOut = { worktreePath: string; worktreeBranch?: string; message: string };
type ExitOut = {
  action: "keep" | "remove";
  originalCwd: string;
  worktreePath: string;
  worktreeBranch?: string;
  discardedFiles?: number;
  discardedCommits?: number;
  message: string;
};

export type WorktreeHost = {
  enter(sessionId: string, input: EnterInput): Promise<EnterOut>;
  exit(sessionId: string, input: ExitInput): Promise<ExitOut>;
};

export class ToolRefusal extends Error {}

const INSTRUCTIONS =
  "EnterWorktree and ExitWorktree here are Cycle's own, the same as the tools of the same name in Claude Code: " +
  "EnterWorktree creates (or enters) an isolated git worktree and moves this session's working directory into it; " +
  "ExitWorktree leaves it, keeping or removing it. They take effect from the next turn.";
const ENTER_DESC =
  "Create an isolated git worktree on a new branch (worktree-<name>, from the remote default branch) under .agents/worktree/<name>, or enter an existing worktree of this repository by path, and switch this session's working directory into it. Pass name or path, not both. Use only when the user asks to work in a worktree.";
const EXIT_DESC =
  'Leave the worktree this session is in and return to the main checkout. action "keep" leaves the worktree and branch on disk; "remove" deletes both, and is refused when there are uncommitted files or unmerged commits unless discard_changes is true.';
const NAME_DESC =
  'Up to 64 characters of letters, digits, ".", "_" and "-", in parts separated by "/". A random name when omitted.';
const PATH_DESC =
  "Path of an existing worktree of this repository (see `git worktree list`) to enter instead of creating one.";
const DISCARD_DESC =
  'Required true with "remove" when the worktree holds uncommitted files or unmerged commits.';

const ENTER_PROPS = {
  name: { type: "string", description: NAME_DESC },
  path: { type: "string", description: PATH_DESC },
};
const EXIT_PROPS = {
  action: { type: "string", enum: ["keep", "remove"] },
  discard_changes: { type: "boolean", description: DISCARD_DESC },
};
const TOOLS = [
  {
    name: "EnterWorktree",
    description: ENTER_DESC,
    inputSchema: { type: "object", properties: ENTER_PROPS, additionalProperties: false },
  },
  {
    name: "ExitWorktree",
    description: EXIT_DESC,
    inputSchema: {
      type: "object",
      properties: EXIT_PROPS,
      required: ["action"],
      additionalProperties: false,
    },
  },
] as const;

type Rpc = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const result = (id: Rpc["id"], value: unknown) =>
  json({ jsonrpc: "2.0", id: id ?? null, result: value });
const failure = (id: Rpc["id"], code: number, message: string) =>
  json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
const text = (v: unknown, isError = false) => ({
  content: [{ type: "text", text: typeof v === "string" ? v : JSON.stringify(v, null, 2) }],
  ...(isError ? { isError: true } : {}),
});

export const handleWorktreeMcp = async (
  host: WorktreeHost,
  sid: string,
  req: Request,
): Promise<Response> => {
  if (req.method === "DELETE") return new Response(null, { status: 204 });
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  let msg: Rpc;
  try {
    msg = (await req.json()) as Rpc;
  } catch {
    return failure(null, -32700, "Parse error");
  }
  if (typeof msg !== "object" || msg === null || Array.isArray(msg))
    return failure(null, -32600, "Invalid request");
  if (msg.id === undefined) return new Response(null, { status: 202 });
  switch (msg.method) {
    case "initialize": {
      const protocolVersion =
        typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "2025-06-18";
      const serverInfo = { name: WORKTREE_SERVER_NAME, version: "1" };
      return result(msg.id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo,
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return result(msg.id, {});
    case "tools/list":
      return result(msg.id, { tools: TOOLS });
    case "tools/call": {
      const name = msg.params?.name;
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      try {
        if (name === "EnterWorktree") {
          const input: EnterInput = {};
          if (args.name !== undefined) {
            if (typeof args.name !== "string") throw new ToolRefusal("name must be a string");
            input.name = args.name;
          }
          if (args.path !== undefined) {
            if (typeof args.path !== "string") throw new ToolRefusal("path must be a string");
            input.path = args.path;
          }
          if (input.name !== undefined && input.path !== undefined)
            throw new ToolRefusal("Pass name or path, not both");
          return result(msg.id, text(await host.enter(sid, input)));
        }
        if (name === "ExitWorktree") {
          if (args.action !== "keep" && args.action !== "remove")
            throw new ToolRefusal('action must be "keep" or "remove"');
          const input: ExitInput = { action: args.action };
          if (args.discard_changes !== undefined) {
            if (typeof args.discard_changes !== "boolean")
              throw new ToolRefusal("discard_changes must be a boolean");
            input.discard_changes = args.discard_changes;
          }
          return result(msg.id, text(await host.exit(sid, input)));
        }
        return failure(msg.id, -32602, `Unknown tool ${String(name)}`);
      } catch (err) {
        return result(msg.id, text(err instanceof Error ? err.message : String(err), true));
      }
    }
    default:
      return failure(msg.id, -32601, "Method not found");
  }
};
