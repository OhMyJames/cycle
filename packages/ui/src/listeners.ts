// Who is told of a change: each store the page reads with `useSyncExternalStore` keeps one of these.

/**
 * A set of listeners. `subscribe` is a plain function, so it can be handed out unbound. `emit` tells each in turn; one
 * added or removed while they are told is not told this time.
 */
export const listenerSet = () => {
  const listeners = new Set<() => void>();
  return {
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit: (): void => {
      for (const listener of [...listeners]) listener();
    },
  };
};
