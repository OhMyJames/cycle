import { Button } from "@ui-sdk/react/button";
import { Field, FieldDescription, FieldLabel } from "@ui-sdk/react/field";
import { Input } from "@ui-sdk/react/input";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@ui-sdk/react/menu";
import {
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
} from "@ui-sdk/react/segmented-control";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@ui-sdk/react/select";
import { Switch, SwitchThumb } from "@ui-sdk/react/switch";
import { Textarea } from "@ui-sdk/react/textarea";
import {
  type ComponentProps,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { useI18n } from "./i18n.tsx";
import { CheckIcon, CloseIcon, ErrorCircleIcon, MoreIcon } from "./icons.tsx";
import { PageGroup, PageRow, PageRows } from "./page-layout.tsx";
import { StateBlock } from "./state-block.tsx";
import { Tip } from "./tip.tsx";

export const ESCAPE_SHORTCUT = "Esc";

export const keyedStrings = (items: readonly string[]) => {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const n = seen.get(item) ?? 0;
    seen.set(item, n + 1);
    return { key: `${item}#${n}`, item };
  });
};

export const formatLoopMinutes = (
  ms: number,
  t: (key: string, params?: Record<string, string | number>) => string,
): string => {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return t("loop.run.underMinute");
  const hours = Math.floor(minutes / 60);
  return hours > 0
    ? t("loop.stage.hoursMinutes", { hours, minutes: minutes % 60 })
    : t("loop.stage.minutes", { minutes });
};

export function useCopiedFlag(ms = 1500): [boolean, () => void] {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const flash = useCallback(() => {
    clearTimeout(timer.current);
    setCopied(true);
    timer.current = setTimeout(() => setCopied(false), ms);
  }, [ms]);
  return [copied, flash];
}

export function DrawerShell({
  kind,
  ariaLabel,
  closing = false,
  onClose,
  onExited,
  closeLabel,
  meta,
  children,
}: {
  kind: string;
  ariaLabel: string;
  closing?: boolean | undefined;
  onClose: () => void;
  onExited?: (() => void) | undefined;
  closeLabel: string;
  meta: ReactNode;
  children: ReactNode;
}) {
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    closeRef.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    if (!closing) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const timer = window.setTimeout(() => onExited?.(), reduced ? 0 : 800);
    return () => window.clearTimeout(timer);
  }, [closing, onExited]);
  return (
    <div data-slot="loop-drawer-layer" data-state={closing ? "closing" : "open"} inert={closing}>
      <div data-slot="loop-drawer-backdrop" aria-hidden="true" onClick={onClose} />
      <aside
        data-slot="loop-drawer"
        data-kind={kind}
        aria-label={ariaLabel}
        onAnimationEnd={(e) => {
          if (closing && e.target === e.currentTarget) onExited?.();
        }}
      >
        <header data-slot="loop-drawer-head">
          <div data-slot="loop-drawer-meta">{meta}</div>
          <Tip label={closeLabel} shortcut={ESCAPE_SHORTCUT}>
            <Button
              ref={closeRef}
              data-variant="ghost"
              data-kind="loop-drawer-close"
              onClick={onClose}
            >
              <CloseIcon size={16} />
            </Button>
          </Tip>
        </header>
        <div data-slot="loop-drawer-body">{children}</div>
      </aside>
    </div>
  );
}

export function LoopNoticeBanner({
  tone,
  onDismiss,
  action,
  children,
}: {
  tone: "info" | "error";
  onDismiss: () => void;
  action?: ReactNode;
  children: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div
      data-slot="loop-board-notice"
      data-tone={tone}
      role={tone === "error" ? "alert" : "status"}
    >
      {tone === "error" ? <ErrorCircleIcon size={14} /> : <CheckIcon size={14} />}
      <span>{children}</span>
      {action}
      <Tip label={t("notice.dismiss")}>
        <Button data-variant="ghost" data-kind="loop-notice-dismiss" onClick={onDismiss}>
          <CloseIcon size={12} />
        </Button>
      </Tip>
    </div>
  );
}

export function SimpleSelect({
  items,
  value,
  onChange,
  ariaLabelledBy,
  autoFocus,
  disabled,
  placeholder,
  renderItem,
}: {
  items: readonly { value: string; label: string }[];
  value: string | null;
  onChange: (value: string) => void;
  ariaLabelledBy?: string | undefined;
  autoFocus?: boolean | undefined;
  disabled?: boolean | undefined;
  placeholder?: string | undefined;
  renderItem?: ((item: { value: string; label: string }) => ReactNode) | undefined;
}) {
  return (
    <Select
      items={items as { value: string; label: string }[]}
      value={value}
      {...(placeholder !== undefined ? { placeholder } : {})}
      {...(disabled !== undefined ? { disabled } : {})}
      onValueChange={(next) => {
        if (typeof next === "string" && next !== value) onChange(next);
      }}
    >
      <SelectTrigger aria-labelledby={ariaLabelledBy} autoFocus={autoFocus}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value} label={item.label}>
            {renderItem ? renderItem(item) : item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function SelectPageRow({
  label,
  description,
  items,
  value,
  onChange,
  grouped = false,
}: {
  label: string;
  description?: ReactNode;
  items: readonly { value: string; label: string }[];
  value: string;
  onChange: (value: string) => void;
  grouped?: boolean;
}) {
  const id = useId();
  const row = (
    <PageRow label={label} labelId={id} description={description}>
      <SimpleSelect items={items} value={value} ariaLabelledBy={id} onChange={onChange} />
    </PageRow>
  );
  return grouped ? (
    <PageGroup>
      <PageRows>{row}</PageRows>
    </PageGroup>
  ) : (
    row
  );
}

export function SwitchPageRow({
  label,
  description,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  description?: ReactNode;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <PageRow label={label} labelId={id} description={description}>
      <Switch
        aria-labelledby={id}
        checked={checked}
        {...(disabled !== undefined ? { disabled } : {})}
        onCheckedChange={(c) => onChange(c === true)}
      >
        <SwitchThumb />
      </Switch>
    </PageRow>
  );
}

export type MoreMenuEntry =
  | false
  | null
  | undefined
  | "separator"
  | { value: string; label: string; destructive?: boolean };

export function MoreMenu({
  label,
  disabled,
  ariaDisabled,
  open,
  onOpenChange,
  kind,
  iconSize,
  onAction,
  items,
}: {
  label: string;
  disabled?: boolean | undefined;
  ariaDisabled?: boolean | undefined;
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
  kind?: string | undefined;
  iconSize?: number | undefined;
  onAction: (value: string) => void;
  items: readonly MoreMenuEntry[];
}) {
  return (
    <Menu
      {...(open !== undefined ? { open } : {})}
      {...(onOpenChange !== undefined ? { onOpenChange } : {})}
      onAction={(value) => {
        if (typeof value === "string") onAction(value);
      }}
    >
      <Tip label={label}>
        <MenuTrigger
          data-variant="ghost"
          data-kind={kind}
          {...(disabled !== undefined ? { disabled } : {})}
          aria-disabled={ariaDisabled || undefined}
        >
          <MoreIcon {...(iconSize !== undefined ? { size: iconSize } : {})} />
        </MenuTrigger>
      </Tip>
      <MenuContent align="end">
        {(() => {
          let sep = 0;
          return items.map((item) => {
            if (!item) return null;
            if (item === "separator") {
              sep += 1;
              return <MenuSeparator key={`sep-${sep}`} />;
            }
            return (
              <MenuItem
                key={item.value}
                value={item.value}
                data-destructive={item.destructive || undefined}
              >
                {item.label}
              </MenuItem>
            );
          });
        })()}
      </MenuContent>
    </Menu>
  );
}

export function Segments<T extends string>({
  items,
  value,
  onChange,
  kind,
  ariaLabel,
  ariaLabelledBy,
  itemProps,
}: {
  items: readonly { value: T; content: ReactNode }[];
  value: T;
  onChange: (value: T) => void;
  kind?: string | undefined;
  ariaLabel?: string | undefined;
  ariaLabelledBy?: string | undefined;
  itemProps?: ((value: T) => Record<string, unknown>) | undefined;
}) {
  return (
    <SegmentedControl
      data-kind={kind}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      value={value}
      onValueChange={(next) => {
        const hit = items.find((i) => i.value === next);
        if (hit !== undefined && hit.value !== value) onChange(hit.value);
      }}
    >
      <SegmentedControlIndicator />
      {items.map((item) => (
        <SegmentedControlItem key={item.value} value={item.value} {...itemProps?.(item.value)}>
          {item.content}
        </SegmentedControlItem>
      ))}
    </SegmentedControl>
  );
}

export function TextField({
  name,
  label,
  hint,
  invalid,
  children,
  ...inputProps
}: {
  name: string;
  label: string;
  hint?: ReactNode;
  invalid?: boolean | undefined;
  children?: ReactNode;
} & ComponentProps<typeof Input>) {
  return (
    <Field name={name} {...(invalid !== undefined ? { invalid } : {})}>
      <FieldLabel>{label}</FieldLabel>
      <Input {...inputProps} />
      {hint !== undefined ? <FieldDescription>{hint}</FieldDescription> : null}
      {children}
    </Field>
  );
}

export function AreaField({
  name,
  label,
  hint,
  hintId,
  invalid,
  kind,
  children,
  ...areaProps
}: {
  name: string;
  label: string;
  hint?: ReactNode;
  hintId?: string | undefined;
  invalid?: boolean | undefined;
  kind?: string | undefined;
  children?: ReactNode;
} & ComponentProps<typeof Textarea>) {
  return (
    <Field name={name} {...(invalid !== undefined ? { invalid } : {})}>
      <FieldLabel>{label}</FieldLabel>
      <Textarea data-kind={kind} {...areaProps} />
      {hint !== undefined ? <FieldDescription id={hintId}>{hint}</FieldDescription> : null}
      {children}
    </Field>
  );
}

export function CheckOption({
  checked,
  disabled,
  onChange,
  children,
}: {
  checked: boolean;
  disabled?: boolean | undefined;
  onChange: (checked: boolean) => void;
  children: ReactNode;
}) {
  return (
    <label data-slot="form-option">
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.currentTarget.checked)}
      />
      <span data-slot="form-mark" data-several aria-hidden="true">
        <CheckIcon size={12} />
      </span>
      {children}
    </label>
  );
}

export function CommandCopyRow({
  code,
  codeSlot = "reason",
  copied,
  copyLabel,
  onCopy,
}: {
  code: string;
  codeSlot?: string;
  copied: boolean;
  copyLabel: string;
  onCopy: () => void;
}) {
  const { t } = useI18n();
  return (
    <div data-slot="harness-command-row">
      <code data-slot={codeSlot}>{code}</code>
      <Button type="button" data-variant="outline" onClick={onCopy}>
        {copied ? t("settings.harness.account.copied") : copyLabel}
      </Button>
    </div>
  );
}

export function AgentSetupGate({
  supportsSetup,
  hasAgent,
  agentName,
  locationName,
  loading,
  loadError,
  onRetry,
}: {
  supportsSetup: boolean;
  hasAgent: boolean;
  agentName: string;
  locationName: string;
  loading: boolean;
  loadError: string | undefined;
  onRetry: () => void;
}) {
  const { t } = useI18n();
  if (!supportsSetup) {
    return (
      <StateBlock
        size="inline"
        align="start"
        tone="away"
        title={t("settings.harness.oldDaemon", { location: locationName })}
        body={t("settings.harness.oldDaemonBody", { location: locationName })}
      />
    );
  }
  if (!hasAgent) {
    return (
      <StateBlock
        size="inline"
        align="start"
        tone="away"
        title={t("settings.harness.unavailable.notListed", {
          agent: agentName,
          location: locationName,
        })}
      />
    );
  }
  if (loadError !== undefined) {
    return (
      <StateBlock
        size="inline"
        align="start"
        tone="error"
        title={t("settings.harness.loadFailed", { agent: agentName })}
        reason={loadError}
        action={{ label: t("blank.retry"), onAction: onRetry }}
      />
    );
  }
  if (loading) {
    return (
      <StateBlock
        size="inline"
        align="start"
        tone="loading"
        title={t("settings.harness.loading", { agent: agentName })}
      />
    );
  }
  return null;
}
