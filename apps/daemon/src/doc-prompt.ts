// What the agent is told about a comment on a document (docs/protocol.md §8 "文档批注"). It reaches the session as the
// person's own message, so it reads as one: short, in the second person, with the comment as it was written. The agent's
// last message of the turn is what is kept as the answer, which is why it is asked to make that message the answer.
import type { DocAnchor, DocIntent } from "@cycle/protocol";

const QUOTE_LINES = 12;

const quoted = (text: string): string => {
  const lines = text.split("\n");
  const shown = lines.slice(0, QUOTE_LINES).map((l) => `> ${l}`);
  if (lines.length > QUOTE_LINES) shown.push("> …");
  return shown.join("\n");
};

export const docPrompt = (input: {
  path: string;
  anchor: DocAnchor;
  intent: DocIntent;
  text: string;
}): string => {
  const { path, anchor, intent, text } = input;
  const where =
    anchor.startLine === anchor.endLine
      ? `line ${anchor.startLine}`
      : `lines ${anchor.startLine}–${anchor.endLine}`;
  const head = `A comment on \`${path}\`, ${where}. The text it is about:\n\n${quoted(anchor.quote)}\n`;
  const rest =
    intent === "ask"
      ? [
          "This is a question about that text:",
          "",
          text,
          "",
          "Answer it. Do not change any file: this is a question, not a request to edit.",
        ]
      : [
          "This is a request to change that text:",
          "",
          text,
          "",
          `Make the change in \`${path}\` and nowhere else, as small as it can be, leaving the rest of the document as it is. Then say in a sentence or two what you changed.`,
        ];
  return [
    head,
    ...rest,
    "",
    "Your last message of this turn is saved as the reply to the comment, so write it as the reply itself, in the language the comment is written in, with no account of the steps you took.",
  ].join("\n");
};
