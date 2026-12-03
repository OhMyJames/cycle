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
export type PendingRuntime = Pick<Runtime, "emit" | "track" | "isCurrent">;

const CANCELLED: PermissionAnswer = { outcome: "cancelled" };

export class PendingStore {
  readonly #rt: PendingRuntime;
  readonly #byKey = new Map<string, PendingAt>();

  constructor(runtime: PendingRuntime) {
    this.#rt = runtime;
  }

  ask(
    locationId: string,
    conn: Connection,
    sessionId: string,
    req: Record<string, unknown>,
    requestId: string | undefined,
    form?: { form: { message: string; schema: unknown }; resolve: (a: ElicitationAnswer) => void },
  ): Promise<PermissionAnswer> {
    const key = `${locationId}:${sessionId}:${requestId ?? randomUUID()}`;
    return new Promise<PermissionAnswer>((resolve) => {
      const watched = conn.watched.get(sessionId) ?? emptyWatched();
      conn.watched.set(sessionId, watched);
      const old = watched.pending.get(key);
      old?.answer(CANCELLED);
      const subId = (req._meta as Record<string, unknown> | null | undefined)?.["cycle/subagentId"];
      const built: PermissionRequest = {
        key,
        locationId,
        sessionId,
        title: String(req.title ?? "Permission"),
        subject: req.subject,
        options: (req.options as PermissionRequest["options"]) ?? [],
        ...(form ? { form: form.form } : {}),
        ...(typeof subId === "string" && subId ? { subagentId: subId } : {}),
      };
      watched.pending.set(key, {
        request: built,
        requestId,
        answer: resolve,
        ...(form ? { answerForm: form.resolve } : {}),
        stale: false,
      });
      if (this.#rt.isCurrent(locationId, conn))
        this.#byKey.set(key, { locationId, sessionId, connection: conn, watched });
      if (!old) {
        watched.version += 1;
        this.#rt.emit({ type: "permission", request: built, version: watched.version });
      }
    });
  }

  askForm(
    loc: string,
    conn: Connection,
    sid: string,
    req: Record<string, unknown>,
    reqId?: string,
  ): Promise<ElicitationAnswer> {
    return new Promise<ElicitationAnswer>((resolve) => {
      const form = {
        message: typeof req.message === "string" ? req.message : "",
        schema: req.requestedSchema,
      };
      void this.ask(loc, conn, sid, { title: form.message }, reqId, { form, resolve }).then(() =>
        resolve({ action: "cancel" }),
      );
    });
  }

  async answerForm(key: string, answer: unknown): Promise<void> {
    const found = this.#find(key);
    const answerForm = found?.pending.answerForm;
    if (!found || !answerForm) return;
    const { locationId, sessionId, watched, pending } = found;
    const props = (pending.request.form?.schema as { properties?: unknown } | null | undefined)
      ?.properties;
    const checked = formAnswerOf(
      answer,
      new Set(typeof props === "object" && props !== null ? Object.keys(props) : []),
    );
    answerForm(checked);
    pending.answer(CANCELLED);
    const outcome =
      checked.action === "accept"
        ? "answered"
        : checked.action === "decline"
          ? "declined"
          : "dismissed";
    this.#rt.track("form_answered", { outcome });
    this.#close(locationId, sessionId, watched, key);
  }

  async answer(key: string, optionId: string | "cancelled"): Promise<void> {
    const found = this.#find(key);
    if (!found) return;
    const { locationId, sessionId, watched, pending } = found;
    if (pending.answerForm) {
      if (optionId === "cancelled") await this.answerForm(key, { action: "cancel" });
      return;
    }
    pending.answer(optionId === "cancelled" ? CANCELLED : { outcome: "selected", optionId });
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
    if (outcome)
      this.#rt.track("permission_answered", {
        outcome,
        remembered: kind.endsWith("_always"),
        queued: watched.pending.size - 1,
      });
    this.#close(locationId, sessionId, watched, key);
  }

  resolved(locationId: string, conn: Connection, sessionId: string, requestId: string): void {
    const [watched, key] = [conn.watched.get(sessionId), `${locationId}:${sessionId}:${requestId}`];
    const pending = watched?.pending.get(key);
    if (!watched || !pending) return;
    pending.answer(CANCELLED);
    this.#close(locationId, sessionId, watched, key);
  }

  dropStale(
    locationId: string,
    conn: Connection,
    sessionId: string,
    waiting: string[] | undefined,
  ): void {
    const watched = conn.watched.get(sessionId);
    if (!watched || !waiting) return;
    for (const [key, p] of [...watched.pending]) {
      if (p.stale && p.requestId !== undefined && !waiting.includes(p.requestId)) {
        p.answer(CANCELLED);
        this.#close(locationId, sessionId, watched, key);
      }
    }
  }

  markStale(conn: Connection): void {
    for (const w of conn.watched.values()) for (const p of w.pending.values()) p.stale = true;
  }

  release(conn: Connection, { sessionId, cancel }: { sessionId?: string; cancel: boolean }): void {
    for (const w of sessionId === undefined
      ? [...conn.watched.values()]
      : [conn.watched.get(sessionId)]) {
      for (const [key, p] of w?.pending ?? []) {
        if (cancel) p.answer(CANCELLED);
        if (this.#byKey.get(key)?.connection === conn) this.#byKey.delete(key);
      }
    }
  }

  #find(key: string): (PendingAt & { pending: Pending }) | undefined {
    const at = this.#byKey.get(key);
    const pending = at?.watched.pending.get(key);
    if (
      !at ||
      !pending ||
      !this.#rt.isCurrent(at.locationId, at.connection) ||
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
    this.#rt.emit({
      type: "permission-closed",
      locationId,
      sessionId,
      key,
      version: watched.version,
    });
  }
}

export const formAnswerOf = (answer: unknown, asked?: ReadonlySet<string>): ElicitationAnswer => {
  const g = (answer ?? {}) as { action?: unknown; content?: unknown };
  if (g.action === "decline") return { action: "decline" };
  if (g.action !== "accept" || typeof g.content !== "object" || g.content === null)
    return { action: "cancel" };
  const content: Record<string, string | number | boolean | string[]> = Object.create(null);
  for (const [f, v] of Object.entries(g.content)) {
    if (asked && !asked.has(f)) continue;
    if (
      typeof v === "string" ||
      typeof v === "boolean" ||
      (typeof v === "number" && Number.isFinite(v)) ||
      (Array.isArray(v) && v.every((x) => typeof x === "string"))
    )
      content[f] = v;
  }
  return { action: "accept", content };
};
