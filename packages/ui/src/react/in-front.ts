import { useEffect, useState } from "react";

const read = (): boolean => document.visibilityState !== "hidden" && document.hasFocus();

export function useInFront(): boolean {
  const [front, setFront] = useState(read);
  useEffect(() => {
    const update = () => setFront(read());
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    document.addEventListener("visibilitychange", update);
    update();
    return () => {
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  return front;
}

const dayOf = (): string => new Date().toDateString();

export function useDay(): string {
  const [day, setDay] = useState(dayOf);
  useEffect(() => {
    const tomorrow = new Date(day);
    tomorrow.setHours(24, 0, 1, 0);
    const timer = setTimeout(
      () => setDay(dayOf()),
      Math.max(1000, tomorrow.getTime() - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [day]);
  return day;
}
