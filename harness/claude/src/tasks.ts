import type { SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2";
import { type LedgerEntry, TaskLedger } from "./task-ledger.ts";

export const TASK_UPDATE = "_cycle/task_update";

export const GOAL_UPDATE = "_cycle/goal_update";

type Kind = "shell" | "monitor" | "workflow" | "mcp" | "other";
type State = "running" | "completed" | "failed" | "stopped" | "unknown";

type Task = {
  task_id?: unknown;
  run_id?: string;
  tool_use_id?: string;
  task_type?: string;
  description?: string;
  parent_task_id?: string;
  status?: string;
  patch?: { status?: string; description?: string };
  ambient?: boolean;
  skip_transcript?: boolean;
};

export const kindOf = (taskType: string | undefined, toolName?: string): Kind => {
  if (toolName === "Monitor") return "monitor";
  const type = taskType ?? "";
  if (/bash|shell/.test(type)) return "shell";
  if (/monitor/.test(type)) return "monitor";
  if (/workflow/.test(type)) return "workflow";
  if (/mcp/.test(type)) return "mcp";
  return "other";
};

const endOf = (status: string | undefined): State | undefined => {
  if (status === "completed") return "completed";
  if (status === "failed") return "failed";
  if (status === "stopped" || status === "killed") return "stopped";
  return undefined;
};

const quiet = (task: Task) => task.ambient === true || task.skip_transcript === true;

export class BackgroundTasks {
  readonly #known = new TaskLedger<LedgerEntry>();
  readonly #ended = new Map<string, string | undefined>();
  readonly #calls = new Map<string, string>();
  readonly #kinds = new Map<string, Kind>();

  noteCall(toolCallId: string, name: string): void {
    if (kindOf(undefined, name) !== "other") this.#calls.set(toolCallId, name);
  }

  get hasRunning(): boolean {
    return this.#known.some();
  }

  #end(id: string, run: string | undefined): void {
    this.#known.delete(id);
    this.#ended.set(id, run);
  }

  #accepts = (task: Task): task is Task & { task_id: string } => {
    if (
      typeof task.task_id !== "string" ||
      task.task_type === undefined ||
      task.task_type === "local_agent" ||
      quiet(task)
    )
      return false;
    const ended = this.#ended.get(task.task_id);
    return !(
      this.#ended.has(task.task_id) &&
      (!task.run_id || ended === undefined || task.run_id <= ended)
    );
  };

  reconcile(tasks: readonly Task[]): SessionUpdate[] {
    return this.#known.reconcile(
      tasks,
      this.#accepts,
      (task) => {
        const known = this.#known.get(task.task_id);
        this.#known.set(task.task_id, { run: task.run_id ?? known?.run, unknown: false });
        return this.#make(task.task_id, "running", task);
      },
      (id) => this.#make(id, "unknown"),
    );
  }

  update(message: { subtype: string } & Record<string, unknown>): SessionUpdate | undefined {
    const task = message as Task;
    if (typeof task.task_id !== "string") return undefined;
    const id = task.task_id;
    if (this.#known.stale(id, task.run_id)) return undefined;
    if (message.subtype === "task_started") {
      if (task.task_type === undefined || task.task_type === "local_agent" || quiet(task))
        return undefined;
      this.#known.set(id, { run: task.run_id ?? this.#known.get(id)?.run, unknown: false });
      this.#ended.delete(id);
      if (task.tool_use_id !== undefined) {
        const name = this.#calls.get(task.tool_use_id);
        this.#calls.delete(task.tool_use_id);
        if (name !== undefined) this.#kinds.set(id, kindOf(task.task_type, name));
      }
      return this.#make(id, "running", task);
    }
    const known = this.#known.ofRun(id, task.run_id);
    if (known === undefined) return undefined;
    if (message.subtype === "task_notification") {
      const end = endOf(task.status);
      if (end === undefined) return undefined;
      this.#end(id, known.run);
      return this.#make(id, end);
    }
    if (message.subtype === "task_updated") {
      const end = endOf(task.patch?.status);
      if (end !== undefined) {
        this.#end(id, known.run);
        return this.#make(id, end);
      }
      if (task.patch?.description === undefined) return undefined;
      known.unknown = false;
      return this.#make(id, "running", { description: task.patch.description });
    }
    if (message.subtype === "task_progress" && known.unknown) {
      known.unknown = false;
      return this.#make(id, "running");
    }
    return undefined;
  }

  endAll(): SessionUpdate[] {
    return this.#known.endAll().map((id) => this.#make(id, "stopped"));
  }

  #make(taskId: string, state: State, task?: Task): SessionUpdate {
    return {
      sessionUpdate: TASK_UPDATE,
      taskId,
      ...(task?.task_type !== undefined
        ? { kind: this.#kinds.get(taskId) ?? kindOf(task.task_type) }
        : {}),
      ...(task?.description ? { title: task.description } : {}),
      ...(task?.tool_use_id !== undefined ? { toolCallId: task.tool_use_id } : {}),
      ...(task?.parent_task_id !== undefined ? { parentId: task.parent_task_id } : {}),
      state,
    } as unknown as SessionUpdate;
  }
}

export const goalUpdateOf = (message: unknown): SessionUpdate | undefined => {
  const value = (message as { value?: unknown }).value;
  if (value === null) return { sessionUpdate: GOAL_UPDATE, goal: null } as unknown as SessionUpdate;
  if (typeof value !== "object" || value === undefined) return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.condition !== "string") return undefined;
  return {
    sessionUpdate: GOAL_UPDATE,
    goal: {
      condition: v.condition,
      iterations:
        typeof v.iterations === "number" && v.iterations >= 0 ? Math.floor(v.iterations) : 0,
      setAt: typeof v.set_at === "number" ? v.set_at : 0,
      ...(typeof v.last_reason === "string" && v.last_reason !== ""
        ? { lastReason: v.last_reason }
        : {}),
    },
  } as unknown as SessionUpdate;
};
