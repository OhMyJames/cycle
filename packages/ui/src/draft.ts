import type { PromptBlock } from "./api.ts";
import {
  ATTACHMENT_LIMITS,
  type Attachment,
  attachmentUri,
  base64Bytes,
  isImageType,
  resourceName,
} from "./attachments.ts";
import { listenerSet } from "./listeners.ts";
import { SESSION_URI_PREFIX } from "./mention.ts";
import type { Block, QueuedPrompt } from "./model/index.ts";
import { textOf } from "./model/index.ts";

export type Mention = {
  readonly path: string;
  readonly kind: "file" | "folder" | "session";
  readonly uri: string;
  readonly name: string;
};

export type KeptBlock = { readonly id: string; readonly name: string; readonly block: Block };

export type Draft = {
  readonly text: string;
  readonly attachments: readonly Attachment[];
  readonly mentions: readonly Mention[];
  readonly kept: readonly KeptBlock[];
};

const EMPTY: Draft = { text: "", attachments: [], mentions: [], kept: [] };

export const mentionText = (mention: Pick<Mention, "path" | "kind">): string =>
  `@${mention.path}${mention.kind === "folder" ? "/" : ""}`;

export const wordAt = (text: string, word: string, from = 0): number => {
  for (let at = text.indexOf(word, from); at !== -1; at = text.indexOf(word, at + 1)) {
    const before = text[at - 1];
    const after = text[at + word.length];
    const startsWord = before === undefined || /[\s([{"']/.test(before);
    const next = text[at + word.length + 1];
    const endsWord =
      after === undefined ||
      /[\s,;:!?)\]}"']/.test(after) ||
      (after === "." && (next === undefined || /\s/.test(next)));
    if (startsWord && endsWord) return at;
  }
  return -1;
};

export const namesMention = (text: string, mention: Pick<Mention, "path" | "kind">): boolean =>
  wordAt(text, mentionText(mention)) !== -1;

export const fileUri = (root: string, path: string, kind: "file" | "folder"): string =>
  `file://${`${root.replace(/\/$/, "")}/${path}`.split("/").map(encodeURIComponent).join("/")}${kind === "folder" ? "/" : ""}`;

export const MENTION_META = "cycle/mention";

export type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

const PREFIX = "cycle:draft:";

export const browserStorage = (): DraftStorage | undefined => {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
};

type Saved = { text?: string; handled?: string };

const blockOf = (a: Attachment): PromptBlock =>
  a.kind === "image"
    ? { type: "image", data: a.data, mimeType: a.type }
    : {
        type: "resource",
        resource:
          a.kind === "text"
            ? { uri: attachmentUri(a.name), mimeType: a.type, text: a.data }
            : { uri: attachmentUri(a.name), mimeType: a.type, blob: a.data },
      };

export const promptBlocks = (draft: Draft): PromptBlock[] | undefined => {
  if (draft.text.trim() === "" && draft.attachments.length === 0 && draft.kept.length === 0)
    return undefined;
  const text = draft.text.trim() === "" ? [] : [{ type: "text" as const, text: draft.text }];
  const images = draft.attachments.map(blockOf);
  const seen = new Set<string>();
  const links = draft.mentions
    .filter((m) => namesMention(draft.text, m) && !seen.has(m.uri) && seen.add(m.uri))
    .map((m) => ({
      type: "resource_link" as const,
      name: m.name,
      uri: m.uri,
      _meta: { [MENTION_META]: m.path },
    }))
    .slice(0, Math.max(0, ATTACHMENT_LIMITS.blocks - text.length - images.length));
  const kept = draft.kept.map((k) => k.block as PromptBlock);
  const room = Math.max(0, ATTACHMENT_LIMITS.blocks - text.length - images.length - kept.length);
  return [...text, ...images, ...kept, ...links.slice(0, room)];
};

const keep = (block: Block): KeptBlock => {
  const name =
    typeof block.name === "string" && block.name !== ""
      ? block.name
      : (resourceName(block) ??
        (typeof block.uri === "string" ? block.uri.split("/").filter(Boolean).at(-1) : undefined) ??
        block.type);
  return { id: crypto.randomUUID(), name, block };
};

const fileOf = (block: Block): Attachment | undefined => {
  const resource = block.resource as Record<string, unknown> | undefined;
  const name = resourceName(block);
  if (typeof resource?.uri !== "string" || !resource.uri.startsWith("attachment:///"))
    return undefined;
  if (name === undefined) return undefined;
  const type = typeof resource.mimeType === "string" ? resource.mimeType : "text/plain";
  if (typeof resource.text === "string")
    return {
      id: crypto.randomUUID(),
      name,
      kind: "text",
      type,
      data: resource.text,
      bytes: new TextEncoder().encode(resource.text).length,
    };
  if (typeof resource.blob === "string" && type === "application/pdf")
    return {
      id: crypto.randomUUID(),
      name,
      kind: "pdf",
      type,
      data: resource.blob,
      bytes: base64Bytes(resource.blob) ?? 0,
    };
  return undefined;
};

export const draftOf = (blocks: readonly Block[]): Draft => {
  const texts: string[] = [];
  const attachments: Attachment[] = [];
  const mentions: Mention[] = [];
  const kept: KeptBlock[] = [];
  for (const block of blocks) {
    if (block.type === "resource_link") {
      const path = (block._meta as Record<string, unknown> | undefined)?.[MENTION_META];
      if (typeof block.uri === "string" && typeof path === "string") {
        mentions.push({
          path,
          kind: block.uri.startsWith(SESSION_URI_PREFIX)
            ? "session"
            : block.uri.endsWith("/")
              ? "folder"
              : "file",
          uri: block.uri,
          name: typeof block.name === "string" ? block.name : path,
        });
      } else {
        kept.push(keep(block));
      }
      continue;
    }
    if (block.type === "text" && typeof block.text === "string") texts.push(block.text);
    else if (
      block.type === "image" &&
      typeof block.data === "string" &&
      isImageType(block.mimeType)
    ) {
      attachments.push({
        id: crypto.randomUUID(),
        name: typeof block.name === "string" ? block.name : "image",
        kind: "image",
        type: block.mimeType,
        data: block.data,
        bytes: base64Bytes(block.data) ?? 0,
      });
    } else {
      const file = block.type === "resource" ? fileOf(block) : undefined;
      if (file !== undefined) attachments.push(file);
      else if (block.type !== "text") kept.push(keep(block));
    }
  }
  return { text: texts.join(""), attachments, mentions, kept };
};

const joinDrafts = (drafts: readonly Draft[]): Draft => ({
  text: drafts
    .map((d) => d.text)
    .filter((t) => t !== "")
    .join("\n\n"),
  attachments: drafts.flatMap((d) => d.attachments),
  mentions: drafts.flatMap((d) => d.mentions),
  kept: drafts.flatMap((d) => d.kept),
});

export const againBlocks = (prompts: readonly (readonly Block[])[]): PromptBlock[] | undefined =>
  promptBlocks(joinDrafts(prompts.map(draftOf)));

export const returnedId = (prompts: readonly QueuedPrompt[]): string =>
  prompts.map((p) => p.queueId).join("|");

export class DraftStore {
  readonly #storage: DraftStorage | undefined;
  readonly #drafts = new Map<string, Draft>();
  readonly #handled = new Map<string, string>();
  readonly #loaded = new Set<string>();
  readonly #generations = new Map<string, number>();
  readonly #epochs = new Map<string, number>();
  readonly #listeners = listenerSet();

  constructor(storage: DraftStorage | undefined = browserStorage()) {
    this.#storage = storage;
  }

  subscribe = this.#listeners.subscribe;

  #load(key: string): void {
    if (this.#loaded.has(key)) return;
    this.#loaded.add(key);
    try {
      const raw = this.#storage?.getItem(PREFIX + key);
      if (raw === null || raw === undefined) return;
      const saved = JSON.parse(raw) as Saved;
      if (typeof saved.text === "string" && saved.text !== "") {
        this.#drafts.set(key, { text: saved.text, attachments: [], mentions: [], kept: [] });
      }
      if (typeof saved.handled === "string") this.#handled.set(key, saved.handled);
    } catch {}
  }

  #save(key: string): void {
    const text = this.#drafts.get(key)?.text ?? "";
    const handled = this.#handled.get(key);
    try {
      if (text === "" && handled === undefined) this.#storage?.removeItem(PREFIX + key);
      else this.#storage?.setItem(PREFIX + key, JSON.stringify({ text, handled }));
    } catch {}
  }

  #changed(): void {
    this.#listeners.emit();
  }

  get(key: string): Draft {
    this.#load(key);
    return this.#drafts.get(key) ?? EMPTY;
  }

  #put(key: string, draft: Draft): void {
    this.#load(key);
    if (
      draft.text === "" &&
      draft.attachments.length === 0 &&
      draft.mentions.length === 0 &&
      draft.kept.length === 0
    )
      this.#drafts.delete(key);
    else this.#drafts.set(key, draft);
    this.#save(key);
    this.#changed();
  }

  setText(key: string, text: string): void {
    const old = this.get(key);
    if (old.text === text) return;
    this.#put(key, { ...old, text });
  }

  setAttachments(key: string, attachments: readonly Attachment[]): void {
    this.#put(key, { ...this.get(key), attachments });
  }

  removeKept(key: string, id: string): void {
    const old = this.get(key);
    this.#put(key, { ...old, kept: old.kept.filter((k) => k.id !== id) });
  }

  addMention(key: string, mention: Mention): void {
    const old = this.get(key);
    if (old.mentions.some((m) => m.uri === mention.uri)) return;
    this.#put(key, { ...old, mentions: [...old.mentions, mention] });
  }

  clear(key: string): void {
    this.#generations.set(key, (this.#generations.get(key) ?? 0) + 1);
    this.#put(key, EMPTY);
  }

  generation(key: string): number {
    const location = key.slice(0, Math.max(0, key.indexOf(":")));
    return (this.#generations.get(key) ?? 0) + (this.#epochs.get(location) ?? 0);
  }

  forget(key: string): void {
    this.#generations.set(key, (this.#generations.get(key) ?? 0) + 1);
    this.#load(key);
    this.#drafts.delete(key);
    this.#handled.delete(key);
    this.#save(key);
    this.#changed();
  }

  forgetLocation(locationId: string): void {
    const prefix = `${locationId}:`;
    this.#epochs.set(locationId, (this.#epochs.get(locationId) ?? 0) + 1);
    const keys = new Set([...this.#drafts.keys(), ...this.#handled.keys()]);
    try {
      for (let i = 0; i < (this.#storage?.length ?? 0); i += 1) {
        const name = this.#storage?.key(i);
        if (name?.startsWith(PREFIX + prefix) === true) keys.add(name.slice(PREFIX.length));
      }
    } catch {}
    for (const key of keys) {
      if (!key.startsWith(prefix)) continue;
      this.#loaded.add(key);
      this.#drafts.delete(key);
      this.#handled.delete(key);
      this.#save(key);
    }
    this.#changed();
  }

  restore(key: string, blocks: readonly (readonly Block[])[], handled?: string): void {
    const old = this.get(key);
    if (handled !== undefined) this.#handled.set(key, handled);
    this.#put(key, joinDrafts([...blocks.map(draftOf), old]));
  }

  handled(key: string, id: string): boolean {
    this.#load(key);
    return this.#handled.get(key) === id;
  }

  markHandled(key: string, id: string): void {
    this.#load(key);
    this.#handled.set(key, id);
    this.#save(key);
  }
}

export type Recall = { readonly index: number | undefined; readonly shown: string | undefined };

export const NOT_RECALLING: Recall = { index: undefined, shown: undefined };

export const sentTexts = (items: readonly { kind: string; blocks?: Block[] }[]): string[] =>
  items.flatMap((item) => {
    if (item.kind !== "user") return [];
    const text = textOf(item.blocks ?? []);
    return text.trim() === "" ? [] : [text];
  });

export const recall = (
  sent: readonly string[],
  state: Recall,
  current: string,
  key: "up" | "down",
): { text: string; state: Recall } | undefined => {
  const showing = state.index !== undefined && state.shown === current;
  if (key === "up") {
    if (!showing && current !== "") return undefined;
    const index = showing ? (state.index ?? 0) + 1 : 0;
    const text = sent[sent.length - 1 - index];
    if (text === undefined) return undefined;
    return { text, state: { index, shown: text } };
  }
  if (!showing || state.index === undefined) return undefined;
  if (state.index === 0) return { text: "", state: NOT_RECALLING };
  const index = state.index - 1;
  const text = sent[sent.length - 1 - index];
  if (text === undefined) return undefined;
  return { text, state: { index, shown: text } };
};
