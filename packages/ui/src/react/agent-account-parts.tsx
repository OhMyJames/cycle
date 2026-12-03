import { Button } from "@ui-sdk/react/button";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/react/dialog";
import { Field, FieldDescription, FieldLabel } from "@ui-sdk/react/field";
import { useEffect, useRef, useState } from "react";
import type { AgentAuthMode, AgentAuthProblemReason, AgentSetupSnapshot } from "../api.ts";
import { useI18n } from "./i18n.tsx";
import { CommandCopyRow, TextField } from "./page-primitives.tsx";
import { StateBlock } from "./state-block.tsx";
import { useAppStore } from "./store-context.tsx";

export type Translate = ReturnType<typeof useI18n>["t"];
export type FormatDate = ReturnType<typeof useI18n>["date"];

export type SignInModalState =
  | { kind: "starting" }
  | {
      kind: "active";
      flowId: string;
      mode: AgentAuthMode;
      hasUrl: boolean;
      host?: string | undefined;
      userCode?: string | undefined;
    }
  | { kind: "error"; reason: AgentAuthProblemReason };

const AUTH_ERRORS = new Set([
  "binary_unavailable",
  "auth_in_progress",
  "parse_failed",
  "invalid_code",
  "expired",
  "cancelled",
  "process_failed",
  "timeout",
  "unsupported_mode",
  "untrusted_url",
  "disconnected",
]);

export const authErrorText = (reason: AgentAuthProblemReason, t: Translate): string =>
  t(`settings.harness.auth.error.${AUTH_ERRORS.has(reason) ? reason : "failed"}`);

const PRIMARY_STATE_KEY: Record<string, string> = {
  signed_out: "signedOut",
  signing_in: "signingIn",
  signing_out: "signingOut",
  binary_unavailable: "unavailable",
};

export const accountPrimaryLabel = ({ auth }: AgentSetupSnapshot, t: Translate): string =>
  auth.state === "signed_in"
    ? (auth.account?.email ?? t("settings.harness.account.signedIn"))
    : t(`settings.harness.account.${PRIMARY_STATE_KEY[auth.state] ?? "unknown"}`);

export const accountSubtitle = (
  { auth }: AgentSetupSnapshot,
  t: Translate,
  date: FormatDate,
): string =>
  [
    auth.state === "auth_unknown" && auth.unknownReason !== undefined
      ? t(`settings.harness.account.unknownReason.${auth.unknownReason}`)
      : t(`settings.harness.account.method.${auth.method}`),
    auth.account?.plan,
    auth.account?.organization,
    auth.account?.expiresAt !== undefined
      ? t("settings.harness.account.expires", {
          when: date(auth.account.expiresAt, { dateStyle: "medium" }),
        })
      : undefined,
    auth.account?.tierObservedAt !== undefined
      ? t("settings.harness.account.tierObserved", {
          when: date(auth.account.tierObservedAt, { dateStyle: "short", timeStyle: "short" }),
        })
      : undefined,
    auth.viaEnv !== undefined
      ? t("settings.harness.account.viaEnv", { name: auth.viaEnv })
      : undefined,
  ]
    .filter((p): p is string => p !== undefined)
    .join(" · ");

export function AgentSignInDialog({
  state,
  agentName,
  locationName,
  loginCommand,
  copiedLogin,
  onCopyLogin,
  onOpenBrowser,
  onSubmitCode,
  onRetry,
  onClose,
}: {
  state: SignInModalState | undefined;
  agentName: string;
  locationName: string;
  loginCommand: string;
  copiedLogin: boolean;
  onCopyLogin: () => void;
  onOpenBrowser: (flowId: string) => Promise<boolean>;
  onSubmitCode: (
    flowId: string,
    code: string,
  ) => Promise<{ ok: true } | { ok: false; reason: AgentAuthProblemReason }>;
  onRetry: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const store = useAppStore();
  const [code, setCode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<AgentAuthProblemReason | undefined>();
  const [copiedDeviceCode, setCopiedDeviceCode] = useState(false);
  const [openFailed, setOpenFailed] = useState(false);

  const flowId = state?.kind === "active" ? state.flowId : undefined;
  const flowIdRef = useRef(flowId);
  flowIdRef.current = flowId;
  const stateKind = state?.kind;
  useEffect(() => {
    void flowId;
    void stateKind;
    setCode("");
    setSubmitting(false);
    setSubmitError(undefined);
    setCopiedDeviceCode(false);
    setOpenFailed(false);
  }, [flowId, stateKind]);

  const submit = async () => {
    if (state?.kind !== "active" || submitting || code.trim() === "") return;
    const targetFlowId = state.flowId;
    setSubmitting(true);
    setSubmitError(undefined);
    const answer = await onSubmitCode(targetFlowId, code.trim());
    if (flowIdRef.current !== targetFlowId) return;
    setSubmitting(false);
    if (!answer.ok) setSubmitError(answer.reason);
  };

  return (
    <Dialog open={state !== undefined} onOpenChange={(open) => !open && onClose()}>
      <DialogBackdrop />
      <DialogContent>
        <div data-slot="stack">
          <DialogTitle>{t("settings.harness.auth.title", { agent: agentName })}</DialogTitle>
          {state?.kind === "starting" ? (
            <DialogDescription>
              {t("settings.harness.auth.starting", { location: locationName })}
            </DialogDescription>
          ) : state?.kind === "error" ? (
            <StateBlock
              size="inline"
              align="start"
              tone="error"
              title={authErrorText(state.reason, t)}
              action={{ label: t("settings.harness.auth.retry"), onAction: onRetry }}
            />
          ) : state?.kind === "active" ? (
            <>
              {state.hasUrl && state.host !== undefined ? (
                <DialogDescription>
                  {t("settings.harness.auth.openHost", { host: state.host })}
                </DialogDescription>
              ) : null}
              {state.mode === "device_code" && state.userCode !== undefined ? (
                <Field name="device-code">
                  <FieldLabel>{t("settings.harness.auth.deviceCodeLabel")}</FieldLabel>
                  <CommandCopyRow
                    code={state.userCode}
                    codeSlot="harness-device-code"
                    copied={copiedDeviceCode}
                    copyLabel={t("settings.harness.auth.copyCode")}
                    onCopy={() =>
                      void store
                        .copyText(state.userCode ?? "")
                        .then((ok) => ok && setCopiedDeviceCode(true))
                    }
                  />
                  {state.host !== undefined ? (
                    <FieldDescription>
                      {t("settings.harness.auth.waitingDevice", { host: state.host })}
                    </FieldDescription>
                  ) : null}
                </Field>
              ) : null}
              {state.hasUrl ? (
                <div data-slot="row">
                  <Button
                    type="button"
                    data-variant="solid"
                    onClick={() => {
                      const target = state.flowId;
                      setOpenFailed(false);
                      void onOpenBrowser(target).then((opened) => {
                        if (flowIdRef.current === target) setOpenFailed(!opened);
                      });
                    }}
                  >
                    {t("settings.harness.auth.openBrowser")}
                  </Button>
                </div>
              ) : null}
              {openFailed ? (
                <p data-slot="hint" role="alert">
                  {t("settings.harness.auth.openFailed")}
                </p>
              ) : null}
              {state.mode === "browser" ? (
                <p data-slot="hint" role="status">
                  {t("settings.harness.auth.waitingBrowser")}
                </p>
              ) : null}
              {state.mode === "code" ? (
                <form
                  data-slot="stack"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void submit();
                  }}
                >
                  <TextField
                    name="auth-code"
                    label={t("settings.harness.auth.codeLabel")}
                    hint={t("settings.harness.auth.codeHint")}
                    value={code}
                    placeholder={t("settings.harness.auth.codePlaceholder")}
                    autoComplete="off"
                    disabled={submitting}
                    onChange={(e) => setCode(e.currentTarget.value)}
                  />
                  {submitError !== undefined ? (
                    <p data-slot="hint" role="alert">
                      {authErrorText(submitError, t)}
                    </p>
                  ) : null}
                  <div data-slot="row">
                    <Button
                      type="submit"
                      data-variant="solid"
                      disabled={submitting || code.trim() === ""}
                    >
                      {t(
                        submitting
                          ? "settings.harness.auth.submitting"
                          : "settings.harness.auth.submit",
                      )}
                    </Button>
                  </div>
                </form>
              ) : null}
            </>
          ) : null}
          <div data-slot="harness-auth-fallback">
            <p data-slot="hint">
              {t("settings.harness.auth.fallbackLabel", { location: locationName })}
            </p>
            <CommandCopyRow
              code={loginCommand}
              copied={copiedLogin}
              copyLabel={t("settings.harness.account.copyLogin")}
              onCopy={onCopyLogin}
            />
          </div>
        </div>
        <div data-slot="row" data-dialog-footer="">
          <DialogClose>{t("dialog.cancel")}</DialogClose>
        </div>
      </DialogContent>
    </Dialog>
  );
}
