import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@ui-sdk/react/alert-dialog";
import { Button } from "@ui-sdk/react/button";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/react/dialog";
import { Field, FieldLabel } from "@ui-sdk/react/field";
import { Input } from "@ui-sdk/react/input";
import { type ReactNode, useEffect, useState } from "react";
import type { LocationConfig } from "../api.ts";
import { messageOf } from "../store/core.ts";
import { useI18n } from "./i18n.tsx";

type OpenProps = { open: boolean; onOpenChange: (open: boolean) => void };

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  detail,
  confirmLabel,
  confirmDisabled = false,
  destructive = false,
  onConfirm,
  alternative,
  children,
}: OpenProps & {
  title: string;
  description: string;
  detail?: string;
  confirmLabel: string;
  confirmDisabled?: boolean;
  destructive?: boolean;
  onConfirm: () => unknown;
  alternative?: { label: string; destructive?: boolean; onConfirm: () => unknown } | undefined;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  useEffect(() => {
    if (!open) {
      setBusy(false);
      setProblem(undefined);
    }
  }, [open]);
  const confirm = async (action: () => unknown = onConfirm) => {
    if (busy || (action === onConfirm && confirmDisabled)) return;
    setBusy(true);
    setProblem(undefined);
    try {
      const error = await action();
      if (typeof error === "string" && error !== "") {
        setProblem(error);
        return;
      }
      onOpenChange(false);
    } catch (error) {
      setProblem(messageOf(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <AlertDialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <AlertDialogBackdrop />
      <AlertDialogContent>
        <div data-slot="stack">
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
          {detail !== undefined ? <code data-slot="decision-path">{detail}</code> : null}
          {children}
          {problem !== undefined ? (
            <p data-slot="hint" role="alert">
              {problem}
            </p>
          ) : null}
        </div>
        <div data-slot="row" data-dialog-footer="">
          <AlertDialogClose disabled={busy}>{t("dialog.cancel")}</AlertDialogClose>
          {alternative !== undefined ? (
            <Button
              type="button"
              data-variant={alternative.destructive === true ? "destructive" : "outline"}
              disabled={busy}
              onClick={() => void confirm(alternative.onConfirm)}
            >
              {alternative.label}
            </Button>
          ) : null}
          <Button
            type="button"
            data-variant={destructive ? "destructive" : "solid"}
            disabled={busy || confirmDisabled}
            onClick={() => void confirm()}
          >
            {confirmLabel}
          </Button>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function FormDialog({
  open = true,
  kind,
  title,
  description,
  ready = true,
  submitLabel,
  onSubmit,
  onClose,
  problem,
  children,
}: {
  open?: boolean;
  kind?: string;
  title: ReactNode;
  description?: ReactNode;
  ready?: boolean;
  submitLabel: string;
  onSubmit: () => Promise<boolean>;
  onClose: (saved: boolean) => void;
  problem?: ReactNode;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [thrown, setThrown] = useState<string | undefined>();
  useEffect(() => {
    if (!open) {
      setBusy(false);
      setThrown(undefined);
    }
  }, [open]);
  const submit = async () => {
    if (!ready || busy) return;
    setBusy(true);
    setThrown(undefined);
    try {
      if (await onSubmit()) onClose(true);
    } catch (error) {
      setThrown(messageOf(error));
    } finally {
      setBusy(false);
    }
  };
  const said = problem ?? thrown;
  return (
    <Dialog open={open} onOpenChange={(next) => !next && !busy && onClose(false)}>
      <DialogBackdrop />
      <DialogContent data-kind={kind}>
        <DialogTitle>{title}</DialogTitle>
        {description !== undefined ? <DialogDescription>{description}</DialogDescription> : null}
        <form
          data-slot="stack"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          {children}
          {typeof said === "string" ? (
            <p data-slot="hint" role="alert">
              {said}
            </p>
          ) : (
            said
          )}
          <div data-slot="row" data-dialog-footer="">
            <DialogClose disabled={busy}>{t("dialog.cancel")}</DialogClose>
            <Button data-variant="solid" type="submit" disabled={!ready || busy}>
              {submitLabel}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export type RemoteLocation = LocationConfig & { kind: "remote" };

export type LocationDialogProps = OpenProps & {
  editing?: RemoteLocation | undefined;
  existingIds?: ReadonlySet<string> | undefined;
  onSave: (location: LocationConfig) => unknown;
};

const uniqueLocationId = (rawHost: string, existing?: ReadonlySet<string>): string => {
  const slug =
    rawHost
      .trim()
      .replace(/[^a-zA-Z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "remote";
  const base = `ssh-${slug}`;
  if (existing === undefined || !existing.has(base)) return base;
  let n = 2;
  while (existing.has(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
};

export function LocationDialog({
  open,
  onOpenChange,
  editing,
  existingIds,
  onSave,
}: LocationDialogProps) {
  const { t } = useI18n();
  const [name, setName] = useState("");
  const [host, setHost] = useState("");
  const [command, setCommand] = useState("cycle proxy");
  const [problem, setProblem] = useState<string | undefined>();
  useEffect(() => {
    if (!open) {
      setName("");
      setHost("");
      setCommand("cycle proxy");
      setProblem(undefined);
      return;
    }
    if (editing !== undefined) {
      setName(editing.name);
      setHost(editing.transport.host);
      setCommand(
        (editing.transport.command && editing.transport.command.length > 0
          ? editing.transport.command
          : ["cycle", "proxy"]
        ).join(" "),
      );
    } else {
      setName("");
      setHost("");
      setCommand("cycle proxy");
    }
    setProblem(undefined);
  }, [open, editing]);
  const save = async () => {
    setProblem(undefined);
    const id = editing?.id ?? uniqueLocationId(host, existingIds);
    const error = await onSave({
      id,
      name: name.trim() || host.trim(),
      kind: "remote",
      transport: {
        type: "ssh",
        host: host.trim(),
        command: command.trim().split(/\s+/).filter(Boolean),
      },
    });
    if (typeof error === "string" && error !== "") {
      setProblem(error);
      return false;
    }
    return true;
  };
  return (
    <FormDialog
      open={open}
      title={
        editing !== undefined
          ? t("location.editTitle", { name: editing.name })
          : t("location.addTitle")
      }
      description={t("location.sshNote")}
      ready={host.trim() !== ""}
      submitLabel={editing !== undefined ? t("location.save") : t("location.addSubmit")}
      onSubmit={save}
      onClose={() => onOpenChange(false)}
      problem={problem}
    >
      <Field name="host">
        <FieldLabel>{t("location.address")}</FieldLabel>
        <Input
          autoFocus
          value={host}
          placeholder={t("location.addressHint")}
          onChange={(e) => setHost(e.currentTarget.value)}
        />
      </Field>
      <Field name="name">
        <FieldLabel>{t("location.name")}</FieldLabel>
        <Input
          value={name}
          placeholder={host || t("location.nameHint")}
          onChange={(e) => setName(e.currentTarget.value)}
        />
      </Field>
      <Field name="command">
        <FieldLabel>{t("location.command")}</FieldLabel>
        <Input value={command} onChange={(e) => setCommand(e.currentTarget.value)} />
      </Field>
    </FormDialog>
  );
}
