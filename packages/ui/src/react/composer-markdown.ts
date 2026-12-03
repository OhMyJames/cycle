import { CodeNode } from "@lexical/code";
import { ListItemNode, ListNode } from "@lexical/list";
import {
  $convertFromMarkdownString,
  $convertToMarkdownString,
  TRANSFORMERS,
  type Transformer,
} from "@lexical/markdown";
import { HeadingNode, QuoteNode } from "@lexical/rich-text";
import { $nodesOfType, createEditor, type LexicalEditor, TextNode } from "lexical";
import { mentionText, wordAt } from "../draft.ts";
import { $createMentionNode, MentionNode } from "./mention-node.tsx";

export const NODES = [HeadingNode, QuoteNode, ListNode, ListItemNode, CodeNode, MentionNode];

export type MentionRef = {
  readonly path: string;
  readonly kind: "file" | "folder" | "session";
  readonly name?: string | undefined;
};

export const TRANSFORMERS_FOR_COMPOSER: Transformer[] = TRANSFORMERS.filter((t) => {
  if (t.type === "text-format") return !t.tag.includes("_");
  if (t.type === "text-match") return t.dependencies.every((d) => d.getType() !== "link");
  return true;
});

const char = (code: number): string => String.fromCharCode(code);
const SWAPPED = ["\\", "&", "_", "*", "`", "~"] as const;
const STAND_IN = new Map<string, string>(SWAPPED.map((c, i) => [c, char(0xe000 + i)]));
const BACK = new Map<string, string>(SWAPPED.map((c, i) => [char(0xe000 + i), c]));
const ESCAPE = char(0xe000 + SWAPPED.length);
const RANGE = `${char(0xe000)}-${ESCAPE}`;
const CLASS = (chars: readonly string[]): string => chars.map((c) => `\\${c}`).join("");
const IN = new RegExp(`[${CLASS(SWAPPED.slice(0, 3))}${RANGE}]`, "g");
const OUT = new RegExp(`[${CLASS(SWAPPED)}${RANGE}]`, "g");
const DECODE = new RegExp(
  `${ESCAPE}([${RANGE}])|[${char(0xe000)}-${char(0xe000 + SWAPPED.length - 1)}]`,
  "g",
);

const swap = (pattern: RegExp) => (text: string) =>
  text.replace(pattern, (c) => STAND_IN.get(c) ?? ESCAPE + c);

export const encode = swap(IN);
export const encodeText = swap(OUT);

export const decode = (text: string): string =>
  text.replace(DECODE, (m, escaped?: string) => escaped ?? BACK.get(m) ?? m);

export const $setMarkdown = (text: string, mentions: readonly MentionRef[] = []): void => {
  $convertFromMarkdownString(encode(text), TRANSFORMERS_FOR_COMPOSER, undefined, true);
  for (const node of $nodesOfType(TextNode)) {
    const real = decode(node.getTextContent());
    if (real !== node.getTextContent()) node.setTextContent(real);
  }
  if (mentions.length > 0) $blockMentions(mentions);
};

const $blockMentions = (mentions: readonly MentionRef[]): void => {
  const words = mentions
    .map((m) => ({
      m,
      said: mentionText({ path: m.path, kind: m.kind === "folder" ? "folder" : "file" }),
    }))
    .sort((a, b) => b.said.length - a.said.length);
  for (const node of $nodesOfType(TextNode)) {
    if (node.getType() !== "text") continue;
    const text = node.getTextContent();
    const found: { at: number; end: number; m: MentionRef }[] = [];
    let from = 0;
    while (from < text.length) {
      let best: { at: number; end: number; m: MentionRef } | undefined;
      for (const w of words) {
        const at = wordAt(text, w.said, from);
        if (at !== -1 && (best === undefined || at < best.at))
          best = { at, end: at + w.said.length, m: w.m };
      }
      if (best === undefined) break;
      found.push(best);
      from = best.end;
    }
    if (found.length === 0) continue;
    const cuts = [...new Set(found.flatMap((f) => [f.at, f.end]))].filter(
      (c) => c > 0 && c < text.length,
    );
    const pieces = cuts.length === 0 ? [node] : node.splitText(...cuts);
    let offset = 0;
    for (const piece of pieces) {
      const size = piece.getTextContentSize();
      const hit = found.find((f) => f.at === offset && f.end === offset + size);
      if (hit !== undefined) piece.replace($createMentionNode(hit.m.path, hit.m.kind, hit.m.name));
      offset += size;
    }
  }
};

type Json = { type?: unknown; text?: unknown; children?: unknown };

const encodeState = (node: Json): Json => {
  const copy: Json = { ...node };
  if (typeof copy.text === "string") copy.text = encodeText(copy.text);
  if (Array.isArray(copy.children))
    copy.children = copy.children.map((c) => encodeState(c as Json));
  return copy;
};

let scratch: LexicalEditor | undefined;

export const markdownOf = (editor: LexicalEditor): string => {
  scratch ??= createEditor({
    namespace: "composer-export",
    nodes: NODES,
    onError: (error) => {
      throw error;
    },
  });
  const json = editor.getEditorState().toJSON() as unknown as { root: Json };
  scratch.setEditorState(scratch.parseEditorState({ root: encodeState(json.root) } as never), {
    tag: "history-merge",
  });
  return decode(
    scratch.read(() => $convertToMarkdownString(TRANSFORMERS_FOR_COMPOSER, undefined, true)),
  );
};

export const setMarkdown = (
  editor: LexicalEditor,
  text: string,
  mentions: readonly MentionRef[] = [],
): void => {
  editor.update(
    () => {
      $setMarkdown(text, mentions);
    },
    { discrete: true, tag: "history-merge" },
  );
};
