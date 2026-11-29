// A run of its own (`OwnRun`, CYC-322): opened while the choice is locked, then driven by the step that chose it.

import { isNetworkError } from "../network.ts";
import { type Deps, NetworkWait, type OwnRun, type StepResult } from "./flow.ts";

/** Marks the run active and writes that it started; a failure to write frees the key again. */
export async function openOwn(active: Set<string>, own: OwnRun): Promise<void> {
  active.add(own.key);
  try {
    await own.open();
  } catch (error) {
    active.delete(own.key);
    throw error;
  }
}

/** Drives it: GitHub out of reach is a wait, as for any run; it stays where it was and goes on later. */
export async function goOwn(d: Deps, own: OwnRun): Promise<StepResult> {
  try {
    return await own.go();
  } catch (error) {
    if (error instanceof NetworkWait) {
      await d.store.event(own.key, "network_down", { command: error.command });
      return { status: "network_wait", key: own.key, command: error.command };
    }
    // The tracker out of reach is a wait too; anything else ends the run, or every step would fail at the same place.
    if (error instanceof Error && isNetworkError(error.message)) {
      await d.store.event(own.key, "network_down", { command: "tracker" });
      return { status: "network_wait", key: own.key, command: "tracker" };
    }
    if (own.fail === undefined) throw error;
    return own.fail(error);
  }
}
