import { API_METHODS, type CycleBridge } from "@cycle/ui/api";

export const notInThisApp = (method: string): Error =>
  new Error(`This version of Cycle cannot do ${method} yet. Update Cycle to use it.`);

export const completeBridge = (
  given: Partial<CycleBridge>,
  methods: readonly string[] = API_METHODS,
): { bridge: CycleBridge; missing: string[] } => {
  const bridge: Record<string, unknown> = { ...given };
  const missing: string[] = [];
  for (const method of methods) {
    if (typeof bridge[method] === "function") continue;
    missing.push(method);
    bridge[method] = () => Promise.reject(notInThisApp(method));
  }
  return { bridge: bridge as CycleBridge, missing };
};
