// "Never call a write a read" (eb93bff6), over every way a sed script can be spelled (92169ce6 fixed the same for
// bundled flags): a label says the command only reads, so a wrong one hides a write from the person.
import { expect, test } from "bun:test";
import fc from "fast-check";
import { commandLabel } from "../src/model/command-label.ts";
import { RUNS } from "./arbitraries.ts";

const PRINTS = ["p", "1p", "1,40p", "$p", "5p"];
/** Scripts that write a file, run a command, or change what is printed: none of them is a plain read. */
const ACTS = [
  "w /tmp/x",
  "1w /tmp/x",
  "e date",
  "s/a/b/w /tmp/x",
  "s/a/b/",
  "/re/p",
  "d",
  "W /tmp/x",
];

/** The ways sed is handed one script with `-n`. */
const spellings = (script: string): string[] => [
  `sed -n '${script}' a.txt`,
  `sed -n -e '${script}' a.txt`,
  `sed -n '-e${script}' a.txt`,
  `sed '-ne${script}' a.txt`,
  `sed -ne '${script}' a.txt`,
  `sed --quiet --expression='${script}' a.txt`,
  `sed --quiet --expression '${script}' a.txt`,
  `sed -n --expression='${script}' -- a.txt`,
];

/** With its script given by a flag, a word after it is a file, not a script: `sed -n -ew/x 1p a.txt` writes. */
const beside = (script: string): string[] => [
  `sed -n '-e${script}' 1p a.txt`,
  `sed '-ne${script}' 1p a.txt`,
  `sed -n --expression='${script}' 1p a.txt`,
  `sed -n --expression '${script}' 1p a.txt`,
];

test("no spelling of a sed that writes, runs or edits is labelled", () => {
  fc.assert(
    fc.property(fc.constantFrom(...ACTS), fc.nat(11), (script, which) => {
      expect(
        commandLabel([...spellings(script), ...beside(script)][which] as string),
      ).toBeUndefined();
    }),
    RUNS,
  );
});

test("every spelling of the same plain print is labelled the same", () => {
  for (const script of PRINTS) {
    const labels = spellings(script).map((command) => commandLabel(command));
    for (const label of labels) expect(label).toEqual({ kind: "read", detail: "a.txt", count: 1 });
  }
});
