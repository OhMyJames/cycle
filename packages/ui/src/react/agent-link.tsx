import { type MouseEvent, type ReactNode, useState } from "react";
import { ConfirmDialog } from "./dialogs.tsx";
import { useI18n } from "./i18n.tsx";

export function AgentLink({
  href,
  children,
  title,
  onOpened,
}: {
  href: string;
  children?: ReactNode;
  title?: string | undefined;
  onOpened?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const [asking, setAsking] = useState(false);
  const ask = (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    const selection = window.getSelection();
    if (
      selection !== null &&
      !selection.isCollapsed &&
      event.currentTarget.contains(selection.anchorNode)
    )
      return;
    setAsking(true);
  };
  return (
    <>
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        title={title}
        onClick={ask}
        onAuxClick={(event) => {
          if (event.button === 1) ask(event);
        }}
      >
        {children}
      </a>
      {asking ? (
        <ConfirmDialog
          open
          onOpenChange={setAsking}
          title={t("link.confirmTitle")}
          description={t("link.confirmBody")}
          detail={href}
          confirmLabel={t("link.open")}
          onConfirm={() => {
            window.open(href, "_blank", "noopener,noreferrer");
            onOpened?.();
          }}
        />
      ) : null}
    </>
  );
}
