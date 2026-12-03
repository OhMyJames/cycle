import { randomUUID } from "node:crypto";
import type { ElicitationAnswer, PermissionAnswer } from "@cycle/client";
import type { PermissionRequest } from "@cycle/ui";
import type { Connection, Runtime } from "./runtime.ts";
import { emptyWatched, type Watched } from "./watcher.ts";

export type Pending = {
  request: PermissionRequest;
  requestId: string | undefined;
  answer: (answer: PermissionAnswer) => void;
  answerForm?: (answer: ElicitationAnswer) => void;
  stale: boolean;
};

type PendingAt = {
  locationId: string;
  sessionId: string;
  connection: Connection;
  watched: Watched;
};

const subagentOf = (request: Record<string, unknown>): { subagentId?: string } => {
  const meta = request._meta as Record<string, unknown> | null | undefined;
  const id = meta?.["cycle/subagentId"];
  return typeof id === "string" && id !== "" ? { subagentId: id } : {};
};

export type PendingRuntime = Pick<Runtime, "emit" | "track" | "isCurrent">;

export class PendingStore {
  readonly #runtime: PendingRuntime;
  readonly #byKey = new Map<string, PendingAt>();

  constructor(runtime: PendingRuntime) {
    this.#runtime = runtime;
  }

  ask(
    locationId: string,
    connection: Connection,
    sessionId: string,
    request: Record<string, unknown>,
    requestId: string | undefined,
    form?: {
      form: { message: string; schema: unknown };
      resolve: (answer: ElicitationAnswer) => void;
    },
  ): Promise<PermissionAnswer> {
    const key = `${locationId}:${sessionId}:${requestId ?? randomUUID()}`;
    return new Promise<PermissionAnswer>((resolve) => {
      let watched = connection.watched.get(sessionId);
      if (watched === undefined) {
        watched = emptyWatched();
        connection.watched.set(sessionId, watched);
      }
      const old = watched.pending.get(key);
      old?.answer({ outcome: "cancelled" });
      const built: PermissionRequest = {
        key,
        locationId,
        sessionId,
        title: String(request.title ?? "Permission"),
        subject: request.subject,
        options: (request.options as PermissionRequest["options"]) ?? [],
        ...(form !== undefined ? { form: form.form } : {}),
        ...subagentOf(request),
      };
      watched.pending.set(key, {
        request: built,
        requestId,
        answer: resolve,
        ...(form !== undefined ? { answerForm: form.resolve } : {}),
        stale: false,
      });
      if (this.#runtime.isCurrent(locationId, connection))
        this.#byKey.set(key, { locationId, sessionId, connection, watched });
      if (old === undefined) {
        watched.version += 1;
        this.#runtime.emit({ type: "permission", request: built, version: watched.version });
      }
    });
  }

  askForm(
    locationId: string,
    connection: Connection,
    sessionId: string,
    request: Record<string, unknown>,
    requestId: string | undefined,
  ): Promise<ElicitationAnswer> {
    return new Promise<ElicitationAnswer>((resolve) => {
      const form = {
        message: typeof request.message === "string" ? request.message : "",
        schema: request.requestedSchema,
      };
      void this.ask(locationId, connection, sessionId, { title: form.message }, requestId, {
        form,
        resolve,
      }).then(() => resolve({ action: "cancel" }));
    });
  }

  async answerForm(key: string, answer: unknown): Promise<void> {
    const found = this.#find(key);
    if (found?.pending.answerForm === undefined) return;
    const { locationId, sessionId, watched, pending } = found;
    const checked = formAnswerOf(answer, fieldsAsked(pending.request.form?.schema));
    pending.answerForm?.(checked);
    pending.answer({ outcome: "cancelled" });
    this.#runtime.track("form_answered", {
      outcome:
        checked.action === "accept"
          ? "answered"
          : checked.action === "decline"
            ? "declined"
            : "dismissed",
    });
    this.#close(locationId, sessionId, watched, key);
  }

  async answer(key: string, optionId: string | "cancelled"): Promise<void> {
    const found = this.#find(key);
    if (found === undefined) return;
    const { locationId, sessionId, watched, pending } = found;
    if (pending.answerForm !== undefined) {
      if (optionId === "cancelled") await this.answerForm(key, { action: "cancel" });
      return;
    }
    pending.answer(
      optionId === "cancelled" ? { outcome: "cancelled" } : { outcome: "selected", optionId },
    );
    const kind =
      optionId === "cancelled"
        ? "cancelled"
        : (pending.request.options.find((o) => o.optionId === optionId)?.kind ?? "");
    const outcome = kind.startsWith("allow")
      ? "allowed"
      : kind.startsWith("reject")
        ? "rejected"
        : kind === "cancelled"
          ? "cancelled"
          : undefined;
    if (outcome !== undefined)
      this.#runtime.track("permission_answered", {
        outcome,
        remembered: kind.endsWith("_always"),
        queued: watched.pending.size - 1,
      });
    this.#close(locationId, sessionId, watched, key);
  }

  resolved(locationId: string, connection: Connection, sessionId: string, requestId: string) {
    const watched = connection.watched.get(sessionId);
    const key = `${locationId}:${sessionId}:${requestId}`;
    const pending = watched?.pending.get(key);
    if (watched === undefined || pending === undefined) return;
    pending.answer({ outcome: "cancelled" });
    this.#close(locationId, sessionId, watched, key);
  }

  dropStale(
    locationId: string,
    connection: Connection,
    sessionId: string,
    waiting: string[] | undefined,
  ): void {
    const watched = connection.watched.get(sessionId);
    if (watched === undefined || waiting === undefined) return;
    for (const [key, pending] of [...watched.pending]) {
      if (!pending.stale || pending.requestId === undefined) continue;
      if (waiting.includes(pending.requestId)) continue;
      pending.answer({ outcome: "cancelled" });
      this.#close(locationId, sessionId, watched, key);
    }
  }

  markStale(connection: Connection): void {
    for (const watched of connection.watched.values())
      for (const pending of watched.pending.values()) pending.stale = true;
  }

  release(connection: Connection, { sessionId, cancel }: { sessionId?: string; cancel: boolean }) {
    const sessions =
      sessionId === undefined
        ? [...connection.watched.values()]
        : [connection.watched.get(sessionId)];
    for (const watched of sessions) {
      for (const [key, pending] of watched?.pending ?? []) {
        if (cancel) pending.answer({ outcome: "cancelled" });
        if (this.#byKey.get(key)?.connection === connection) this.#byKey.delete(key);
      }
    }
  }

  #find(key: string): (PendingAt & { pending: Pending }) | undefined {
    const at = this.#byKey.get(key);
    if (at === undefined) return undefined;
    const pending = at.watched.pending.get(key);
    if (
      pending === undefined ||
      !this.#runtime.isCurrent(at.locationId, at.connection) ||
      at.connection.watched.get(at.sessionId) !== at.watched
    ) {
      this.#byKey.delete(key);
      return undefined;
    }
    return { ...at, pending };
  }

  #close(locationId: string, sessionId: string, watched: Watched, key: string): void {
    watched.pending.delete(key);
    if (this.#byKey.get(key)?.watched === watched) this.#byKey.delete(key);
    watched.version += 1;
    this.#runtime.emit({
      type: "permission-closed",
      locationId,
      sessionId,
      key,
      version: watched.version,
    });
  }
}

export const formAnswerOf = (answer: unknown, asked?: ReadonlySet<string>): ElicitationAnswer => {
  const given = (answer ?? {}) as { action?: unknown; content?: unknown };
  if (given.action === "decline") return { action: "decline" };
  if (given.action !== "accept" || typeof given.content !== "object" || given.content === null)
    return { action: "cancel" };
  const content: Record<string, string | number | boolean | string[]> = Object.create(null);
  for (const [field, value] of Object.entries(given.content)) {
    if (asked !== undefined && !asked.has(field)) continue;
    if (typeof value === "string" || typeof value === "boolean") content[field] = value;
    else if (typeof value === "number" && Number.isFinite(value)) content[field] = value;
    else if (Array.isArray(value) && value.every((item) => typeof item === "string"))
      content[field] = value;
  }
  return { action: "accept", content };
};

const fieldsAsked = (schema: unknown): ReadonlySet<string> => {
  const properties = (schema as { properties?: unknown } | null | undefined)?.properties;
  return new Set(
    typeof properties === "object" && properties !== null ? Object.keys(properties) : [],
  );
};
