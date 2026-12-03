import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { type DisplayMode, displayMode } from "../display-mode.ts";
import { type ThoughtItem, textOf } from "../model/index.ts";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";

export const useDisplayMode = (sessionKey: string): DisplayMode =>
  useSyncExternalStore(
    displayMode.subscribe,
    () => displayMode.get(sessionKey),
    () => displayMode.get(sessionKey),
  );

const AT_END_PX = 8;

const fromEnd = (element: HTMLElement): number =>
  element.scrollHeight - element.scrollTop - element.clientHeight;

export function ThoughtText({ item, live }: { item: ThoughtItem; live: boolean }) {
  const { t } = useI18n();
  const box = useRef<HTMLDivElement>(null);
  const atEnd = useRef(live);
  const [scrolls, setScrolls] = useState(false);
  const text = textOf(item.blocks);
  useEffect(() => {
    const element = box.current;
    if (element === null || typeof ResizeObserver === "undefined") return undefined;
    const measure = () => {
      setScrolls(element.scrollHeight > element.clientHeight + 1);
      if (atEnd.current) element.scrollTop = element.scrollHeight;
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (element.firstElementChild !== null) observer.observe(element.firstElementChild);
    measure();
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const element = box.current;
    if (text === "" || element === null || !atEnd.current) return;
    element.scrollTop = element.scrollHeight;
  }, [text]);
  return (
    <blockquote data-kind="thought" data-live={live || undefined} aria-label={t("thought.label")}>
      <div
        ref={box}
        data-slot="thought-scroll"
        data-scrolls={scrolls || undefined}
        tabIndex={scrolls ? 0 : undefined}
        onScroll={(event) => {
          atEnd.current = fromEnd(event.currentTarget) <= AT_END_PX;
        }}
      >
        <div data-slot="message" data-role="thought">
          <Markdown text={text} streaming={live} />
        </div>
      </div>
    </blockquote>
  );
}
