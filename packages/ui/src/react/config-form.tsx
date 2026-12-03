import { Button } from "@ui-sdk/react/button";
import { Field, FieldDescription, FieldLabel } from "@ui-sdk/react/field";
import { Input } from "@ui-sdk/react/input";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@ui-sdk/react/select";
import { Switch, SwitchThumb } from "@ui-sdk/react/switch";
import { useEffect, useId, useState } from "react";
import type { AgentRuntimePatchValue, AgentRuntimeValue } from "../api.ts";
import { type DynamicConfigOption, effortLevelsOf, providerOfChoice } from "../model/index.ts";
import { useI18n } from "./i18n.tsx";
import { PageRow, PageRows } from "./page-layout.tsx";
import { SimpleSelect } from "./page-primitives.tsx";

type Choice = {
  const: string;
  title?: string;
  description?: string;
  _meta?: Record<string, unknown>;
};
export type Property = {
  type?: string;
  title?: string;
  description?: string;
  enum?: string[];
  oneOf?: Choice[];
  default?: string;
  _meta?: Record<string, unknown>;
};
export type Option = {
  value: string;
  label: string;
  description?: string | undefined;
  recommended?: boolean;
  danger?: boolean;
  efforts?: readonly string[] | undefined;
  provider?: { id: string; name: string } | undefined;
};

const RECOMMENDED = "cycle/recommended";
const DANGER = "cycle/danger";
const NEXT_TURN = "cycle/nextTurn";
const EFFORTS = "cycle/efforts";
const PROVIDER = "cycle/provider";
const APPLY_SCOPE = "cycle/applyScope";
const ENABLED_WHEN = "cycle/enabledWhen";
const SCOPES = new Set(["immediate", "next_idle_restart", "next_session", "daemon_restart"]);

export const appliesNextTurn = (property: Property): boolean =>
  property._meta?.[NEXT_TURN] === true;

export const optionsOf = (property: Property): Option[] | undefined => {
  if (!Array.isArray(property.oneOf)) return property.enum?.map((v) => ({ value: v, label: v }));
  return property.oneOf
    .filter((c) => typeof c?.const === "string")
    .map((c) => {
      const efforts = effortLevelsOf(c._meta);
      const provider = providerOfChoice(c._meta);
      return {
        value: c.const,
        label: c.title ?? c.const,
        description: c.description,
        recommended: c._meta?.[RECOMMENDED] === true,
        danger: c._meta?.[DANGER] === true,
        ...(efforts !== undefined ? { efforts } : {}),
        ...(provider !== undefined ? { provider } : {}),
      };
    });
};

export const withEffortFor = (
  schema: Record<string, unknown>,
  config: Record<string, string>,
  defaults: Record<string, string> = {},
): Record<string, string> => {
  const properties = (schema.properties ?? {}) as Record<string, Property>;
  const model = config.model ?? defaults.model;
  const effort = config.effort ?? defaults.effort;
  if (!properties.effort || !model || !effort || effort === "default") return config;
  const levels = optionsOf(properties.model ?? {})?.find((o) => o.value === model)?.efforts;
  return levels === undefined || levels.includes(effort)
    ? config
    : { ...config, effort: "default" };
};

export const runsByProvider = (
  options: readonly Option[],
): { provider: { id: string; name: string } | undefined; options: Option[] }[] => {
  const runs: { provider: { id: string; name: string } | undefined; options: Option[] }[] = [
    { provider: undefined, options: options.filter((o) => o.provider === undefined) },
  ];
  for (const option of options) {
    if (!option.provider) continue;
    const run = runs.find((r) => r.provider?.id === option.provider?.id);
    if (run) run.options.push(option);
    else runs.push({ provider: option.provider, options: [option] });
  }
  return runs.filter((run) => run.options.length > 0);
};

export const propertiesOf = (schema: Record<string, unknown>): [string, Property][] =>
  Object.entries((schema.properties ?? {}) as Record<string, Property>).filter(
    ([, p]) => p.type === undefined || p.type === "string",
  );

export const mergeConfigSchema = (
  schema: Record<string, unknown>,
  live: readonly DynamicConfigOption[] | undefined,
): Record<string, unknown> => {
  if (!live || live.length === 0) return schema;
  const properties = (schema.properties ?? {}) as Record<string, Property>;
  let changed = false;
  const nextProperties: Record<string, Property> = { ...properties };
  for (const option of live) {
    if (option.options.length === 0) continue;
    const existing = properties[option.configId];
    nextProperties[option.configId] = {
      ...existing,
      type: existing?.type ?? "string",
      title: existing?.title ?? option.name,
      oneOf: option.options.map((c) => ({
        const: c.value,
        title: c.name,
        ...(c.description !== undefined ? { description: c.description } : {}),
        ...(c.recommended || c.danger || c.efforts !== undefined || c.provider !== undefined
          ? {
              _meta: {
                ...(c.recommended ? { [RECOMMENDED]: true } : {}),
                ...(c.danger ? { [DANGER]: true } : {}),
                ...(c.efforts !== undefined ? { [EFFORTS]: c.efforts } : {}),
                ...(c.provider !== undefined ? { [PROVIDER]: c.provider } : {}),
              },
            }
          : {}),
      })),
    };
    changed = true;
  }
  return changed ? { ...schema, properties: nextProperties } : schema;
};

export function OptionLabel({ option }: { option: Option }) {
  const { t } = useI18n();
  return (
    <span data-slot="option">
      <span data-slot="option-name">
        {option.label}
        {option.recommended ? <span data-slot="option-tag">{t("config.recommended")}</span> : null}
        {option.danger ? (
          <span data-slot="option-tag" data-tone="attention">
            {t("config.caution")}
          </span>
        ) : null}
      </span>
      {option.description ? <span data-slot="option-description">{option.description}</span> : null}
    </span>
  );
}

export type ConfigFormProps = {
  schema: Record<string, unknown>;
  value: Record<string, string>;
  onChange: (value: Record<string, string>) => void;
  defaults?: boolean;
  live?: boolean;
};

export function ConfigForm({
  schema,
  value,
  onChange,
  defaults = true,
  live = false,
}: ConfigFormProps) {
  const { t } = useI18n();
  const set = (key: string, next: string | null) => {
    const { [key]: _old, ...rest } = value;
    onChange(next === null || next === "" ? rest : { ...rest, [key]: next });
  };
  const properties = propertiesOf(schema);
  if (properties.length === 0) return <p data-slot="hint">{t("config.nothingToSet")}</p>;
  return (
    <div data-slot="config-form">
      {properties.map(([key, property]) => {
        const options = optionsOf(property);
        const current = value[key] ?? (defaults ? property.default : undefined) ?? null;
        const chosen = options?.find((o) => o.value === current)?.description;
        return (
          <Field key={key} name={key}>
            <FieldLabel>{property.title ?? key}</FieldLabel>
            {options !== undefined ? (
              <Select
                items={options.map((o) => ({ value: o.value, label: o.label }))}
                value={current}
                placeholder={t("config.notSet")}
                onValueChange={(next) => set(key, next as string | null)}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {runsByProvider(options).map((run) => {
                    const items = run.options.map((o) => (
                      <SelectItem key={o.value} value={o.value} label={o.label}>
                        <OptionLabel
                          option={{ ...o, description: o.provider ? undefined : o.description }}
                        />
                      </SelectItem>
                    ));
                    return run.provider === undefined ? (
                      items
                    ) : (
                      <SelectGroup key={run.provider.id}>
                        <SelectGroupLabel>{run.provider.name}</SelectGroupLabel>
                        {items}
                      </SelectGroup>
                    );
                  })}
                </SelectContent>
              </Select>
            ) : (
              <Input
                value={value[key] ?? ""}
                placeholder={property.default ?? ""}
                onChange={(e) => set(key, e.currentTarget.value)}
              />
            )}
            {property.description ? (
              <FieldDescription>{property.description}</FieldDescription>
            ) : null}
            {chosen ? <FieldDescription>{chosen}</FieldDescription> : null}
            {live && appliesNextTurn(property) ? (
              <FieldDescription>{t("config.nextTurn")}</FieldDescription>
            ) : null}
          </Field>
        );
      })}
    </div>
  );
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const formatReadonlyValue = (value: unknown): string => {
  if (value === undefined) return "—";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
    return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
};

export type RuntimeFieldText = { title?: string | undefined; description?: string | undefined };
export type RuntimeConfigFormProps = {
  schema: { type: "object"; properties: Record<string, unknown> };
  values: Record<string, AgentRuntimeValue>;
  overrides: readonly string[];
  disabled?: boolean | undefined;
  busyKey?: string | undefined;
  onPatch: (patch: Record<string, AgentRuntimePatchValue>) => void;
  describe?: ((key: string) => RuntimeFieldText | undefined) | undefined;
};

export function RuntimeConfigForm({
  schema,
  values,
  overrides,
  disabled = false,
  busyKey,
  onPatch,
  describe,
}: RuntimeConfigFormProps) {
  const entries = Object.entries(schema.properties ?? {});
  if (entries.length === 0) return null;
  const overrideSet = new Set(overrides);
  return (
    <PageRows>
      {entries.map(([key, raw]) => (
        <RuntimeFieldRow
          key={key}
          fieldKey={key}
          rawProperty={raw}
          values={values}
          overridden={overrideSet.has(key)}
          disabled={disabled}
          busy={busyKey !== undefined}
          onPatch={onPatch}
          localized={describe?.(key)}
        />
      ))}
    </PageRows>
  );
}

function RuntimeFieldRow({
  fieldKey,
  rawProperty,
  values,
  overridden,
  disabled,
  busy,
  onPatch,
  localized,
}: {
  fieldKey: string;
  rawProperty: unknown;
  values: Record<string, AgentRuntimeValue>;
  overridden: boolean;
  disabled: boolean;
  busy: boolean;
  onPatch: (patch: Record<string, AgentRuntimePatchValue>) => void;
  localized: RuntimeFieldText | undefined;
}) {
  const { t } = useI18n();
  const labelId = useId();
  const prop = isRecord(rawProperty) ? rawProperty : {};
  const meta = isRecord(prop._meta) ? prop._meta : undefined;
  const rawWhen = meta?.[ENABLED_WHEN];
  const conditionUnmet =
    isRecord(rawWhen) &&
    typeof rawWhen.key === "string" &&
    (typeof rawWhen.equals === "boolean" ||
      typeof rawWhen.equals === "number" ||
      typeof rawWhen.equals === "string") &&
    values[rawWhen.key] !== rawWhen.equals;
  const rawScope = meta?.[APPLY_SCOPE];
  const scopeText =
    typeof rawScope === "string" && SCOPES.has(rawScope)
      ? t(`settings.harness.runtime.scope.${rawScope}`)
      : undefined;
  const danger = meta?.[DANGER] === true;
  const controlDisabled = disabled || busy || conditionUnmet;

  const label =
    localized?.title ?? (typeof prop.title === "string" ? prop.title : undefined) ?? fieldKey;
  const descriptionText =
    localized?.description ?? (typeof prop.description === "string" ? prop.description : undefined);
  const current = values[fieldKey] ?? (prop.default as AgentRuntimeValue | undefined);
  const stringOptions =
    prop.type === "string"
      ? optionsOf({
          type: "string",
          ...(Array.isArray(prop.oneOf) ? { oneOf: prop.oneOf as Choice[] } : {}),
          ...(Array.isArray(prop.enum) ? { enum: prop.enum as string[] } : {}),
        })
      : undefined;
  const isBoolean = prop.type === "boolean";
  const isInteger = prop.type === "integer";
  const isStringSelect =
    prop.type === "string" && stringOptions !== undefined && stringOptions.length > 0;
  const isSupported = isBoolean || isInteger || isStringSelect;
  const optByVal = stringOptions ? new Map(stringOptions.map((o) => [o.value, o])) : undefined;

  return (
    <PageRow
      label={label}
      labelId={labelId}
      description={
        <span data-slot="runtime-description">
          {descriptionText !== undefined ? <span>{descriptionText}</span> : null}
          {!isSupported ? (
            <span data-slot="runtime-meta-note">
              {t("settings.harness.runtime.unsupportedField")}
            </span>
          ) : null}
          {scopeText !== undefined || danger ? (
            <span data-slot="runtime-tags">
              {danger ? (
                <span data-slot="option-tag" data-tone="attention">
                  {t("config.caution")}
                </span>
              ) : null}
              {scopeText !== undefined ? <span data-slot="runtime-scope">{scopeText}</span> : null}
            </span>
          ) : null}
        </span>
      }
    >
      <div data-slot="runtime-control">
        {overridden && isSupported ? (
          <Button
            type="button"
            data-variant="ghost"
            aria-label={t("settings.harness.runtime.resetField", { field: label })}
            disabled={disabled || busy}
            onClick={() => onPatch({ [fieldKey]: null })}
          >
            {t("settings.harness.runtime.reset")}
          </Button>
        ) : null}
        {isBoolean ? (
          <Switch
            aria-labelledby={labelId}
            checked={current === true}
            disabled={controlDisabled}
            onCheckedChange={(checked) => onPatch({ [fieldKey]: checked === true })}
          >
            <SwitchThumb />
          </Switch>
        ) : isInteger ? (
          <RuntimeIntegerInput
            labelId={labelId}
            value={typeof current === "number" ? current : undefined}
            minimum={typeof prop.minimum === "number" ? prop.minimum : undefined}
            maximum={typeof prop.maximum === "number" ? prop.maximum : undefined}
            multipleOf={typeof prop.multipleOf === "number" ? prop.multipleOf : undefined}
            disabled={controlDisabled}
            onCommit={(next) => onPatch({ [fieldKey]: next })}
          />
        ) : isStringSelect ? (
          <SimpleSelect
            items={stringOptions.map((o) => ({ value: o.value, label: o.label }))}
            value={typeof current === "string" ? current : null}
            ariaLabelledBy={labelId}
            disabled={controlDisabled}
            onChange={(next) => onPatch({ [fieldKey]: next })}
            renderItem={(item) => {
              const opt = optByVal?.get(item.value);
              return opt ? <OptionLabel option={opt} /> : item.label;
            }}
          />
        ) : (
          <code data-slot="reason">{formatReadonlyValue(current)}</code>
        )}
      </div>
    </PageRow>
  );
}

function RuntimeIntegerInput({
  labelId,
  value,
  minimum,
  maximum,
  multipleOf,
  disabled,
  onCommit,
}: {
  labelId: string;
  value: number | undefined;
  minimum: number | undefined;
  maximum: number | undefined;
  multipleOf: number | undefined;
  disabled: boolean;
  onCommit: (next: number) => void;
}) {
  const str = value !== undefined ? String(value) : "";
  const [draft, setDraft] = useState(str);
  useEffect(() => {
    if (!disabled) setDraft(str);
  }, [str, disabled]);

  const commit = () => {
    const trimmed = draft.trim();
    const parsed = Number(trimmed);
    const valid =
      trimmed !== "" &&
      Number.isInteger(parsed) &&
      (minimum === undefined || parsed >= minimum) &&
      (maximum === undefined || parsed <= maximum) &&
      (multipleOf === undefined || parsed % multipleOf === 0);
    if (!valid) return setDraft(str);
    if (parsed !== value) onCommit(parsed);
  };

  return (
    <Input
      type="number"
      data-slot="runtime-integer"
      aria-labelledby={labelId}
      min={minimum}
      max={maximum}
      step={multipleOf ?? 1}
      disabled={disabled}
      value={draft}
      onChange={(e) => setDraft(e.currentTarget.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          commit();
        }
      }}
    />
  );
}
