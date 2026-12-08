import { cleanup, render, waitFor } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, expect, test } from "vitest";
import { alignText } from "../../src/doc/align.ts";
import { SOURCE_RANGE } from "../../src/doc/positions.ts";
import { anchorOf } from "../../src/doc/selection.ts";
import { DocMarkdown } from "../../src/react/doc-markdown.tsx";

afterEach(cleanup);

const SOURCE = [
  "# Title",
  "",
  "Read [the guide](https://example.com/guide) and **this bold part** please.",
  "",
  "Visit [bad](javascript:alert(1)) or ![a pic](https://evil.example/p.png).",
  "",
  "<script>window.__doc = 1</script>",
  "",
  "```ts",
  "const x = 1;",
  "```",
].join("\n");

const rangeOver = (root: HTMLElement, from: string, to: string): Range => {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) nodes.push(n as Text);
  const start = nodes.find((n) => n.data.includes(from));
  const end = nodes.find((n) => n.data.includes(to));
  if (start === undefined || end === undefined) throw new Error("not drawn");
  const range = document.createRange();
  range.setStart(start, start.data.indexOf(from));
  range.setEnd(end, end.data.indexOf(to) + to.length);
  return range;
};

test("a document is drawn whole, each element saying where it came from, and what is selected goes back to the source", () => {
  const root = createRef<HTMLDivElement>();
  const { container } = render(<DocMarkdown source={SOURCE} root={root} />);
  expect(root.current).toBe(container.querySelector('[data-slot="doc-markdown"]'));
  expect(container.querySelector("h1")?.getAttribute(SOURCE_RANGE)).toBe("0-7");
  const el = root.current as HTMLDivElement;
  const result = anchorOf(
    el,
    SOURCE,
    alignText(el, SOURCE),
    rangeOver(el, "the guide", "bold part"),
  );
  if (!result.ok) throw new Error(result.reason);
  expect(result.anchor).toMatchObject({ startLine: 3, endLine: 3 });
  const line = SOURCE.split("\n")[2] ?? "";
  expect(line.slice(result.anchor.startColumn, result.anchor.endColumn)).toBe(
    "the guide](https://example.com/guide) and **this bold part",
  );
  expect(result.anchor.quote).toBe("the guide and this bold part");
});

test("it keeps the rules of a reply: no raw HTML, no image fetched, only some links", () => {
  const { container } = render(<DocMarkdown source={SOURCE} />);
  expect(container.querySelector("script")).toBeNull();
  expect((globalThis as { __doc?: number }).__doc).toBeUndefined();
  expect(container.querySelector("img")).toBeNull();
  expect(container.textContent).toContain("[image not loaded: a pic]");
  // A link that leads to a script is its words, not a link.
  expect(container.querySelector('a[href^="javascript"]')).toBeNull();
  expect(container.textContent).toContain("Visit bad or");
  expect(container.textContent).not.toContain("[blocked]");
});

test("displays raw HTML as literal text and allows only http and https links", () => {
  const md = [
    'Inline <b>raw</b> and <img src="https://evil.example/a.png" onerror="window.__xss=1"> here.',
    "",
    '<div data-raw="1">block html</div>',
    "",
    "Links: [http](http://example.com/a), [https](https://example.com/b), [mail](mailto:a@example.com), [js](javascript:alert(1)), [data](data:text/html,hi).",
  ].join("\n");
  const { container } = render(<DocMarkdown source={md} />);
  expect(container.querySelector("b")).toBeNull();
  expect(container.querySelector("img")).toBeNull();
  expect(container.querySelector("[data-raw]")).toBeNull();
  expect((globalThis as { __xss?: number }).__xss).toBeUndefined();
  expect(container.textContent).toContain("<b>raw</b>");
  expect(container.textContent).toContain('<div data-raw="1">block html</div>');

  const hrefs = [...container.querySelectorAll("a")].map((a) => a.getAttribute("href"));
  expect(hrefs).toEqual(["http://example.com/a", "https://example.com/b"]);
  expect(container.textContent).toContain("mail");
  expect(container.textContent).toContain("js");
  expect(container.textContent).toContain("data");
});

test("a link is marked with its place, and a document that changes is drawn again from its new source", async () => {
  const { container, rerender } = render(
    <DocMarkdown source="A [link](https://a.example) here." />,
  );
  const linked = container.querySelector(
    `[${SOURCE_RANGE}] [${SOURCE_RANGE}], span[${SOURCE_RANGE}]`,
  );
  expect(linked).not.toBeNull();
  rerender(<DocMarkdown source={"New line.\n\nA [link](https://a.example) here."} />);
  await waitFor(() => expect(container.textContent).toContain("New line."));
  const p = [...container.querySelectorAll("p")].at(-1);
  expect(p?.getAttribute(SOURCE_RANGE)).toBe("11-44");
});
