import {
  Menu,
  MenuContent,
  MenuGroup,
  MenuGroupLabel,
  MenuItemIndicator,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "@ui-sdk/react/menu";
import { useEffect, useId, useRef, useState } from "react";
import {
  appliesNextTurn,
  type Option,
  OptionLabel,
  optionsOf,
  propertiesOf,
  runsByProvider,
} from "./config-form.tsx";
import { useI18n } from "./i18n.tsx";
import { CheckIcon, ShieldAlertIcon, ShieldIcon } from "./icons.tsx";

export type SettingsOf = {
  schema: Record<string, unknown>;
  value: Record<string, string>;
  live?: boolean;
};

function SettingPickerChip({
  settingKey,
  heading,
  options,
  current,
  valueLabel,
  compact = false,
  align = "start",
  nextTurn = false,
  disabled,
  onSet,
}: {
  settingKey: string;
  heading: string;
  options: readonly Option[];
  current: string | undefined;
  valueLabel?: string | undefined;
  compact?: boolean;
  align?: "start" | "end";
  nextTurn?: boolean;
  disabled: boolean;
  onSet: SetSetting;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const headingId = useId();
  const noteId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);

  const chosen = current === undefined ? undefined : options.find((o) => o.value === current);
  const named = current === undefined ? t("config.notSet") : (chosen?.label ?? current);
  const label = current === undefined ? named : (valueLabel ?? named);
  const name = t("composer.setting", { setting: heading, value: named });
  const [asked, setAsked] = useState<string | undefined>(undefined);
  const [seen, setSeen] = useState(current);
  if (seen !== current) {
    setSeen(current);
    setAsked(undefined);
  }

  const hasProviders = options.some((o) => o.provider !== undefined);

  const choose = (value: string) => {
    setAsked(value);
    void Promise.resolve(onSet(settingKey, value)).finally(() =>
      setAsked((now) => (now === value ? undefined : now)),
    );
  };

  useEffect(() => {
    if (disabled && open) setOpen(false);
  }, [disabled, open]);

  const leadingIcon =
    settingKey === "mode" ? (
      chosen?.danger ? (
        <ShieldAlertIcon size={12} data-slot="setting-icon" aria-hidden="true" />
      ) : (
        <ShieldIcon size={12} data-slot="setting-icon" aria-hidden="true" />
      )
    ) : null;

  return (
    <Menu modal={false} open={open} onOpenChange={(next) => setOpen(next && !disabled)}>
      <MenuTrigger
        ref={triggerRef}
        data-variant="ghost"
        data-kind="setting-chip"
        data-setting={settingKey}
        data-unset={current === undefined || undefined}
        data-danger={chosen?.danger || undefined}
        disabled={disabled}
        aria-label={name}
        title={name}
      >
        {leadingIcon}
        <span data-slot="setting-value">{label}</span>
      </MenuTrigger>
      <MenuContent
        side="top"
        align={align}
        sideOffset={6}
        collisionPadding={12}
        finalFocus={() => triggerRef.current}
        aria-labelledby={headingId}
        aria-describedby={nextTurn ? noteId : undefined}
        data-kind="setting"
        data-compact={compact || undefined}
      >
        <MenuRadioGroup
          value={asked ?? current ?? null}
          onValueChange={(next) => {
            if (typeof next === "string") choose(next);
          }}
        >
          <MenuGroupLabel id={headingId}>{heading}</MenuGroupLabel>
          {nextTurn ? (
            <p id={noteId} data-slot="setting-note">
              {t("config.nextTurn")}
            </p>
          ) : null}
          {runsByProvider(options).map((run, at) => {
            const items = run.options.map((option) => (
              <MenuRadioItem
                key={option.value}
                value={option.value}
                label={option.label}
                closeOnSelect
                data-danger={option.danger || undefined}
                title={option.description}
              >
                <OptionLabel option={compact ? { ...option, description: undefined } : option} />
                <MenuItemIndicator>
                  <CheckIcon size={13} />
                </MenuItemIndicator>
              </MenuRadioItem>
            ));
            return run.provider === undefined ? (
              items
            ) : (
              <MenuGroup key={run.provider.id} data-kind="provider-group">
                {at > 0 ? <MenuSeparator /> : null}
                <MenuGroupLabel>{run.provider.name}</MenuGroupLabel>
                {items}
              </MenuGroup>
            );
          })}
        </MenuRadioGroup>
        {hasProviders ? (
          <p data-slot="setting-note" data-kind="provider-note">
            {t("config.providerLimits")}
          </p>
        ) : null}
      </MenuContent>
    </Menu>
  );
}

export type SetSetting = (key: string, value: string) => unknown;

type ChoiceEntry = {
  key: string;
  heading: string;
  options: Option[];
  current: string | undefined;
  nextTurn: boolean;
};

const DEFAULT_EFFORT_LEVEL_AS = "medium";

const effortsFor = (models: readonly Option[], model: string | undefined) =>
  model === undefined ? undefined : models.find((m) => m.value === model)?.efforts;

export function SettingChips({
  settings,
  disabled,
  onSet,
  side = "all",
}: {
  settings: SettingsOf;
  disabled: boolean;
  onSet: SetSetting;
  side?: "left" | "right" | "all";
}) {
  const { t } = useI18n();
  const entries: ChoiceEntry[] = [];
  for (const [key, property] of propertiesOf(settings.schema)) {
    if (property._meta?.["cycle/composer"] === false) continue;
    const options = optionsOf(property);
    if (options === undefined || options.length === 0) continue;
    entries.push({
      key,
      heading: property.title ?? key,
      options,
      current: settings.value[key],
      nextTurn: settings.live === true && appliesNextTurn(property),
    });
  }
  const modelEntry = entries.find((entry) => entry.key === "model");
  const effortAt = entries.findIndex((entry) => entry.key === "effort");
  if (modelEntry !== undefined && effortAt >= 0) {
    const [effort] = entries.splice(effortAt, 1);
    if (effort !== undefined) entries.splice(entries.indexOf(modelEntry) + 1, 0, effort);
  }
  const levels =
    modelEntry !== undefined ? effortsFor(modelEntry.options, modelEntry.current) : undefined;

  return entries.map((entry) => {
    const isRight = entry.key === "model" || entry.key === "effort";
    if (side === "left" && isRight) return null;
    if (side === "right" && !isRight) return null;
    let options = entry.options;
    let valueLabel: string | undefined;
    const current = entry.current;
    if (entry.key === "effort" && modelEntry !== undefined) {
      if (levels !== undefined)
        options = options.filter(
          (o) => o.value === "default" || levels.includes(o.value) || o.value === entry.current,
        );
      if (options.length <= 1) return null;
      if (
        options.some((o) => o.value === DEFAULT_EFFORT_LEVEL_AS) &&
        (levels === undefined || levels.includes(DEFAULT_EFFORT_LEVEL_AS))
      ) {
        const medium = options.find((o) => o.value === DEFAULT_EFFORT_LEVEL_AS);
        options = options.flatMap((o) => {
          if (o.value === "default") return [];
          if (o.value !== DEFAULT_EFFORT_LEVEL_AS) return [o];
          const asDefault = options.find((d) => d.value === "default");
          const row =
            asDefault === undefined
              ? []
              : [
                  {
                    ...asDefault,
                    label: t("composer.default.suffix", { name: medium?.label ?? o.label }),
                  },
                ];
          return entry.current === DEFAULT_EFFORT_LEVEL_AS ? [...row, o] : row;
        });
      } else {
        options = options.map((o) =>
          o.value === "default" ? { ...o, label: t("composer.effort.modelDefault") } : o,
        );
        if (entry.current === "default") valueLabel = t("composer.effort.chip");
      }
    }
    return (
      <SettingPickerChip
        key={entry.key}
        settingKey={entry.key}
        heading={entry.heading}
        options={options}
        current={current}
        valueLabel={valueLabel}
        compact={isRight}
        align={side === "right" ? "end" : "start"}
        nextTurn={entry.nextTurn}
        disabled={disabled}
        onSet={onSet}
      />
    );
  });
}
