// The output's tail is the end of the whole output (85af6fa0 made the tail read only the last lines): the same lines,
// and the same count, whatever escapes the command printed.
import { expect, test } from "bun:test";
import fc from "fast-check";
import { ansiLines, ansiTail, parseAnsi, plainText } from "../src/ansi.ts";
import { RUNS } from "./arbitraries.ts";

const E = "\x1b";
const PIECES = [
  "a",
  "b",
  "\n",
  "\r",
  "\r\n",
  `${E}[31m`,
  `${E}[0m`,
  `${E}[1;32m`,
  `${E}]0;title\x07`,
  `${E}]8;;http://x`,
  `${E}\\`,
  "\x07",
  `${E}(B`,
  `${E}[2K`,
  "\t",
];
const output = fc.array(fc.constantFrom(...PIECES), { maxLength: 30 }).map((p) => p.join(""));

test("the last n lines are the whole output's last n lines, and the count agrees", () => {
  fc.assert(
    fc.property(output, fc.integer({ min: 1, max: 6 }), (text, n) => {
      const all = ansiLines(parseAnsi(text));
      const tail = ansiTail(text, n);
      expect(tail.total).toBe(all.length);
      expect(tail.lines).toEqual(all.slice(-n));
    }),
    RUNS,
  );
});

test("plain text has no control character but a tab, and reading it again changes nothing", () => {
  fc.assert(
    fc.property(output, (text) => {
      const plain = plainText(text);
      const controls = [...plain].filter((ch) => {
        const code = ch.charCodeAt(0);
        return (code < 0x20 && ch !== "\t" && ch !== "\n") || code === 0x7f;
      });
      expect(controls).toEqual([]);
      expect(plainText(plain)).toBe(plain);
    }),
    RUNS,
  );
});
