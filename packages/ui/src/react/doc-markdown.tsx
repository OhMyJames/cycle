import type { ComponentProps, Ref } from "react";
import { useMemo, useSyncExternalStore } from "react";
import { Streamdown } from "streamdown";
import { codeTheme } from "../code-theme.ts";
import { docPositions, SOURCE_RANGE } from "../doc/positions.ts";
import { MarkdownFrame, markdownProps, SafeLink } from "./markdown.tsx";

type Hast = { position?: { start: { offset?: number }; end: { offset?: number } } };

/**
 * A link, with the place it has in the source. Streamdown's own pieces keep what the document marks them with, but
 * `SafeLink` draws only the words and the address, so the mark is put on what it is drawn in.
 */
function DocLink({ node, ...props }: ComponentProps<typeof SafeLink> & { node?: Hast }) {
  const from = node?.position?.start.offset;
  const to = node?.position?.end.offset;
  return from === undefined || to === undefined ? (
    <SafeLink {...props} />
  ) : (
    <span {...{ [SOURCE_RANGE]: `${from}-${to}` }}>
      <SafeLink {...props} />
    </span>
  );
}

/**
 * A Markdown document drawn whole, for commenting on (docs/protocol.md §8 "文档批注"): the same safety rules and the same
 * look as a reply (`markdownProps`), and every element that has a place in the source says where (`docPositions`, after
 * the steps that clean the HTML). Drawn whole and not in blocks because a block counts its places from its own start.
 * `root` is the element a selection is taken back to the source from.
 */
export function DocMarkdown({ source, root }: { source: string; root?: Ref<HTMLDivElement> }) {
  const theme = useSyncExternalStore(codeTheme.subscribe, codeTheme.get, codeTheme.get);
  const props = useMemo(() => {
    const shared = markdownProps(theme);
    return {
      ...shared,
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
