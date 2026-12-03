import { listenerSet } from "./listeners.ts";

export type RevealRequest = {
  readonly sessionKey: string;
  readonly itemId: string;
  readonly serial: number;
};

const channel = () => {
  let current: RevealRequest | undefined;
  let serial = 0;
  const listeners = listenerSet();
  return {
    request(sessionKey: string, itemId: string): number {
      serial += 1;
      current = { sessionKey, itemId, serial };
      listeners.emit();
      return serial;
    },
    get: (): RevealRequest | undefined => current,
    done(serial: number): void {
      if (current?.serial === serial) current = undefined;
    },
    subscribe: listeners.subscribe,
  };
};

export const reveal = channel();

export const revealInDiff = channel();

type Held = {
  kind: string;
  item?: { id: string };
  tools?: readonly { id: string }[];
  tool?: { id: string };
  blocks?: readonly Held[];
};

export const blockHolds = (block: Held, itemId: string): boolean =>
  block.item?.id === itemId ||
  block.tool?.id === itemId ||
  (block.tools?.some((tool) => tool.id === itemId) ?? false) ||
  (block.blocks?.some((inner) => blockHolds(inner, itemId)) ?? false);

export const heldIds = (block: Held): string[] => [
  ...(block.item !== undefined ? [block.item.id] : []),
  ...(block.tool !== undefined ? [block.tool.id] : []),
  ...(block.tools?.map((tool) => tool.id) ?? []),
  ...(block.blocks?.flatMap(heldIds) ?? []),
];
