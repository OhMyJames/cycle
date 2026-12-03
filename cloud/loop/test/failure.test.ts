import { expect, test } from "bun:test";
import { summarizeFailure } from "../src/criteria.ts";

const ESC = String.fromCharCode(27);

test("strips ANSI colors from short output", () => {
  expect(summarizeFailure(`Done in ${ESC}[34m64ms${ESC}[39m`)).toBe("Done in 64ms");
});

test("strips ANSI from long output and keeps failure blocks", () => {
  const filler = "pass line\n".repeat(600);
  const out = `${filler}${ESC}[31merror:${ESC}[39m boom\n${filler}`;
  const got = summarizeFailure(out);
  expect(got).toContain("error: boom");
  expect(got).not.toContain(ESC);
  expect(got.length).toBeLessThanOrEqual(3100);
});
