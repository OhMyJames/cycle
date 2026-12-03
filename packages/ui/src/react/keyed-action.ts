import { useCallback, useState } from "react";

type Refusal = { problem: unknown };

export function useKeyedAsyncAction<P extends Refusal>() {
  const [busy, setBusy] = useState<Readonly<Record<string, boolean>>>({});
  const [problems, setProblems] = useState<Readonly<Record<string, P>>>({});
  const run = useCallback(async <T extends object>(key: string, action: () => Promise<T | P>) => {
    setBusy((b) => ({ ...b, [key]: true }));
    setProblems(({ [key]: _gone, ...rest }) => rest);
    try {
      const answer = await action();
      if ("problem" in answer) setProblems((p) => ({ ...p, [key]: answer as P }));
      return answer;
    } finally {
      setBusy(({ [key]: _gone, ...rest }) => rest);
    }
  }, []);
  return { busy, problems, run };
}
