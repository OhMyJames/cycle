import { useLayoutEffect, useRef, useState } from "react";
import { type Hold, holdState } from "./hold.ts";
import type { LoaderState } from "./scenes.ts";

export function useHeldState(target: LoaderState): LoaderState {
  const [shown, setShown] = useState(target);
  const hold = useRef<Hold | undefined>(undefined);
  const first = useRef(target);
  useLayoutEffect(() => {
    const clock = {
      now: () => performance.now(),
      after: (ms: number, callback: () => void) => {
        const timer = setTimeout(callback, ms);
        return () => clearTimeout(timer);
      },
    };
    const current = holdState(clock, first.current, setShown);
    hold.current = current;
    return () => {
      current.stop();
      hold.current = undefined;
    };
  }, []);
  useLayoutEffect(() => hold.current?.want(target), [target]);
  return shown;
}
