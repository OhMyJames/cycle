import type { SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import { type LedgerEntry, TaskLedger } from "./task-ledger.ts";

export const SUBAGENT_META = "cycle/subagent";

type Task = {
  task_id: string;
  run_id?: string;
  tool_use_id?: string;
  description?: string;
  subagent_type?: string;
  summary?: string;
  last_tool_name?: string;
  is_backgrounded?: boolean;
  parent_task_id?: string;
  task_type?: string;
  status?: string;
  patch?: { status?: string; description?: string; is_backgrounded?: boolean; error?: string };
  usage?: { total_tokens?: number; tool_uses?: number; duration_ms?: number };
  ambient?: boolean;
  skip_transcript?: boolean;
};

const INTERNAL_TOOLS: ReadonlySet<string> = new Set(["SubagentHandback"]);
export const SUBAGENT_PROGRESS_INTERVAL_MS = 1_000;

type Known = LedgerEntry & {
  toolCallId: string | undefined;
  background: boolean;
  description?: string | undefined;
  lastTool?: string | undefined;
  lastProgressAt?: number | undefined;
};

type Ended = { stopReason: "end_turn" | "cancelled" } | { stopReason: "error"; error: unknown };

const endOf = (status: string | undefined, why: string | undefined): Ended | undefined => {
  if (status === "completed") return { stopReason: "end_turn" };
  if (status === "stopped" || status === "killed") return { stopReason: "cancelled" };
  if (status === "failed") {
    return { stopReason: "error", error: { code: -32603, message: why || "The sub-agent failed" } };
  }
  return undefined;
};

export class Subagents {
  readonly #known = new TaskLedger<Known>((task) => task.background);

  readonly #byCall = new Map<string, string>();
  readonly #announced = new Set<string>();
  readonly #now: () => number;
  readonly #progressIntervalMs: number;

  constructor(options: { now?: () => number; progressIntervalMs?: number } = {}) {
    this.#now = options.now ?? Date.now;
    this.#progressIntervalMs = options.progressIntervalMs ?? SUBAGENT_PROGRESS_INTERVAL_MS;
  }

  childOf(toolCallId: string): string | undefined {
    return this.#byCall.get(toolCallId);
  }

  announced(id: string): boolean {
    return this.#announced.has(id);
  }

  running(id: string): boolean {
    return this.#known.has(id);
  }

  get hasBackground(): boolean {
    return this.#known.some((task) => task.background);
  }

  reconcile(tasks: readonly Task[]): SessionUpdate[] {
    return this.#known.reconcile(
      tasks,
      (task): task is Task =>
        typeof task.task_id === "string" &&
        (task as Task).task_type === "local_agent" &&
        !(task as Task).ambient,
      (task) => this.update({ ...task, subtype: "task_started", is_backgrounded: true }),
      (id) => this.#make({ task_id: id }, undefined, undefined, "unknown"),
    );
  }

  update(message: { subtype: string } & Record<string, unknown>): SessionUpdate | undefined {
    const task = message as unknown as Task;
    if (typeof task.task_id !== "string") return undefined;
    if (this.#known.stale(task.task_id, task.run_id)) return undefined;
    if (message.subtype === "task_started") {
      const known = this.#known.get(task.task_id);
      const agent = task.task_type === undefined || task.task_type === "local_agent";
      if (!agent || task.ambient === true || task.skip_transcript === true) return undefined;
      const previous = !task.run_id || !known?.run || known.run === task.run_id ? known : undefined;
      this.#known.set(task.task_id, {
        toolCallId: task.tool_use_id ?? previous?.toolCallId,
        run: task.run_id ?? previous?.run,
        background: task.is_backgrounded ?? previous?.background ?? false,
        description: task.description ?? previous?.description,
        unknown: false,
      });
      this.#announced.add(task.task_id);
      const call = task.tool_use_id ?? previous?.toolCallId;
      if (call !== undefined) this.#byCall.set(call, task.task_id);
      return {
        ...this.#make(task, { state: "running" }, task.description),
        capabilities: { cancel: {} },
      } as SessionUpdate;
    }
    const known = this.#known.ofRun(task.task_id, task.run_id);
    if (known === undefined) return undefined;
    if (message.subtype === "task_progress") {
      const wasUnknown = known.unknown;
      const backgroundChanged =
        task.is_backgrounded !== undefined && task.is_backgrounded !== known.background;
      const descriptionChanged =
        task.description !== undefined && task.description !== known.description;
      const nextTool =
        task.last_tool_name === undefined
          ? known.lastTool
          : INTERNAL_TOOLS.has(task.last_tool_name)
            ? undefined
            : task.last_tool_name;
      const toolChanged = nextTool !== known.lastTool;
      const now = this.#now();
      known.unknown = false;
      known.background = task.is_backgrounded ?? known.background;
      if (task.description !== undefined) known.description = task.description;
      known.lastTool = nextTool;
      if (
        !wasUnknown &&
        !backgroundChanged &&
        !descriptionChanged &&
        !toolChanged &&
        task.summary === undefined &&
        known.lastProgressAt !== undefined &&
        now - known.lastProgressAt < this.#progressIntervalMs
      ) {
        return undefined;
      }
      known.lastProgressAt = now;
      return this.#make(
        wasUnknown ? { ...task, is_backgrounded: known.background } : task,
        { state: "running" },
        task.description,
      );
    }
    if (message.subtype === "task_notification") {
      const end = endOf(task.status, task.summary);
      if (end === undefined) return undefined;
      const update = this.#make(task, { state: "idle", ...end });
      this.#known.delete(task.task_id);
      return update;
    }
    if (message.subtype === "task_updated") {
      const patch = task.patch ?? {};
      const end = endOf(patch.status, patch.error);
      const reconfirmed = known.unknown && patch.is_backgrounded !== undefined;
      if (patch.is_backgrounded !== undefined) {
        known.background = patch.is_backgrounded;
        known.unknown = false;
      }
      if (patch.description !== undefined) known.description = patch.description;
      if (
        end === undefined &&
        patch.description === undefined &&
        patch.is_backgrounded === undefined
      ) {
        return undefined;
      }
      const update = this.#make(
        patch.is_backgrounded === undefined
          ? task
          : { ...task, is_backgrounded: patch.is_backgrounded },
        end ? { state: "idle", ...end } : reconfirmed ? { state: "running" } : undefined,
        patch.description,
      );
      if (end !== undefined) this.#known.delete(task.task_id);
      return update;
    }
    return undefined;
  }

  endAll(): SessionUpdate[] {
    return this.#known
      .endAll()
      .map((id) => this.#make({ task_id: id }, { state: "idle", stopReason: "cancelled" }));
  }

  #make(task: Task, state: object | undefined, title?: string, status?: "unknown"): SessionUpdate {
    const meta: Record<string, unknown> = {};
    if (status) meta.status = status;
    const toolCallId = task.tool_use_id ?? this.#known.get(task.task_id)?.toolCallId;
    if (toolCallId !== undefined) meta.toolCallId = toolCallId;
    if (task.is_backgrounded !== undefined) meta.background = task.is_backgrounded;
    if (task.parent_task_id !== undefined) meta.parentId = task.parent_task_id;
    if (task.summary !== undefined && task.status === undefined) meta.summary = task.summary;
    if (task.last_tool_name !== undefined && !INTERNAL_TOOLS.has(task.last_tool_name))
      meta.lastTool = task.last_tool_name;
    if (task.usage !== undefined) {
      meta.usage = {
        tokens: task.usage.total_tokens ?? 0,
        toolUses: task.usage.tool_uses ?? 0,
        durationMs: task.usage.duration_ms ?? 0,
      };
    }
    return {
      sessionUpdate: "subagent_update",
      sessionId: task.task_id,
      ...(title ? { title } : {}),
      ...(task.subagent_type ? { description: task.subagent_type } : {}),
      ...(state ? { state } : {}),
      _meta: { [SUBAGENT_META]: meta },
    } as SessionUpdate;
  }
}
