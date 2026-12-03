import { createContext, useContext, useLayoutEffect, useState } from "react";

export class LoaderClaims {
  private readonly claims = new Map<string, number>();
  private readonly firsts = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  private held: string | undefined;
  private count = 0;

  claim(id: string, rank: number): () => void {
    this.claims.set(id, rank);
    if (!this.firsts.has(id)) this.firsts.set(id, this.count++);
    this.settle();
    return () => {
      if (this.claims.get(id) !== rank) return;
      this.claims.delete(id);
      this.settle();
    };
  }

  holder = (): string | undefined => this.held;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private settle() {
    let best: string | undefined;
    for (const [id, rank] of this.claims) {
      if (best === undefined) best = id;
      else {
        const was = this.claims.get(best) ?? 0;
        if (
          rank < was ||
          (rank === was && (this.firsts.get(id) ?? 0) < (this.firsts.get(best) ?? 0))
        )
          best = id;
      }
    }
    if (best === this.held) return;
    this.held = best;
    for (const listener of this.listeners) listener();
  }
}

const LoaderClaimsContext = createContext(new LoaderClaims());
export const LoaderClaimsProvider = LoaderClaimsContext.Provider;

export function useLoaderClaim(id: string, wanted: boolean, rank: number): boolean {
  const claims = useContext(LoaderClaimsContext);
  const [holder, setHolder] = useState(claims.holder);
  useLayoutEffect(() => {
    const update = () => setHolder(claims.holder());
    const stop = claims.subscribe(update);
    const release = wanted ? claims.claim(id, rank) : undefined;
    update();
    return () => {
      stop();
      release?.();
    };
  }, [claims, id, wanted, rank]);
  return wanted && holder === id;
}
