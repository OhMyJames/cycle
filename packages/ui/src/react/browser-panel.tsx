import { Button } from "@ui-sdk/react/button";
import { useEffect, useRef, useState } from "react";
import { useI18n } from "./i18n.tsx";
import { ChevronLeftIcon, ChevronRightIcon } from "./icons.tsx";
import { PanelAction, PanelBar } from "./panel-parts.tsx";
import { StateBlock } from "./state-block.tsx";
import { useAppState, useAppStore } from "./store-context.tsx";

export const addressOf = (typed: string): string => {
  const text = typed.trim();
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`;
};

const OVER_THE_PAGE =
  '[role="dialog"], [role="alertdialog"], [role="menu"], [data-slot="select-content"], [data-slot="picker"]';

export function BrowserPanel() {
  const { t } = useI18n();
  const store = useAppStore();
  const page = useAppState((s) => s.browser);
  const body = useRef<HTMLDivElement>(null);
  const [typed, setTyped] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const [refused, setRefused] = useState(false);
  const [covered, setCovered] = useState(false);
  const address = page?.url ?? "";
  const failed = page?.failed === true;
  const blocked = page?.blocked === true;

  useEffect(() => {
    void store.browserRead();
  }, [store]);
  useEffect(() => {
    if (address !== "" && document.activeElement !== input.current) setTyped(address);
  }, [address]);
  useEffect(() => {
    const check = () => setCovered(document.querySelector(OVER_THE_PAGE) !== null);
    check();
    let scheduled = 0;
    const observer = new MutationObserver(() => {
      if (scheduled !== 0) return;
      scheduled = requestAnimationFrame(() => {
        scheduled = 0;
        check();
      });
    });
    observer.observe(document.body, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(scheduled);
    };
  }, []);

  const showing = address !== "" && !refused && !failed && !blocked && !covered;
  useEffect(() => {
    const element = body.current;
    if (!showing || element === null) {
      store.browserShow(null);
      return;
    }
    let last = "";
    const place = () => {
      const { x, y, width, height } = element.getBoundingClientRect();
      const key = `${x},${y},${width},${height}`;
      if (key === last) return;
      last = key;
      store.browserShow({ x, y, width, height });
    };
    place();
    let frame = requestAnimationFrame(function watch() {
      place();
      frame = requestAnimationFrame(watch);
    });
    const observer = new ResizeObserver(place);
    observer.observe(element);
    observer.observe(document.documentElement);
    window.addEventListener("resize", place);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [store, showing]);
  useEffect(() => () => store.browserShow(null), [store]);

  const open = () => {
    if (typed.trim() === "") return;
    input.current?.blur();
    void store.browserLoad(addressOf(typed)).then((done) => setRefused(!done));
  };

  return (
    <div data-slot="browser-panel">
      <PanelBar
        actions={
          <>
            <BackForward
              label={t("browser.back")}
              disabled={page?.canGoBack !== true}
              onClick={() => {
                setRefused(false);
                store.browserBack();
              }}
            >
              <ChevronLeftIcon size={14} />
            </BackForward>
            <BackForward
              label={t("browser.forward")}
              disabled={page?.canGoForward !== true}
              onClick={() => {
                setRefused(false);
                store.browserForward();
              }}
            >
              <ChevronRightIcon size={14} />
            </BackForward>
          </>
        }
      >
        <form
          data-slot="browser-address"
          onSubmit={(event) => {
            event.preventDefault();
            open();
          }}
        >
          <input
            ref={input}
            type="text"
            value={typed}
            aria-label={t("browser.address")}
            placeholder="localhost:3000"
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            aria-invalid={refused || undefined}
            onChange={(event) => {
              setTyped(event.currentTarget.value);
              setRefused(false);
            }}
          />
        </form>
      </PanelBar>
      <div data-slot="browser-body" ref={body}>
        {refused || blocked ? (
          <StateBlock
            tone="error"
            size="inline"
            title={t("browser.refused")}
            body={t("browser.refused.body")}
          />
        ) : failed ? (
          <StateBlock
            tone="error"
            size="inline"
            title={t("browser.failed")}
            body={t("browser.failed.body")}
          />
        ) : address === "" ? (
          <StateBlock
            tone="empty"
            size="inline"
            title={t("browser.empty")}
            body={t("browser.empty.body")}
          />
        ) : null}
      </div>
    </div>
  );
}

function BackForward({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled: boolean;
  onClick: () => void;
  children: React.ReactElement;
}) {
  if (disabled)
    return (
      <Button data-variant="ghost" data-kind="panel-action" aria-label={label} disabled>
        {children}
      </Button>
    );
  return (
    <PanelAction label={label} onClick={onClick}>
      {children}
    </PanelAction>
  );
}
