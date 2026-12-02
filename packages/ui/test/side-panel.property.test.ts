// A panel is what it was after a restart: any sequence of opening, showing and closing tabs, read back from storage,
// is the state the window had (CYCL-90). The tab shown is always one the panel has, or a terminal.
// Found by it: closing the tab shown with a `next` the panel did not have showed `next` until a restart showed another.
import { expect, test } from "bun:test";
import fc from "fast-check";
import type { DraftStorage } from "../src/draft.ts";
import { PANEL_TABS, SidePanelStore } from "../src/side-panel.ts";
import { RUNS } from "./arbitraries.ts";

const memoryStorage = (): DraftStorage => {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
    key: (i) => [...map.keys()][i] ?? null,
    get length() {
      return map.size;
    },
  };
};

const tab = fc.constantFrom(...PANEL_TABS);
const id = fc.oneof(tab, fc.constantFrom("terminal:1", "terminal:2"));
const op = fc.oneof(
  fc.boolean().map((open) => (s: SidePanelStore) => s.setOpen("k", open)),
  id.map((t) => (s: SidePanelStore) => s.show("k", t)),
  fc.tuple(tab, fc.option(id, { nil: undefined })).map(
    ([t, next]) =>
      (s: SidePanelStore) =>
        s.close("k", t, next),
  ),
  fc.constant((s: SidePanelStore) => s.restore("k")),
);

test("after any changes, a restart finds the same panel, showing a tab it has", () => {
  fc.assert(
    fc.property(fc.array(op, { maxLength: 20 }), (ops) => {
      const storage = memoryStorage();
      const panels = new SidePanelStore(storage);
      for (const change of ops) {
        change(panels);
        const state = panels.get("k");
        // With every view closed, the panel is its terminals: what it falls back to is Overview, as a restart reads it.
        expect(
          state.tabs.includes(state.active as never) ||
            state.active.startsWith("terminal:") ||
            (state.tabs.length === 0 && state.active === "overview"),
        ).toBe(true);
        expect(new SidePanelStore(storage).get("k")).toEqual(state);
      }
    }),
    RUNS,
  );
});
