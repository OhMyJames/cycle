import { join } from "node:path";

export const DEV_HOME = ".cycle-dev";

export const localHome = (options: {
  packaged: boolean;
  env: Record<string, string | undefined>;
  home: string;
}): string | undefined => {
  const chosen = options.env.CYCLE_HOME;
  if (chosen !== undefined && chosen !== "") return chosen;
  return options.packaged ? undefined : join(options.home, DEV_HOME);
};
