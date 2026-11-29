import { describe, expect, test } from "bun:test";
import { computeStats } from "../src/stats.ts";
import type { LoopEvent } from "../src/store.ts";

const ev = (run: string, kind: string, extra: Record<string, string | number | boolean> = {}) =>
  ({ ts: "2026-11-28T00:00:00.000Z", run, kind, ...extra }) as LoopEvent;

describe("operator and human interventions", () => {
  test("operator actions are counted by verb and do not touch interventionRate", () => {
    const events = [
      ev("A-1", "claimed"),
      ev("A-1", "operator_cancel_turn"),
      ev("A-1", "operator_note_queued", { id: 1 }),
      ev("A-1", "operator_note_dev"),
      ev("A-1", "operator_undo"),
      ev("A-1", "operator_edit_criteria"),
      ev("B-2", "claimed"),
      ev("B-2", "operator_restart_run"),
      ev("B-2", "operator_woken"),
    ];
    const stats = computeStats(events);
    expect(stats.interventionRate).toBe(0);
    expect(stats.operatorInterventions).toEqual({
      total: 4,
      byVerb: {
        cancel_turn: 1,
        restart_run: 1,
        note_dev: 1,
        edit_criteria: 1,
        resolve_conflict: 0,
      },
      undone: 1,
    });
  });

  test("a human intervention counts only in interventionRate", () => {
    const stats = computeStats([ev("A-1", "claimed"), ev("A-1", "blocked"), ev("B-2", "claimed")]);
    expect(stats.interventionRate).toBe(0.5);
    expect(stats.operatorInterventions.total).toBe(0);
  });

  test("no events", () => {
    const stats = computeStats([]);
    expect(stats.operatorInterventions.total).toBe(0);
    expect(stats.interventionRate).toBe(0);
  });
});
