import { Button } from "@ui-sdk/react/button";
import { Popover, PopoverContent, PopoverTrigger } from "@ui-sdk/react/popover";
import { MotionGlobalConfig, useMotionValue, useReducedMotion, useSpring } from "motion/react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { FileSearch, PlanUsage, SendVia } from "../api.ts";
import {
  type Accepts,
  ATTACHMENT_LIMITS,
  type AttachmentKind,
  type AttachmentProblem,
  base64Bytes,
  canAdd,
  IMAGE_TYPES,
  isImageType,
  isPdfBytes,
  kindOf,
  textOfBytes,
  textType,
} from "../attachments.ts";
import { fileUri, type Mention, NOT_RECALLING, type Recall, recall, sentTexts } from "../draft.ts";
import {
  mentionableSessions,
  mentionQuery,
  mentionRow,
  sessionLabel,
  sessionUri,
} from "../mention.ts";
import type { ContextState, Status } from "../model/conversation.ts";
import { type PlanItem, type QueuedPrompt, textOf } from "../model/index.ts";
import { commandText, filterCommands, slashQuery } from "../slash.ts";
import { optionsOf, propertiesOf } from "./config-form.tsx";
import { ContextDetails, planRowsOf } from "./context-details.tsx";
import { useI18n } from "./i18n.tsx";
import { AttachIcon, CloseIcon, PlusIcon, SendIcon, StopIcon } from "./icons.tsx";
import { Lightbox, type LightboxImage } from "./lightbox.tsx";
import { type InputHandle, type InputKey, MarkdownInput } from "./markdown-input.tsx";
import { optionId, PickerMenu, type PickerRow } from "./picker-menu.tsx";
import { PlanStrip } from "./plan.tsx";
import { sessionTitle } from "./session-list.tsx";
import { SettingChips, type SettingsOf } from "./setting-chips.tsx";
import { MOD } from "./sidebar.tsx";
import { useAppState, useAppStore } from "./store-context.tsx";
import { Tip } from "./tip.tsx";

export type ComposerProps = {
  locationId: string;
  sessionId?: string | undefined;
  sessionKey: string;
  enabled: boolean;
  connected: boolean;
  activity: Status;
  canAttach?: boolean;
  canAttachFiles?: boolean;
  canSteer?: boolean;
  onSent?: () => void;
  settings?: SettingsOf | undefined;
  onSetting?: (key: string, value: string) => unknown;
  blocked?: string | undefined;
  placeholder?: string | undefined;
  blank?: boolean;
  plan?: PlanItem | undefined;
  context?: ContextState | undefined;
  planUsage?: PlanUsage | undefined;
};

const NONE: never[] = [];

const MENTION_DELAY = 120;

const toBase64 = async (file: File): Promise<string> => {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
};

const previewOf = (prompt: QueuedPrompt): { text: string; images: number; files: number } => ({
  text: textOf(prompt.prompt).replace(/\s+/g, " ").trim(),
  images: prompt.prompt.filter((b) => b.type === "image").length,
  files: prompt.prompt.filter((b) => b.type === "resource").length,
});

type AttachVia = "button" | "paste" | "drop";

const refusalOf = (p: AttachmentProblem): "type" | "too_large" | "too_many" =>
  p.reason === "type" ? "type" : p.reason === "too-many" ? "too_many" : "too_large";

export const composerInput = (): HTMLElement | null =>
  document.querySelector<HTMLElement>('[data-slot="composer"] [data-slot="composer-input"]');

export function Composer({
  locationId,
  sessionId,
  sessionKey,
  enabled,
  connected,
  activity,
  canAttach = false,
  canAttachFiles = false,
  canSteer = false,
  onSent,
  settings,
  onSetting,
  blocked,
  placeholder: told,
  blank = false,
  plan,
  context,
  planUsage,
}: ComposerProps) {
  const { t, number, date } = useI18n();
  const store = useAppStore();
  const draft = useSyncExternalStore(store.drafts.subscribe, () => store.drafts.get(sessionKey));
  const working = activity !== "idle";
  const queue = useAppState((s) => s.views[sessionKey]?.conversation.queue ?? NONE);
  const commands = useAppState((s) => s.views[sessionKey]?.conversation.commands ?? NONE);
  const suggestion = useAppState((s) =>
    s.preferences?.promptSuggestions === false
      ? undefined
      : s.views[sessionKey]?.conversation.suggestion,
  );
  const permissionWaits = useAppState((s) => (s.views[sessionKey]?.permissions.length ?? 0) > 0);
  const draining = useAppState((s) => s.daemonDraining[locationId]);
  const { text, attachments, kept } = draft;
  const capabilities = useAppState((s) => s.status[locationId]?.capabilities);
  const canQueue = capabilities?.queue === true;
  const steers = working && canQueue && canSteer && capabilities?.steer === true;
  const canFind =
    connected && (blank ? capabilities?.filesInFolder === true : capabilities?.files === true);
  const canMentionSessions = connected && capabilities?.sessionMentions === true;
  const sessions = useAppState((s) => s.sessions[locationId] ?? NONE);
  const recalled = useRef<Recall>(NOT_RECALLING);
  const [problem, setProblem] = useState<string | undefined>();
  const [dropping, setDropping] = useState(false);
  const [wrapped, setWrapped] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLDivElement>(null);
  const input = useRef<InputHandle | null>(null);
  const sessionTarget = useMemo(
    () => (!blank && sessionId !== undefined ? { locationId, sessionId } : undefined),
    [blank, locationId, sessionId],
  );
  const focusAsked = useAppState((s) => s.composerFocus);
  useEffect(() => {
    if (focusAsked > 0 && root.current?.closest("[inert]") === null) input.current?.focus();
  }, [focusAsked]);
  const menuId = useId();
  const [typed, setTyped] = useState<{ slash?: string | undefined; mention?: string | undefined }>(
    {},
  );
  const [dismissed, setDismissed] = useState<string | undefined>();
  const [pointed, setPointed] = useState<{ query: string | undefined; index: number }>({
    query: undefined,
    index: 0,
  });
  const [found, setFound] = useState<
    { query: string; result: FileSearch | undefined } | undefined
  >();
  useEffect(() => {
    const query = typed.mention;
    if (query === undefined || !canFind) {
      setFound(undefined);
      return;
    }
    let current = true;
    const timer = setTimeout(() => {
      void store.searchFiles(query, sessionTarget).then((result) => {
        if (current) setFound({ query, result });
      });
    }, MENTION_DELAY);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [typed.mention, canFind, store, sessionTarget]);
  const commandRows: PickerRow[] =
    typed.slash === undefined
      ? []
      : filterCommands(commands, typed.slash).map((command) => ({
          key: command.name,
          name: `/${command.name}`,
          ...(command.hint !== undefined ? { hint: command.hint } : {}),
          description: command.description,
        }));
  const hits =
    typed.mention !== undefined && found?.query === typed.mention
      ? (found.result?.entries ?? [])
      : [];
  const filesAnswered = !canFind || found?.query === typed.mention;
  const others =
    typed.mention !== undefined && canMentionSessions && filesAnswered
      ? mentionableSessions(
          sessions,
          typed.mention,
          {
            locationId,
            sessionId: blank ? undefined : sessionKey.slice(locationId.length + 1),
          },
          sessionTitle,
        )
      : [];
  const grouped = others.length > 0;
  const mentionRows: PickerRow[] = [
    ...hits.map((hit) => {
      const row = mentionRow(hit.path, hit.kind);
      return {
        key: hit.path,
        name: row.name,
        description: row.folder,
        ...(grouped ? { group: t("composer.mentions.files") } : {}),
      };
    }),
    ...others.map((other) => ({
      key: `session:${other.sessionId}`,
      name: sessionTitle(other),
      description: other.cwd.split("/").filter(Boolean).at(-1) ?? other.cwd,
      group: t("composer.mentions.sessions"),
      kind: "session",
    })),
  ];
  const commandQuery = typed.slash === undefined ? undefined : `/${typed.slash}`;
  const mentionQueryText = typed.mention === undefined ? undefined : `@${typed.mention}`;
  const kind: "command" | "mention" | undefined =
    commandRows.length > 0 && commandQuery !== dismissed
      ? "command"
      : mentionRows.length > 0 && mentionQueryText !== dismissed
        ? "mention"
        : undefined;
  const rows = kind === "command" ? commandRows : kind === "mention" ? mentionRows : [];
  const query = kind === "command" ? commandQuery : mentionQueryText;
  const menuOpen = kind !== undefined;
  const chosen = pointed.query === query ? pointed.index : 0;
  const active = Math.min(chosen, Math.max(rows.length - 1, 0));
  const nothingFound =
    kind === undefined &&
    typed.mention !== undefined &&
    found?.query === typed.mention &&
    found.result !== undefined &&
    (typed.mention !== "" || found.result.truncated !== true) &&
    mentionRows.length === 0 &&
    mentionQueryText !== dismissed;
  const lookAtCaret = () => {
    const caret = input.current?.caret();
    setTyped({
      slash: caret === undefined ? undefined : slashQuery(caret.before, caret.first),
      mention: caret === undefined ? undefined : mentionQuery(caret.before),
    });
  };
  const pick = (index: number) => {
    if (kind === "command") {
      const command = commands.find((c) => c.name === commandRows[index]?.key);
      if (command === undefined) return;
      input.current?.replaceBeforeCaret((typed.slash?.length ?? 0) + 1, commandText(command));
      store.track("slash_command_used", {});
    } else if (kind === "mention") {
      const hit = hits[index];
      const other = others[index - hits.length];
      const root = found?.result?.root;
      let mention: Mention;
      if (hit !== undefined && root !== undefined) {
        mention = {
          path: hit.path,
          kind: hit.kind,
          uri: fileUri(root, hit.path, hit.kind),
          name: mentionRow(hit.path, hit.kind).name.replace(/\/$/, ""),
        };
      } else if (other !== undefined) {
        const title = sessionTitle(other);
        mention = {
          path: sessionLabel(title),
          kind: "session",
          uri: sessionUri(other.sessionId),
          name: title,
        };
      } else return;
      input.current?.replaceBeforeCaret((typed.mention?.length ?? 0) + 1, "", mention);
      store.drafts.addMention(sessionKey, mention);
      store.track("mention_picked", { kind: mention.kind });
    }
    input.current?.focus();
  };
  const canSend =
    enabled &&
    connected &&
    blocked === undefined &&
    (!working || canQueue) &&
    (text.trim() !== "" || attachments.length > 0 || kept.length > 0);
  const offered =
    text === "" && !working && enabled && connected && blocked === undefined
      ? suggestion
      : undefined;
  const placeholder =
    told ??
    (!enabled
      ? t("conversation.loading")
      : activity === "requires_action"
        ? t("step.approval")
        : working
          ? t(
              steers
                ? "composer.placeholder.steer"
                : canQueue
                  ? "composer.placeholder.working"
                  : "composer.placeholder.busy",
              { key: QUEUE_KEY },
            )
          : (offered ?? t("composer.placeholder.idle")));

  const hasAttachments = attachments.length > 0 || kept.length > 0;
  const showQueue = working && canQueue;
  const showSend = !working || steers || !canQueue;
  const hasNewline = text.includes("\n");
  const textRef = useRef(text);
  textRef.current = text;

  const measureWrap = useRef(() => {
    const field = fieldRef.current;
    if (field === null || textRef.current === "") return;
    const inputEl = field.querySelector<HTMLElement>('[data-slot="composer-input"]');
    if (inputEl === null || inputEl.scrollHeight === 0) return;
    const style = getComputedStyle(inputEl);
    const lineHeight = Number.parseFloat(style.lineHeight) || 21;
    const paddingY =
      (Number.parseFloat(style.paddingTop) || 0) + (Number.parseFloat(style.paddingBottom) || 0);
    const contentHeight = inputEl.scrollHeight - paddingY;
    if (contentHeight > Math.ceil(lineHeight * 1.45)) setWrapped(true);
  });

  useLayoutEffect(() => {
    if (text === "") {
      if (wrapped) setWrapped(false);
      return;
    }
    if (wrapped || hasNewline || hasAttachments) return;
    measureWrap.current();
  }, [text, wrapped, hasNewline, hasAttachments]);

  useEffect(() => {
    if (wrapped || hasNewline || hasAttachments) return;
    const field = fieldRef.current;
    if (field === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => measureWrap.current());
    observer.observe(field);
    return () => observer.disconnect();
  }, [wrapped, hasNewline, hasAttachments]);

  const expanded = hasAttachments || hasNewline || wrapped;

  const megabytes = (bytes: number) =>
    number(bytes / 1048576, { style: "unit", unit: "megabyte", maximumFractionDigits: 0 });
  const sizeOf = (bytes: number) =>
    bytes < 1048576
      ? number(Math.max(1, Math.round(bytes / 1024)), { style: "unit", unit: "kilobyte" })
      : number(bytes / 1048576, { style: "unit", unit: "megabyte", maximumFractionDigits: 1 });
  const [preview, setPreview] = useState<{ id: string; open: boolean } | undefined>();
  const alt = t("image.alt.attached");
  const previewable = useMemo(
    () =>
      attachments.flatMap((a): (LightboxImage & { id: string })[] =>
        a.kind === "image" && isImageType(a.type)
          ? [
              {
                id: a.id,
                src: `data:${a.type};base64,${a.data}`,
                type: a.type,
                data: a.data,
                name: a.name,
                alt,
              },
            ]
          : [],
      ),
    [attachments, alt],
  );
  const previewIndex = previewable.findIndex((each) => each.id === preview?.id);
  const accepts: Accepts = { images: canAttach, files: canAttachFiles };
  const attachable = canAttach || canAttachFiles;
  const say = (p: AttachmentProblem): string => {
    switch (p.reason) {
      case "type":
        return t(
          !canAttachFiles
            ? "composer.problem.type"
            : canAttach
              ? "composer.problem.typeFiles"
              : "composer.problem.typeNoImages",
          { name: p.name },
        );
      case "block-too-large":
        return t("composer.problem.blockTooLarge", {
          name: p.name,
          limit: megabytes(ATTACHMENT_LIMITS.blockBytes),
        });
      case "prompt-too-large":
        return t("composer.problem.promptTooLarge", {
          limit: megabytes(ATTACHMENT_LIMITS.promptBytes),
        });
      case "too-many":
        return t("composer.problem.tooMany", { count: ATTACHMENT_LIMITS.blocks - 1 });
    }
  };

  const attach = async (files: File[], via: AttachVia) => {
    if (!attachable || files.length === 0) return;
    const generation = store.drafts.generation(sessionKey);
    const now = () => store.drafts.get(sessionKey).attachments;
    let first: string | undefined;
    const refuse = (p: AttachmentProblem) => {
      first ??= say(p);
      store.track("attachment_refused", { reason: refusalOf(p) });
    };
    for (const file of files) {
      const next = { name: file.name, type: file.type, bytes: file.size };
      const refused = canAdd(now(), next, accepts);
      if (refused !== undefined) {
        refuse(refused);
        continue;
      }
      const kind: AttachmentKind = kindOf(next);
      try {
        let data: string;
        let type: string;
        let bytes: number;
        if (kind === "text") {
          const text = textOfBytes(new Uint8Array(await file.arrayBuffer()));
          if (store.drafts.generation(sessionKey) !== generation) return;
          if (text === undefined) {
            refuse({ reason: "type", name: file.name });
            continue;
          }
          data = text;
          type = textType(file.type);
          bytes = new TextEncoder().encode(text).length;
        } else {
          if (kind === "pdf" && !isPdfBytes(new Uint8Array(await file.slice(0, 5).arrayBuffer()))) {
            if (store.drafts.generation(sessionKey) !== generation) return;
            refuse({ reason: "type", name: file.name });
            continue;
          }
          data = await toBase64(file);
          if (store.drafts.generation(sessionKey) !== generation) return;
          type = kind === "pdf" ? "application/pdf" : file.type;
          bytes = base64Bytes(data) ?? file.size;
        }
        const refusedNow = canAdd(now(), next, accepts);
        if (refusedNow !== undefined) {
          refuse(refusedNow);
          continue;
        }
        store.drafts.setAttachments(sessionKey, [
          ...now(),
          { id: crypto.randomUUID(), name: file.name, kind, type, data, bytes },
        ]);
        store.track("attachment_added", { kind, via });
      } catch {
        first ??= t("composer.problem.unreadable", { name: file.name });
      }
    }
    setProblem(first);
  };

  const send = async (steer: boolean, via: SendVia) => {
    if (!canSend) return;
    recalled.current = NOT_RECALLING;
    setProblem(undefined);
    onSent?.();
    await store.send({
      ...(steer ? { steer: true } : {}),
      via,
      ...(sessionTarget !== undefined ? { target: sessionTarget } : {}),
    });
  };

  const edit = async (queueId: string) => {
    if ((await store.dequeue(queueId, sessionTarget)) !== undefined) {
      input.current?.focus();
    }
  };

  const onKey = (key: InputKey, event: KeyboardEvent): boolean => {
    if (
      (key === "right" || key === "tab") &&
      offered !== undefined &&
      told === undefined &&
      !menuOpen &&
      !event.shiftKey &&
      !event.altKey &&
      !event.metaKey &&
      !event.ctrlKey
    ) {
      store.drafts.setText(sessionKey, offered);
      store.track("prompt_suggestion_accepted", { key: key === "tab" ? "tab" : "arrow" });
      return true;
    }
    if (menuOpen) {
      if (key === "up" || key === "down") {
        setPointed({ query, index: (active + (key === "up" ? rows.length - 1 : 1)) % rows.length });
        return true;
      }
      const complete = kind === "command" && rows[active]?.name === query;
      const plain =
        key === "enter" && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey;
      if (key === "tab" || (plain && !complete)) {
        pick(active);
        return true;
      }
      if (key === "escape") {
        setDismissed(query);
        return true;
      }
      if (key === "enter" && (event.metaKey || event.ctrlKey)) return true;
    }
    if (key === "enter") {
      if (QUEUE_MOD(event) && !event.shiftKey && !event.altKey) {
        if (permissionWaits) return false;
        void send(false, "shortcut");
        return true;
      }
      if (event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return false;
      void send(steers, "enter");
      return true;
    }
    if (key !== "up" && key !== "down") return false;
    if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return false;
    const caret = input.current?.caret();
    if (caret === undefined || (key === "up" ? !caret.first : !caret.last)) return false;
    const items = store.getState().views[sessionKey]?.conversation.items ?? [];
    const found = recall(sentTexts(items), recalled.current, text, key);
    if (found === undefined) return false;
    recalled.current = found.state;
    store.drafts.setText(sessionKey, found.text);
    return true;
  };

  const attachRef = useRef(attach);
  attachRef.current = attach;
  useEffect(() => {
    const el = root.current;
    if (el === null || !attachable) return;
    const hasFiles = (event: globalThis.DragEvent) =>
      Array.from(event.dataTransfer?.types ?? []).includes("Files");
    const over = (event: globalThis.DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      setDropping(true);
    };
    const leave = (event: globalThis.DragEvent) => {
      if (event.relatedTarget instanceof Node && el.contains(event.relatedTarget)) return;
      setDropping(false);
    };
    const drop = (event: globalThis.DragEvent) => {
      setDropping(false);
      if (!hasFiles(event)) return;
      event.preventDefault();
      void attachRef.current(Array.from(event.dataTransfer?.files ?? []), "drop");
    };
    el.addEventListener("dragover", over);
    el.addEventListener("dragleave", leave);
    el.addEventListener("drop", drop);
    return () => {
      el.removeEventListener("dragover", over);
      el.removeEventListener("dragleave", leave);
      el.removeEventListener("drop", drop);
    };
  }, [attachable]);

  const showBlocked = blocked !== undefined && blocked !== "" && connected;
  const hasExtensions =
    plan !== undefined ||
    queue.length > 0 ||
    draining !== undefined ||
    showBlocked ||
    dropping ||
    problem !== undefined;

  const hasChoiceSettings =
    settings !== undefined &&
    onSetting !== undefined &&
    propertiesOf(settings.schema).some(([, property]) => {
      if (property._meta?.["cycle/composer"] === false) return false;
      const choices = optionsOf(property);
      return choices !== undefined && choices.length > 0;
    });
  const hasTools = hasChoiceSettings || context !== undefined;

  const sendName = t(steers ? "composer.steer" : "composer.send");
  const menuLabel = t(
    kind === "command"
      ? "composer.commands.label"
      : canMentionSessions
        ? "composer.mentions.labelWithSessions"
        : "composer.mentions.label",
  );

  return (
    <div data-slot="composer" data-dropping={dropping || undefined} ref={root}>
      {}
      {hasExtensions ? (
        <div data-slot="composer-extensions">
          {plan !== undefined ? (
            <div data-slot="extension-row" data-kind="plan">
              <PlanStrip plan={plan} />
            </div>
          ) : null}
          {queue.length > 0 ? (
            <ul data-slot="queued" aria-label={t("composer.queued.label")}>
              {queue.map((entry) => {
                const preview = previewOf(entry);
                const label =
                  preview.text !== ""
                    ? preview.text
                    : preview.images > 0
                      ? t("composer.queued.images", { count: preview.images })
                      : t("composer.queued.files", { count: preview.files });
                return (
                  <li key={entry.queueId} data-slot="queued-message">
                    <span data-slot="queued-tag">{t("composer.queued.tag")}</span>
                    <span data-slot="queued-text" title={label}>
                      {label}
                    </span>
                    <Button
                      data-variant="ghost"
                      disabled={!connected}
                      aria-label={t("composer.queued.edit", { preview: label })}
                      onClick={() => void edit(entry.queueId)}
                    >
                      {t("composer.queued.editShort")}
                    </Button>
                  </li>
                );
              })}
            </ul>
          ) : null}
          {draining !== undefined ? (
            <div data-slot="extension-row" data-kind="hint" data-update="draining" role="status">
              {draining.forceAt !== undefined && !Number.isNaN(Date.parse(draining.forceAt))
                ? t("composer.updating.until", {
                    time: date(Date.parse(draining.forceAt), {
                      hour: "numeric",
                      minute: "2-digit",
                    }),
                  })
                : t("composer.updating")}
            </div>
          ) : null}
          {showBlocked ? (
            <div data-slot="extension-row" data-kind="hint" role="status">
              {blocked}
            </div>
          ) : null}
          {dropping ? (
            <div data-slot="extension-row" data-kind="drop">
              {t(canAttachFiles ? "composer.dropFiles" : "composer.drop")}
            </div>
          ) : null}
          {problem !== undefined ? (
            <div data-slot="extension-row" data-severity="error" role="alert">
              {problem}
            </div>
          ) : null}
        </div>
      ) : null}

      {}
      <div
        data-slot="composer-box"
        data-multiline={expanded || undefined}
        data-has-attachments={hasAttachments || undefined}
        data-no-lead={!attachable || undefined}
      >
        {}
        {menuOpen ? (
          <PickerMenu
            id={menuId}
            label={menuLabel}
            rows={rows}
            active={active}
            onPick={pick}
            onHover={(index) => setPointed({ query, index })}
          />
        ) : nothingFound ? (
          <div data-slot="picker" role="status">
            {}
            {t(
              typed.mention === ""
                ? "composer.mentions.none"
                : canMentionSessions
                  ? "composer.mentions.emptyWithSessions"
                  : "composer.mentions.empty",
            )}
          </div>
        ) : null}
        {hasAttachments ? (
          <ul data-slot="attachments" aria-label={t("composer.attached")}>
            {kept.map((k) => (
              <li key={k.id} data-slot="attachment" data-kept="">
                <span data-slot="attachment-name">{k.name}</span>
                <button
                  type="button"
                  data-slot="attachment-remove"
                  aria-label={t("composer.remove", { name: k.name })}
                  onClick={() => store.drafts.removeKept(sessionKey, k.id)}
                >
                  <CloseIcon size={11} />
                </button>
              </li>
            ))}
            {attachments.map((a) => (
              <li key={a.id} data-slot="attachment" data-kind={a.kind} title={a.name}>
                {a.kind === "image" ? (
                  <button
                    type="button"
                    data-slot="attachment-open"
                    aria-label={t("image.open", { name: a.name })}
                    onClick={() => setPreview({ id: a.id, open: true })}
                  >
                    <img src={`data:${a.type};base64,${a.data}`} alt="" />
                  </button>
                ) : (
                  <>
                    <AttachIcon size={12} />
                    <span data-slot="attachment-name">{a.name}</span>
                    <span data-slot="attachment-size">{sizeOf(a.bytes)}</span>
                  </>
                )}
                <button
                  type="button"
                  data-slot="attachment-remove"
                  aria-label={t("composer.remove", { name: a.name })}
                  onClick={() =>
                    store.drafts.setAttachments(
                      sessionKey,
                      store.drafts.get(sessionKey).attachments.filter((x) => x.id !== a.id),
                    )
                  }
                >
                  <CloseIcon size={11} />
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        <Lightbox
          images={previewable}
          index={Math.max(0, previewIndex)}
          onIndexChange={(index) => {
            const next = previewable[index];
            if (next !== undefined) setPreview({ id: next.id, open: true });
          }}
          open={preview?.open === true && previewIndex >= 0}
          onOpenChange={(open) => setPreview((was) => (was === undefined ? was : { ...was, open }))}
          from="user"
          finalFocus={composerInput}
        />

        <div data-slot="composer-lead">
          {attachable ? (
            <>
              <Tip label={t(canAttachFiles ? "composer.attachFiles" : "composer.attach")}>
                <Button
                  data-variant="ghost"
                  data-kind="composer-plus"
                  disabled={!enabled}
                  focusableWhenDisabled
                  onClick={() => picker.current?.click()}
                >
                  <PlusIcon size={14} />
                </Button>
              </Tip>
              <input
                ref={picker}
                type="file"
                hidden
                multiple
                {...(canAttachFiles ? {} : { accept: IMAGE_TYPES.join(",") })}
                onChange={(event) => {
                  void attach(Array.from(event.currentTarget.files ?? []), "button");
                  event.currentTarget.value = "";
                }}
              />
            </>
          ) : null}
        </div>

        <div data-slot="composer-field" ref={fieldRef}>
          <MarkdownInput
            value={text}
            mentions={draft.mentions}
            onChange={(markdown) => {
              if (markdown !== recalled.current.shown) recalled.current = NOT_RECALLING;
              store.drafts.setText(sessionKey, markdown);
            }}
            disabled={!enabled}
            label={t("composer.message")}
            placeholder={placeholder}
            suggested={
              told === undefined && offered !== undefined
                ? { keyShortcuts: "ArrowRight Tab" }
                : undefined
            }
            onKey={onKey}
            pasteFiles={canAttachFiles ? "any" : "images"}
            onPasteFiles={(files) => void attach(files, "paste")}
            handle={input}
            onCaret={lookAtCaret}
            menu={{
              id: menuId,
              open: menuOpen,
              activeId: menuOpen ? optionId(menuId, active) : undefined,
            }}
          />
        </div>

        <div data-slot="composer-actions">
          {showQueue ? (
            <Button
              data-kind="queue"
              disabled={!canSend}
              title={t("composer.queueKey", { key: QUEUE_KEY })}
              aria-keyshortcuts={MOD === "⌘" ? "Meta+Enter" : "Control+Enter"}
              onClick={() => void send(false, "button")}
            >
              {t("composer.queue")}
            </Button>
          ) : null}
          {showSend ? (
            <Tip label={sendName}>
              <Button
                data-variant="solid"
                data-kind="round"
                data-action="send"
                disabled={!canSend}
                focusableWhenDisabled
                onClick={() => void send(steers, "button")}
              >
                <SendIcon size={14} />
              </Button>
            </Tip>
          ) : null}
          {working ? (
            <Tip label={t("composer.stop")} shortcut="mod+.">
              <Button
                data-variant="outline"
                data-kind="round"
                data-action="stop"
                disabled={!connected}
                focusableWhenDisabled
                onClick={() => void store.cancel(sessionTarget)}
              >
                <StopIcon size={10} />
              </Button>
            </Tip>
          ) : null}
        </div>
      </div>

      {}
      {hasTools ? (
        <div data-slot="composer-tools">
          <div data-slot="composer-tools-start">
            {settings !== undefined && onSetting !== undefined ? (
              <SettingChips
                side="left"
                settings={settings}
                disabled={!enabled || !connected}
                onSet={onSetting}
              />
            ) : null}
          </div>
          <div data-slot="composer-tools-end">
            {settings !== undefined && onSetting !== undefined ? (
              <SettingChips
                side="right"
                settings={settings}
                disabled={!enabled || !connected}
                onSet={onSetting}
              />
            ) : null}
            {context !== undefined ? (
              <ContextMeter context={context} planUsage={planUsage} />
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

const QUEUE_KEY = `${MOD}Enter`;
const QUEUE_MOD = (event: KeyboardEvent) => (MOD === "⌘" ? event.metaKey : event.ctrlKey);

function ContextMeter({
  context,
  planUsage,
}: {
  context: ContextState;
  planUsage?: PlanUsage | undefined;
}) {
  const { t, number } = useI18n();
  const store = useAppStore();
  const reduced = Boolean(useReducedMotion());
  const { usage } = context;
  const measured = usage !== undefined && usage.size > 0;
  const share = measured ? Math.max(0, Math.min(1, usage.used / usage.size)) : 0;
  const before = usage?.beforeCompaction === true;
  const percentOf = useCallback(
    (v: number) =>
      v > 0 && v < 0.005
        ? t("composer.context.underPercent", { percent: number(0.01, { style: "percent" }) })
        : number(v, { style: "percent" }),
    [t, number],
  );
  const percent = percentOf(share);
  const tone =
    !measured || before
      ? undefined
      : share > 0.9
        ? "danger"
        : share > 0.7
          ? "attention"
          : undefined;
  const full = measured && !before && share >= 1;
  const r = 5.25;
  const around = 2 * Math.PI * r;
  const name = !measured
    ? t("composer.context.ringEmpty")
    : before
      ? t("composer.context.ringBefore", { percent })
      : t("composer.context.ring", { percent });

  const [open, setOpen] = useState(false);
  const titleId = useId();

  const arcRef = useRef<SVGCircleElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  const initialShareRef = useRef(share);
  const initialPercentRef = useRef(percent);
  const raw = useMotionValue(share);
  const spring = useSpring(raw, { stiffness: 64, damping: 11.5, mass: 1 });
  const instant = reduced || MotionGlobalConfig.skipAnimations;

  useLayoutEffect(() => {
    if (instant) {
      raw.jump(share);
      spring.jump(share);
      if (arcRef.current !== null)
        arcRef.current.style.strokeDashoffset = `${around * (1 - share)}`;
      if (textRef.current !== null) textRef.current.textContent = percentOf(share);
      return;
    }
    raw.set(share);
  }, [share, instant, raw, spring, around, percentOf]);

  useEffect(() => {
    if (instant) return;
    return spring.on("change", (v) => {
      const clamped = Math.max(0, Math.min(1, v));
      if (arcRef.current !== null)
        arcRef.current.style.strokeDashoffset = `${around * (1 - clamped)}`;
      if (textRef.current !== null) textRef.current.textContent = percentOf(clamped);
    });
  }, [instant, spring, around, percentOf]);

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next)
          store.track("context_details_opened", {
            state: !measured ? "empty" : before ? "before_compaction" : "measured",
            parts: measured && !before && (usage.parts?.length ?? 0) > 0,
            plan: planRowsOf(planUsage, Date.now()).length > 0,
          });
        setOpen(next);
      }}
    >
      <Tip label={name}>
        <PopoverTrigger
          data-kind="context-meter"
          data-tone={tone}
          data-full={full || undefined}
          data-empty={!measured || undefined}
          data-before={before || undefined}
        >
          <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
            <circle cx="7" cy="7" r={r} data-slot="context-track" />
            <circle
              ref={arcRef}
              cx="7"
              cy="7"
              r={r}
              data-slot="context-fill"
              strokeDasharray={around}
              strokeDashoffset={around * (1 - initialShareRef.current)}
              transform="rotate(-90 7 7)"
            />
          </svg>
          {}
          <span ref={textRef} data-slot="context-percent" aria-hidden="true">
            {initialPercentRef.current}
          </span>
        </PopoverTrigger>
      </Tip>
      {}
      <PopoverContent
        side="top"
        align="end"
        sideOffset={6}
        collisionPadding={12}
        initialFocus="content"
        aria-labelledby={titleId}
        data-kind="context"
      >
        <ContextDetails
          context={context}
          plan={planUsage}
          percentOf={percentOf}
          titleId={titleId}
        />
      </PopoverContent>
    </Popover>
  );
}
