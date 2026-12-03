import { Button } from "@ui-sdk/react/button";
import { Dialog, DialogBackdrop, DialogContent, DialogTitle } from "@ui-sdk/react/dialog";
import { FieldDescription } from "@ui-sdk/react/field";
import { Input } from "@ui-sdk/react/input";
import { type RefObject, useEffect, useMemo, useState } from "react";
import type { LocationConfig, LocationStatus, VaultProblem } from "../api.ts";
import { VARIABLE_NAME } from "../environments.ts";
import { ConfirmDialog, FormDialog } from "./dialogs.tsx";
import { useI18n } from "./i18n.tsx";
import { ChevronRightIcon } from "./icons.tsx";
import { LocationScope } from "./location-scope.tsx";
import { PageRow, PageRows, ResourceGroup } from "./page-layout.tsx";
import { TextField } from "./page-primitives.tsx";
import { StateBlock } from "./state-block.tsx";
import { useAppState, useAppStore } from "./store-context.tsx";
import { Tip } from "./tip.tsx";

type Problem = { problem: VaultProblem; message?: string | undefined };
const HIDDEN_VALUE = "••••••••";

const useProblemText = (location: LocationConfig) => {
  const { t } = useI18n();
  return (p: Problem) =>
    t(`vault.problem.${p.problem}`, { location: location.name, reason: p.message ?? "" });
};

export function VaultSection(props: {
  locations: LocationConfig[];
  status: Record<string, LocationStatus>;
  locationId: string | undefined;
  onLocationChange: (locationId: string) => void;
  onShowLocations: () => void;
  knownSetup: RefObject<Record<string, boolean>>;
}) {
  return (
    <LocationScope {...props}>
      {(location) => <VaultGroup key={location.id} location={location} />}
    </LocationScope>
  );
}

const usedByKey = (
  environments: readonly { name: string; secrets: readonly { name: string; from?: string }[] }[],
): Map<string, string[]> => {
  const used = new Map<string, string[]>();
  for (const env of environments)
    for (const secret of env.secrets) {
      const key = secret.from ?? secret.name;
      const names = used.get(key) ?? [];
      if (!names.includes(env.name)) used.set(key, [...names, env.name]);
    }
  return used;
};

function VaultGroup({ location }: { location: LocationConfig }) {
  const { t } = useI18n();
  const store = useAppStore();
  const problemText = useProblemText(location);
  const locationId = location.id;
  const read = useAppState((s) => s.vault[locationId]);
  const environments = useAppState((s) => s.environments?.environments);
  const keys = read?.keys;
  const used = useMemo(() => usedByKey(environments ?? []), [environments]);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | undefined>();
  const [editing, setEditing] = useState<string | "new" | undefined>();
  const [removing, setRemoving] = useState<string | undefined>();

  useEffect(() => {
    void store.loadVault(locationId);
  }, [store, locationId]);

  return (
    <>
      <ResourceGroup
        lead={t("vault.lead", { location: location.name })}
        items={keys}
        error={read?.error}
        onRetry={() => void store.loadVault(locationId)}
        says={{
          loading: t("vault.loading"),
          unreadable: t("vault.unreadable"),
          retry: t("vault.retry"),
          empty: t("vault.empty"),
        }}
        add={{ label: t("vault.add"), onAdd: () => setEditing("new") }}
      >
        {(items) => {
          const shown = items.filter((k) => k.toLowerCase().includes(query.trim().toLowerCase()));
          return (
            <>
              <Input
                type="search"
                data-kind="vault-search"
                aria-label={t("vault.search")}
                placeholder={t("vault.search")}
                autoComplete="off"
                spellCheck={false}
                value={query}
                onChange={(e) => setQuery(e.currentTarget.value)}
              />
              {shown.length === 0 ? (
                <StateBlock size="inline" align="start" tone="empty" title={t("vault.noMatch")} />
              ) : (
                <PageRows>
                  {shown.map((key) => {
                    const names = used.get(key);
                    return (
                      <PageRow
                        key={key}
                        label={key}
                        description={
                          <span data-slot="connector-status">
                            {names
                              ? t("vault.usedBy", { names: names.join(", ") })
                              : t("vault.unused")}
                          </span>
                        }
                      >
                        <Tip label={t("vault.open", { name: key })}>
                          <Button data-variant="ghost" onClick={() => setSelected(key)}>
                            <ChevronRightIcon />
                          </Button>
                        </Tip>
                      </PageRow>
                    );
                  })}
                </PageRows>
              )}
            </>
          );
        }}
      </ResourceGroup>
      {selected !== undefined ? (
        <Dialog open onOpenChange={(open) => !open && setSelected(undefined)}>
          <DialogBackdrop />
          <DialogContent data-kind="vault-detail">
            <DialogTitle>{selected}</DialogTitle>
            <dl data-slot="vault-fields">
              <div>
                <dt>{t("vault.detail.name")}</dt>
                <dd data-slot="vault-mono">{selected}</dd>
              </div>
              <div>
                <dt>{t("vault.detail.value")}</dt>
                <dd role="img" aria-label={t("vault.detail.hidden")}>
                  {HIDDEN_VALUE}
                </dd>
              </div>
              <div>
                <dt>{t("vault.detail.usedBy")}</dt>
                <dd>{(used.get(selected) ?? []).join(", ") || t("vault.unused")}</dd>
              </div>
            </dl>
            <div data-slot="row" data-dialog-footer="">
              <Button
                data-variant="destructive"
                onClick={() => {
                  setRemoving(selected);
                  setSelected(undefined);
                }}
              >
                {t("vault.detail.remove")}
              </Button>
              <span data-slot="spacer" />
              <Button
                data-variant="outline"
                onClick={() => {
                  setEditing(selected);
                  setSelected(undefined);
                }}
              >
                {t("vault.detail.edit")}
              </Button>
              <Button data-variant="solid" autoFocus onClick={() => setSelected(undefined)}>
                {t("vault.detail.done")}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      ) : null}
      {editing !== undefined ? (
        <VaultFormDialog
          location={location}
          existing={keys ?? []}
          editing={editing === "new" ? undefined : editing}
          onDone={() => setEditing(undefined)}
        />
      ) : null}
      {removing !== undefined ? (
        <ConfirmDialog
          open
          onOpenChange={(open) => !open && setRemoving(undefined)}
          title={t("vault.removeTitle", { name: removing })}
          description={t("vault.removeDescription", { location: location.name })}
          confirmLabel={t("vault.removeConfirm")}
          destructive
          onConfirm={async () => {
            const answer = await store.removeVaultItem(locationId, removing);
            return "problem" in answer ? problemText(answer) : undefined;
          }}
        />
      ) : null}
    </>
  );
}

function VaultFormDialog(props: {
  location: LocationConfig;
  existing: readonly string[];
  editing: string | undefined;
  onDone: () => void;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const problemText = useProblemText(props.location);
  const [name, setName] = useState(props.editing ?? "");
  const [value, setValue] = useState("");
  const [problem, setProblem] = useState<Problem | undefined>();

  const key = name.trim();
  const replacing = props.editing !== undefined || props.existing.includes(key);

  return (
    <FormDialog
      kind="vault-form"
      title={
        props.editing === undefined
          ? t("vault.form.addTitle")
          : t("vault.form.editTitle", { name: props.editing })
      }
      ready={VARIABLE_NAME.test(key) && value !== ""}
      submitLabel={t(props.editing === undefined ? "vault.form.create" : "vault.form.save")}
      onSubmit={async () => {
        setProblem(undefined);
        const answer = await store.setVaultItem(props.location.id, key, value);
        if ("done" in answer) return true;
        setProblem(answer);
        return false;
      }}
      onClose={props.onDone}
      problem={problem !== undefined ? problemText(problem) : undefined}
    >
      {props.editing !== undefined ? (
        <div data-slot="vault-name">
          <span data-slot="vault-name-label">{t("vault.form.name")}</span>
          <span data-slot="vault-mono">{props.editing}</span>
        </div>
      ) : (
        <TextField
          name="name"
          label={t("vault.form.name")}
          hint={t("vault.form.nameHint")}
          invalid={key !== "" && !VARIABLE_NAME.test(key)}
          autoFocus
          spellCheck={false}
          autoComplete="off"
          autoCapitalize="off"
          value={name}
          placeholder={t("vault.form.namePlaceholder")}
          onChange={(e) => setName(e.currentTarget.value)}
        >
          {replacing ? (
            <FieldDescription role="status">
              {t("vault.form.exists", { name: key })}
            </FieldDescription>
          ) : null}
        </TextField>
      )}
      <TextField
        name="value"
        label={t("vault.form.value")}
        hint={t(props.editing !== undefined ? "vault.form.valueReplace" : "vault.form.valueHint", {
          location: props.location.name,
        })}
        type="password"
        autoFocus={props.editing !== undefined}
        autoComplete="off"
        spellCheck={false}
        value={value}
        onChange={(e) => setValue(e.currentTarget.value)}
      />
    </FormDialog>
  );
}
