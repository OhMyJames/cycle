import { cleanup, render } from "@testing-library/react";
import { defaultRehypePlugins, defaultRemarkPlugins, Streamdown } from "streamdown";
import { afterEach, expect, test } from "vitest";
import type { DocAnchor } from "../../src/api.ts";
import { alignText } from "../../src/doc/align.ts";
import { docPositions, SOURCE_RANGE } from "../../src/doc/positions.ts";
import { anchorOf, lineStartsOf } from "../../src/doc/selection.ts";

afterEach(cleanup);

type Hast = {
  position?: { start: { offset?: number }; end: { offset?: number } };
  children?: Hast[];
};

/** Streamdown's own link draws no attributes of ours, so a link is given its place from the node it was made from. */
const link = ({ node, children, href }: { node: Hast; children?: unknown; href?: string }) => (
  <a
    href={href}
    {...{ [SOURCE_RANGE]: `${node.position?.start.offset}-${node.position?.end.offset}` }}
  >
    {children as never}
  </a>
);

const draw = (source: string, mode: "static" | "streaming" = "static") =>
  render(
    <Streamdown
      mode={mode}
      skipHtml
      controls={false}
      rehypePlugins={[...Object.values(defaultRehypePlugins), docPositions] as never}
      remarkPlugins={Object.values(defaultRemarkPlugins) as never}
      components={{ a: link } as never}
    >
      {source}
    </Streamdown>,
  ).container;

const DOC = [
  "# 标题 **粗**",
  "",
  "第一段:有 **加粗字** 和 `行内代码` 以及 [链接文字](https://a.example/x) 还有转义 \\*星号\\* 与 &amp; 实体。",
  "",
  "- 列表一 apple",
  "  - 嵌套 apple",
  "- 列表二",
  "",
  "1. 有序一",
  "2. 有序二 apple",
  "",
  "| 列A | 列B |",
  "| --- | --- |",
  "| 值 apple | `代码` 和 a\\|b |",
  "",
  "apple 重复 apple 重复 **apple**",
  "",
  "> 引用 *斜体* 文字",
  "",
  "[b](https://a.example/a)a 后面 _下划线斜体_ 和 ``带`反引号`` 代码",
  "",
  "硬换行前  ",
  "硬换行后",
  "",
  "软换行第一行",
  "软换行第二行",
  "",
  "```ts",
  "const apple = 1;",
  "```",
].join("\n");

/** The nth place (counting across text nodes) where `want` is in the drawn text, as a range. */
const find = (root: HTMLElement, want: string, nth = 0): Range => {
  const texts: Text[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let t = walker.nextNode(); t !== null; t = walker.nextNode()) texts.push(t as Text);
  const flat = texts.map((t) => t.data).join("");
  let at = -1;
  for (let i = 0; i <= nth; i++) at = flat.indexOf(want, at + 1);
  if (at < 0) throw new Error(`"${want}" is not drawn`);
  const locate = (pos: number, end: boolean): [Text, number] => {
    let seen = 0;
    for (const t of texts) {
      if (pos < seen + t.data.length || (end && pos === seen + t.data.length))
        return [t, pos - seen];
      seen += t.data.length;
    }
    throw new Error("out of range");
  };
  const range = document.createRange();
  const [a, ao] = locate(at, false);
  const [b, bo] = locate(at + want.length, true);
  range.setStart(a, ao);
  range.setEnd(b, bo);
  return range;
};

/** The source text an anchor covers. */
const sliceOf = (source: string, anchor: DocAnchor): string => {
  const starts = lineStartsOf(source);
  const from = (starts[anchor.startLine - 1] ?? 0) + anchor.startColumn;
  const to = (starts[anchor.endLine - 1] ?? 0) + anchor.endColumn;
  return source.slice(from, to);
};

const selected = (root: HTMLElement, want: string, nth = 0) =>
  anchorOf(root, DOC, alignText(root, DOC), find(root, want, nth));

// [what the person selects as drawn, which of its occurrences, the source it comes to]
const CASES: [string, number, string][] = [
  ["加粗字", 0, "加粗字"],
  ["有 加粗字 和", 0, "有 **加粗字** 和"],
  ["行内代码", 0, "行内代码"],
  ["以及 链接文字 还有", 0, "以及 [链接文字](https://a.example/x) 还有"],
  ["星号", 0, "星号"],
  ["与 & 实体", 0, "与 &amp; 实体"],
  ["列表一 apple", 0, "列表一 apple"],
  ["嵌套 apple", 0, "嵌套 apple"],
  ["有序二 apple", 0, "有序二 apple"],
  ["值 apple", 0, "值 apple"],
  ["a|b", 0, "a\\|b"],
  ["apple 重复 apple", 0, "apple 重复 apple"],
  ["apple", 4, "apple"],
  ["apple", 6, "apple"],
  ["引用 斜体 文字", 0, "引用 *斜体* 文字"],
  ["ba", 0, "b](https://a.example/a)a"],
  ["下划线斜体", 0, "下划线斜体"],
  ["带`反引号 代码", 0, "带`反引号`` 代码"],
  ["硬换行前", 0, "硬换行前"],
  ["硬换行后", 0, "硬换行后"],
];

test("every element that came from the source says where, and the document is drawn whole", () => {
  const root = draw(DOC);
  const ranges = [...root.querySelectorAll(`[${SOURCE_RANGE}]`)].map((el) =>
    el.getAttribute(SOURCE_RANGE),
  );
  expect(ranges.length).toBeGreaterThan(10);
  // Whole-document offsets: a block far down starts past the middle of the source.
  const offsets = ranges.map((r) => Number(r?.split("-")[0]));
  expect(Math.max(...offsets)).toBeGreaterThan(DOC.length / 2);
});

test("a document drawn in blocks counts each block's places from its own start, which is why it is drawn whole", () => {
  const root = draw(DOC, "streaming");
  const starts = [...root.querySelectorAll(`h1, p, ul, ol, table, blockquote`)].map((el) =>
    Number(el.getAttribute(SOURCE_RANGE)?.split("-")[0]),
  );
  // Each block starts at 0 or near it.
  expect(starts.filter((n) => n === 0).length).toBeGreaterThan(1);
});

for (const [want, nth, expected] of CASES) {
  test(`"${want}"${nth > 0 ? ` (#${nth})` : ""} is taken back to ${JSON.stringify(expected)}`, () => {
    const root = draw(DOC);
    const result = selected(root, want, nth);
    if (!result.ok) throw new Error(`refused: ${result.reason}`);
    expect(sliceOf(DOC, result.anchor)).toBe(expected);
    expect(result.anchor.quote).toBe(want.trim());
  });
}

test("a selection over more than one line of a paragraph is a place that spans them", () => {
  const root = draw(DOC);
  const result = selected(root, "软换行第一行\n软换行第二行");
  if (!result.ok) throw new Error(result.reason);
  expect(result.anchor.endLine).toBe(result.anchor.startLine + 1);
  expect(sliceOf(DOC, result.anchor)).toBe("软换行第一行\n软换行第二行");
});

test("a selection from one paragraph into another, or into a list, is refused as running across", () => {
  const root = draw(DOC);
  const range = find(root, "实体。");
  range.setEnd(find(root, "列表一").endContainer, find(root, "列表一").endOffset);
  expect(anchorOf(root, DOC, alignText(root, DOC), range)).toEqual({ ok: false, reason: "across" });
  const cells = find(root, "列A");
  cells.setEnd(find(root, "列B").endContainer, find(root, "列B").endOffset);
  expect(anchorOf(root, DOC, alignText(root, DOC), cells)).toEqual({ ok: false, reason: "across" });
});

test("nothing selected, or only space, is empty", () => {
  const root = draw(DOC);
  const maps = alignText(root, DOC);
  const collapsed = document.createRange();
  collapsed.setStart(find(root, "加粗字").startContainer, 0);
  collapsed.collapse(true);
  expect(anchorOf(root, DOC, maps, collapsed)).toEqual({ ok: false, reason: "empty" });
  expect(anchorOf(root, DOC, maps, find(root, "字 和", 0)).ok).toBe(true);
  expect(anchorOf(root, DOC, maps, find(root, " ", 0))).toEqual({ ok: false, reason: "empty" });
});

test("text in a code block is not commented on", () => {
  const root = draw(DOC);
  expect(selected(root, "const apple = 1;")).toEqual({ ok: false, reason: "code" });
});

test("the first characters of an item are not found in its own number or bullet", () => {
  const source = "1. 1st place\n2. 2 apples\n\n- - a\n\n# #1 topic\n";
  const root = draw(source);
  const maps = alignText(root, source);
  const at = (text: string) => {
    const node = [...maps.keys()].find((n) => n.data === text);
    return node === undefined ? undefined : maps.get(node)?.[0];
  };
  expect(at("1st place")).toBe(source.indexOf("1st place"));
  expect(at("2 apples")).toBe(source.indexOf("2 apples"));
  expect(at("#1 topic")).toBe(source.indexOf("#1 topic"));
});
