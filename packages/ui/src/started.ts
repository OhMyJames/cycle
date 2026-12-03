const started = new Map<string, number>();

const KEPT = 200;

export const startedAt = (key: string, now: number = Date.now()): number => {
  const known = started.get(key);
  if (known !== undefined) {
    started.delete(key);
    started.set(key, known);
    return known;
  }
  started.set(key, now);
  if (started.size > KEPT) {
    const oldest = started.keys().next().value;
    if (oldest !== undefined) started.delete(oldest);
  }
  return now;
};
