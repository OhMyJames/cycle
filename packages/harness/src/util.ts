export const tryRun = <T>(fn: () => T): T | undefined => {
  try {
    return fn();
  } catch {
    return undefined;
  }
};
export const tryOk = (fn: () => void): boolean => {
  try {
    fn();
    return true;
  } catch {
    return false;
  }
};
export const parseJson = (raw: string): unknown => tryRun(() => JSON.parse(raw) as unknown);
export type Defined<T> = {
  [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>;
} & { [K in keyof T as undefined extends T[K] ? never : K]: T[K] };
export const compact = <T extends Record<string, unknown>>(obj: T): Defined<T> =>
  Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Defined<T>;
export const pumpText = async (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  onText: (t: string) => void,
) => {
  const dec = new TextDecoder();
  try {
    for (let c = await reader.read(); !c.done; c = await reader.read())
      onText(dec.decode(c.value, { stream: true }));
    const tail = dec.decode();
    if (tail) onText(tail);
  } catch {}
};
