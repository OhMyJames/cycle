import { useEffect, useRef, useState } from "react";

export const MIN_SHOWN_MS = 650;
export const SWITCH_DELAY_MS = 150;

export const useSteady = <T>(
  value: T,
  key: string,
  urgent: (key: string) => boolean = () => false,
): [T, string] => {
  const [shownKey, setShownKey] = useState(key);
  const held = useRef(value);
  const since = useRef(Date.now());
  const now = key !== shownKey && (urgent(key) || urgent(shownKey));
  if (now) {
    since.current = Date.now();
    setShownKey(key);
  }
  const current = key === shownKey || now;
  if (current) held.current = value;
  useEffect(() => {
    if (key === shownKey) return undefined;
    const wait = Math.max(SWITCH_DELAY_MS, MIN_SHOWN_MS - (Date.now() - since.current));
    const timer = setTimeout(() => {
      since.current = Date.now();
      setShownKey(key);
    }, wait);
    return () => clearTimeout(timer);
  }, [key, shownKey]);
  return current ? [value, key] : [held.current, shownKey];
};
