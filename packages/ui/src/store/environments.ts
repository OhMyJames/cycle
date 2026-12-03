import type { Environment, EnvironmentProblem, EnvironmentsState } from "../api.ts";
import { workspaceKey } from "../environments.ts";
import { messageOf, omitKey, RequestGate, type StoreKit } from "./core.ts";
import type { AppState, BlankConversation } from "./state.ts";

export const environmentDefaultOf = (
  state: AppState,
  locationId: string,
  cwd: string,
): Environment | undefined => {
  const id = state.environments?.defaults[locationId]?.[workspaceKey(cwd)];
  return id === undefined ? undefined : state.environments?.environments.find((e) => e.id === id);
};

export const blankEnvironmentOf = (
  state: AppState,
  blank: BlankConversation,
): Environment | undefined => {
  const cwd = blank.cwd.trim();
  const saved = cwd === "" ? undefined : environmentDefaultOf(state, blank.locationId, cwd);
  if (saved !== undefined) return saved;
  return blank.environment == null
    ? undefined
    : state.environments?.environments.find((e) => e.id === blank.environment);
};

export class EnvironmentsSlice {
  readonly #kit: StoreKit;
  readonly #gate = new RequestGate<"env">();
  constructor(kit: StoreKit) {
    this.#kit = kit;
  }
  load = async (): Promise<void> => {
    const asked = this.#gate.seq("env");
    await this.#kit.attempt(async () => {
      const state = await this.#kit.bridge.environments();
      if (this.#gate.current("env", asked)) this.#kit.set({ environments: state });
    });
  };
  #told(environments: EnvironmentsState): void {
    this.#gate.bump("env");
    this.#kit.set({ environments });
  }
  save = async (environment: Environment): Promise<EnvironmentProblem | undefined> => {
    try {
      const res = await this.#kit.bridge.saveEnvironment(environment);
      if ("problem" in res) return res;
      this.#told(res.state);
      return undefined;
    } catch (error) {
      return { problem: "invalid", message: messageOf(error) };
    }
  };
  remove = async (environmentId: string): Promise<string | undefined> => {
    try {
      this.#told(await this.#kit.bridge.removeEnvironment(environmentId));
      return undefined;
    } catch (error) {
      return messageOf(error);
    }
  };
  setDefault = async (loc: string, cwd: string, environmentId: string | null): Promise<void> => {
    const { set, bridge } = this.#kit;
    this.#gate.bump("env");
    set((s) => {
      if (!s.environments) return {};
      const key = workspaceKey(cwd);
      const prev = s.environments.defaults[loc] ?? {};
      const folders =
        environmentId === null ? omitKey(prev, key) : { ...prev, [key]: environmentId };
      return {
        environments: {
          ...s.environments,
          defaults: { ...s.environments.defaults, [loc]: folders },
        },
      };
    });
    try {
      this.#told(await bridge.setEnvironmentDefault(loc, cwd, environmentId));
    } catch (error) {
      set({ error: messageOf(error) });
      this.#gate.bump("env");
      await this.load();
    }
  };
}
