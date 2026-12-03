import { createCodePlugin } from "@streamdown/code";
import { useReducedMotion } from "motion/react";
import type { ComponentProps, ReactElement, ReactNode } from "react";
import {
  cloneElement,
  createContext,
  isValidElement,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  type AnimateOptions,
  defaultRehypePlugins,
  defaultRemarkPlugins,
  Streamdown,
  useIsCodeFenceIncomplete,
} from "streamdown";
import { type CodeThemeId, codeTheme, themesOf } from "../code-theme.ts";
import {
  ARTIFACT_LINK_SCHEME,
  codeReference,
  FILE_LINK_SCHEME,
  type FileReference,
  isPathLink,
  linkReference,
  pathLinkUrl,
} from "../file-reference.ts";
import { mendStreaming } from "../markdown-mend.ts";
import { AgentLink } from "./agent-link.tsx";
import { CopyButton } from "./copy-button.tsx";
import { Diagram } from "./diagram.tsx";
import { useI18n } from "./i18n.tsx";
import { useOptionalAppStore } from "./store-context.tsx";

const SAFE_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

export const isSafeLink = (href: string | undefined): boolean => {
  if (href === undefined) return false;
  try {
    return SAFE_PROTOCOLS.has(new URL(href).protocol);
  } catch {
    return false;
  }
};

export type FileLinks = {
  root: string;
  artifactDir?: string | undefined;
  open: (file: FileReference) => void;
};
export const FileLinksContext = createContext<FileLinks | undefined>(undefined);

const InLink = createContext(false);

const selectingIn = (element: Element): boolean => {
  const selection = window.getSelection();
  return selection !== null && !selection.isCollapsed && selection.containsNode(element, true);
};

function FileLink({ file, children }: { file: FileReference; children: ReactNode }) {
  const { t } = useI18n();
  const links = useContext(FileLinksContext);
  const artifact = file.scope === "artifact";
  const label = artifact ? t("files.showArtifactInFiles") : t("files.showInFiles");
  return (
    <InLink.Provider value={true}>
      <a
        href={`${artifact ? ARTIFACT_LINK_SCHEME : FILE_LINK_SCHEME}${encodeURI(file.path)}`}
        draggable={false}
        data-slot="file-link"
        data-scope={artifact ? "artifact" : undefined}
        title={`${label}: ${file.path}`}
        onClick={(event) => {
          event.preventDefault();
          if (event.detail === 0 || !selectingIn(event.currentTarget)) links?.open(file);
        }}
      >
        {children}
      </a>
    </InLink.Provider>
  );
}

const nodeText = (node: unknown): string => {
  if (typeof node !== "object" || node === null) return "";
  if ("value" in node && typeof node.value === "string") return node.value;
  return "children" in node && Array.isArray(node.children)
    ? node.children.map(nodeText).join("")
    : "";
};

function InlineCode({
  node,
  className,
  children,
  ...rest
}: ComponentProps<"code"> & { node?: unknown }) {
  const links = useContext(FileLinksContext);
  const inLink = useContext(InLink);
  const streaming = useContext(Streaming);
  const classes = ["rounded bg-muted px-1.5 py-0.5 font-mono text-sm", className]
    .filter(Boolean)
    .join(" ");
  const code = (
    <code {...rest} className={classes} data-streamdown="inline-code">
      {children}
    </code>
  );
  const file =
    links !== undefined && !inLink && !streaming
      ? codeReference(nodeText(node), links.root, links.artifactDir)
      : undefined;
  return file !== undefined ? <FileLink file={file}>{code}</FileLink> : code;
}

export function SafeLink({ href, children }: { href?: string | undefined; children?: ReactNode }) {
  const store = useOptionalAppStore();
  const links = useContext(FileLinksContext);
  const streaming = useContext(Streaming);
  const file =
    links !== undefined && !streaming
      ? linkReference(href, links.root, links.artifactDir)
      : undefined;
  if (file !== undefined) return <FileLink file={file}>{children}</FileLink>;
  if (href === undefined || !isSafeLink(href))
    return <span data-slot="unsafe-link">{children}</span>;
  return (
    <InLink.Provider value={true}>
      <AgentLink href={href} onOpened={() => store?.track("message_link_opened", {})}>
        {children}
      </AgentLink>
    </InLink.Provider>
  );
}

function BlockedImage({ alt }: { alt?: string | undefined }) {
  return (
    <span data-slot="blocked-image">
      {alt ? `[image not loaded: ${alt}]` : "[image not loaded]"}
    </span>
  );
}

export const FOLD_OVER = 30;

const Streaming = createContext(false);

const Unfold = createContext(0);

const textOf = (code: ReactElement): string => {
  const text = (code.props as { children?: unknown }).children;
  return typeof text === "string" ? text : Array.isArray(text) ? text.join("") : "";
};

const lineCount = (code: ReactElement): number =>
  textOf(code).replace(/\n$/, "").split("\n").length;

const isMermaid = (code: ReactElement): boolean =>
  /(?:^|\s)language-mermaid(?:\s|$)/i.test(
    String((code.props as { className?: unknown }).className ?? ""),
  );

function CodeFold({ children }: { children?: ReactNode }) {
  const { t } = useI18n();
  const store = useOptionalAppStore();
  const incomplete = useIsCodeFenceIncomplete();
  const streaming = useContext(Streaming);
  const unfold = useContext(Unfold);
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const code = isValidElement(children) ? children : null;
  const lines = code === null ? 0 : lineCount(code);
  const [folded, setFolded] = useState(
    () => unfold === 0 && !streaming && !incomplete && lines > FOLD_OVER,
  );
  useLayoutEffect(() => {
    if (unfold > 0) setFolded(false);
  }, [unfold]);
  const block = code === null ? children : cloneElement(code, { "data-block": "true" } as never);
  const diagram = code !== null && isMermaid(code);
  const foldable = !diagram && !incomplete && lines > FOLD_OVER;
  const toggle = () => {
    if (folded) store?.track("code_block_expanded", {});
    setFolded(!folded);
    if (!folded) requestAnimationFrame(() => button.current?.scrollIntoView({ block: "nearest" }));
  };
  return (
    <div data-slot="code-fold" data-folded={(foldable && folded) || undefined} id={id}>
      {diagram && code !== null ? (
        <Diagram source={textOf(code).replace(/\n$/, "")} complete={!incomplete} code={block} />
      ) : (
        block
      )}
      {code !== null ? (
        <CopyButton
          slot="code-copy"
          label={t("code.copy")}
          text={() => textOf(code).replace(/\n$/, "")}
        />
      ) : null}
      {foldable ? (
        <button
          ref={button}
          type="button"
          data-slot="code-fold-toggle"
          aria-expanded={!folded}
          aria-controls={id}
          onClick={toggle}
        >
          {folded ? t("code.showAll", { count: lines }) : t("code.showFewer")}
        </button>
      ) : null}
    </div>
  );
}

type HastNode = {
  type?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
};

const markPathLinks = () => (tree: HastNode) => {
  const visit = (node: HastNode) => {
    const href = node.properties?.href;
    if (node.tagName === "a" && typeof href === "string" && isPathLink(href) && node.properties)
      node.properties.href = `${FILE_LINK_SCHEME}${href}`;
    for (const child of node.children ?? []) visit(child);
  };
  visit(tree);
};

const rehypePlugins = Object.entries(defaultRehypePlugins).flatMap(([name, plugin]) => {
  if (name !== "harden" || !Array.isArray(plugin)) return [plugin];
  const [harden, options] = plugin as [unknown, Record<string, unknown>];
  return [markPathLinks, [harden, { ...options, linkBlockPolicy: "text-only" }]];
}) as ComponentProps<typeof Streamdown>["rehypePlugins"];

type MdastNode = { type?: string; url?: string; children?: MdastNode[] };

const pathLinkUrls = () => (tree: MdastNode) => {
  const visit = (node: MdastNode) => {
    if ((node.type === "link" || node.type === "definition") && typeof node.url === "string")
      node.url = pathLinkUrl(node.url);
    for (const child of node.children ?? []) visit(child);
  };
  visit(tree);
};

const remarkPlugins = [...Object.values(defaultRemarkPlugins), pathLinkUrls] as ComponentProps<
  typeof Streamdown
>["remarkPlugins"];

const components: ComponentProps<typeof Streamdown>["components"] = {
  a: SafeLink as never,
  inlineCode: InlineCode as never,
  img: BlockedImage as never,
  pre: CodeFold as never,
};

const plugins = new Map<CodeThemeId, ReturnType<typeof createCodePlugin>>();
export const pluginFor = (id: CodeThemeId) => {
  let plugin = plugins.get(id);
  if (plugin === undefined) {
    plugin = createCodePlugin({ themes: [...themesOf(id)] as never });
    plugins.set(id, plugin);
  }
  return plugin;
};

const CONTROLS = {
  code: { copy: false, download: false },
  table: false,
  mermaid: false,
  image: false,
};

export const markdownProps = (theme: CodeThemeId) => ({
  codeBlockMaxHeight: "none" as const,
  tableMaxHeight: "none" as const,
  skipHtml: true as const,
  rehypePlugins,
  remarkPlugins,
  components,
  plugins: { code: pluginFor(theme) },
  controls: CONTROLS,
  lineNumbers: false as const,
  shikiTheme: [...themesOf(theme)] as never,
});

export function MarkdownFrame({
  streaming = false,
  unfold = 0,
  children,
}: {
  streaming?: boolean;
  unfold?: number;
  children: ReactNode;
}) {
  return (
    <Streaming.Provider value={streaming}>
      <Unfold.Provider value={unfold}>{children}</Unfold.Provider>
    </Streaming.Provider>
  );
}

const FADE: AnimateOptions = {
  animation: "fadeIn",
  sep: "char",
  duration: 160,
  stagger: 6,
  maxBacklogMs: 200,
};

const FADE_TAIL_MS = 400;

const useLinger = (on: boolean, ms: number): boolean => {
  const [lingering, setLingering] = useState(on);
  useEffect(() => {
    if (on) {
      setLingering(true);
      return;
    }
    const timer = setTimeout(() => setLingering(false), ms);
    return () => clearTimeout(timer);
  }, [on, ms]);
  return on || (ms > 0 && lingering);
};

const FIRST_BATCH = 200;

export function Markdown({
  text,
  streaming = false,
  unfold = 0,
}: {
  text: string;
  streaming?: boolean;
  unfold?: number;
}) {
  const theme = useSyncExternalStore(codeTheme.subscribe, codeTheme.get, codeTheme.get);
  const reduced = Boolean(useReducedMotion());
  const [fresh] = useState(() => streaming && text.length <= FIRST_BATCH);
  const fading = fresh && !reduced;
  const animating = useLinger(streaming, fading ? FADE_TAIL_MS : 0);
  return (
    <MarkdownFrame streaming={streaming} unfold={unfold}>
      <Streamdown
        data-markdown=""
        mode="streaming"
        isAnimating={animating}
        animated={fading ? FADE : false}
        parseIncompleteMarkdown={streaming}
        {...markdownProps(theme)}
      >
        {streaming ? mendStreaming(text) : text}
      </Streamdown>
    </MarkdownFrame>
  );
}
