export const VERSION: string = process.env.CYCLE_BUILD_VERSION ?? "dev";

export const VERSION_FORMAT = /^\d+\.\d+\.\d+$/;

export const olderThan = (a: string, b: string): boolean => {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 3; i++)
    if ((x?.[i] ?? 0) !== (y?.[i] ?? 0)) return (x?.[i] ?? 0) < (y?.[i] ?? 0);
  return false;
};
