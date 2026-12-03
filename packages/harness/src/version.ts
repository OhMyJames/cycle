export const parseVersion = (raw: string): [number, number, number] | undefined => {
  const match = /^\s*v?(\d+)\.(\d+)\.(\d+)/.exec(raw);
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
};

export const isVersionSupported = (raw: string, min: string): boolean => {
  const actual = parseVersion(raw);
  const required = parseVersion(min);
  if (!actual || !required) return false;
  for (let i = 0; i < 3; i += 1) {
    if ((actual[i] as number) !== (required[i] as number)) {
      return (actual[i] as number) > (required[i] as number);
    }
  }
  return true;
};
