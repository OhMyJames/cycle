const QUERY = "(prefers-reduced-motion: reduce)";

const query = (): MediaQueryList | undefined =>
  typeof matchMedia === "function" ? matchMedia(QUERY) : undefined;

export const prefersReducedMotion = (): boolean => query()?.matches ?? false;

export const subscribeReducedMotion = (notify: () => void): (() => void) => {
  const list = query();
  list?.addEventListener("change", notify);
  return () => list?.removeEventListener("change", notify);
};
