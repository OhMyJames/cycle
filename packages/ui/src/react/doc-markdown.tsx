import type { ComponentProps, Ref } from "react";
import { useMemo, useSyncExternalStore } from "react";
import { Streamdown } from "streamdown";
import { codeTheme } from "../code-theme.ts";
import { docPositions, SOURCE_RANGE } from "../doc/positions.ts";
import { MarkdownFrame, markdownProps, SafeLink } from "./markdown.tsx";

type Hast = { position?: { start: { offset?: number }; end: { offset?: number } } };
type Mdast = { type?: string; value?: string; position?: unknown; children?: Mdast[] };

const FLOW_PARENTS = new Set(["root", "blockquote", "listItem", "footnoteDefinition"]);

const rawHtmlAsText = () => (tree: Mdast) => {
  const visit = (node: Mdast) => {
    if (!Array.isArray(node.children)) return;
    const isFlow = node.type !== undefined && FLOW_PARENTS.has(node.type);
    for (let i = 0; i < node.children.length; i++) {
      const child = node.children[i];
      if (!child) continue;
      if (child.type === "html" && typeof child.value === "string") {
        const textNode: Mdast = { type: "text", value: child.value, position: child.position };
        node.children[i] = isFlow
          ? { type: "paragraph", position: child.position, children: [textNode] }
          : textNode;
      } else {
        visit(child);
      }
    }
  };
  visit(tree);
};

export const isHttpLink = (href: string | undefined): boolean => {
  if (href === undefined) return false;
  try {
    const { protocol } = new URL(href);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
};

function DocLink({ node, href, ...props }: ComponentProps<typeof SafeLink> & { node?: Hast }) {
  const safeHref = isHttpLink(href) ? href : undefined;
  const from = node?.position?.start.offset;
  const to = node?.position?.end.offset;
  return from === undefined || to === undefined ? (
    <SafeLink {...props} href={safeHref} />
  ) : (
    <span {...{ [SOURCE_RANGE]: `${from}-${to}` }}>
      <SafeLink {...props} href={safeHref} />
    </span>
  );
}

export function DocMarkdown({ source, root }: { source: string; root?: Ref<HTMLDivElement> }) {
  const theme = useSyncExternalStore(codeTheme.subscribe, codeTheme.get, codeTheme.get);
  const props = useMemo(() => {
    const shared = markdownProps(theme);
    return {
      ...shared,
      remarkPlugins: [...(shared.remarkPlugins ?? []), rawHtmlAsText] as never,
      rehypePlugins: [...(shared.rehypePlugins ?? []), docPositions] as never,
      components: { ...shared.components, a: DocLink as never },
    };
  }, [theme]);
  return (
    <div ref={root} data-slot="doc-markdown">
      <MarkdownFrame>
        <Streamdown data-markdown="" mode="static" {...props}>
          {source}
        </Streamdown>
      </MarkdownFrame>
    </div>
  );
}
