import type { ComponentProps, Ref } from "react";
import { useMemo, useSyncExternalStore } from "react";
import { Streamdown } from "streamdown";
import { codeTheme } from "../code-theme.ts";
import { docPositions, SOURCE_RANGE } from "../doc/positions.ts";
import { MarkdownFrame, markdownProps, SafeLink } from "./markdown.tsx";

type Hast = { position?: { start: { offset?: number }; end: { offset?: number } } };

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
