import { ANSI_DARK, ANSI_LIGHT, type AnsiPalette } from "./terminal-theme.ts";

export type AnsiColor = { named: number } | { rgb: string };

export type AnsiStyle = {
  fg?: AnsiColor;
  bg?: AnsiColor;
  bold?: true;
  dim?: true;
  italic?: true;
  underline?: true;
};

export type AnsiRun = { text: string; style: AnsiStyle };

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const CSI8 = String.fromCharCode(0x9b);

const SEQUENCE = () =>
  new RegExp(
    `${ESC}\\[([0-?]*)[ -/]*([@-~])|${ESC}\\][^${BEL}${ESC}\n]*(?:${BEL}|${ESC}\\\\)?|${ESC}[ -/]*[0-~]?|${CSI8}([0-?]*)[ -/]*([@-~])|[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1a\\x1c-\\x1f\\x7f]`,
    "g",
  );

const hex = (value: number): string => value.toString(16).padStart(2, "0");

const indexed = (index: number | undefined): AnsiColor | undefined => {
  if (index === undefined || !Number.isInteger(index) || index < 0 || index > 255) return undefined;
  if (index < 16) return { named: index };
  if (index >= 232) {
    const grey = 8 + (index - 232) * 10;
    return { rgb: `#${hex(grey)}${hex(grey)}${hex(grey)}` };
  }
  const cube = index - 16;
  const level = (n: number) => (n === 0 ? 0 : 55 + n * 40);
  return {
    rgb: `#${hex(level(Math.floor(cube / 36)))}${hex(level(Math.floor(cube / 6) % 6))}${hex(level(cube % 6))}`,
  };
};

const truecolor = (r?: number, g?: number, b?: number): AnsiColor | undefined =>
  [r, g, b].every((v) => v !== undefined && Number.isInteger(v) && v >= 0 && v <= 255)
    ? { rgb: `#${hex(r as number)}${hex(g as number)}${hex(b as number)}` }
    : undefined;

const colonColor = (sub: number[]): AnsiColor | undefined => {
  if (sub[0] === 5) return indexed(sub[1]);
  if (sub[0] !== 2) return undefined;
  const rgb = sub.length >= 5 ? sub.slice(2, 5) : sub.slice(1, 4);
  return truecolor(...rgb);
};

const number = (part: string): number => (part === "" ? 0 : Number(part));

const apply = (style: AnsiStyle, parameters: string): AnsiStyle => {
  const groups = (parameters === "" ? "0" : parameters).split(";");
  let next: AnsiStyle = { ...style };
  for (let i = 0; i < groups.length; i++) {
    const [head = "", ...rest] = (groups[i] as string).split(":");
    const code = number(head);
    const sub = rest.map(number);
    if (code === 0) next = {};
    else if (code === 1) next.bold = true;
    else if (code === 2) next.dim = true;
    else if (code === 3) next.italic = true;
    else if (code === 4) {
      if (sub[0] === 0) delete next.underline;
      else next.underline = true;
    } else if (code === 22) {
      delete next.bold;
      delete next.dim;
    } else if (code === 23) delete next.italic;
    else if (code === 24) delete next.underline;
    else if (code >= 30 && code <= 37) next.fg = { named: code - 30 };
    else if (code >= 90 && code <= 97) next.fg = { named: code - 90 + 8 };
    else if (code === 39) delete next.fg;
    else if (code >= 40 && code <= 47) next.bg = { named: code - 40 };
    else if (code >= 100 && code <= 107) next.bg = { named: code - 100 + 8 };
    else if (code === 49) delete next.bg;
    else if (code === 38 || code === 48) {
      let color: AnsiColor | undefined;
      if (rest.length > 0) color = colonColor(sub);
      else {
        const kind = number(groups[i + 1] ?? "");
        const after = groups.slice(i + 2, i + (kind === 5 ? 3 : 5)).map(number);
        color = kind === 5 ? indexed(after[0]) : kind === 2 ? truecolor(...after) : undefined;
        i += kind === 5 ? 2 : kind === 2 ? 4 : 0;
      }
      if (color !== undefined) next[code === 38 ? "fg" : "bg"] = color;
    }
  }
  return next;
};

const isStyle = (match: RegExpExecArray): string | undefined => {
  const parameters = match[1] ?? match[3];
  const final = match[2] ?? match[4];
  return final === "m" && parameters !== undefined && !/^[<=>?]/.test(parameters)
    ? parameters
    : undefined;
};

const runsFrom = (text: string, start: number, initial: AnsiStyle): AnsiRun[] => {
  const runs: AnsiRun[] = [];
  let style = initial;
  let at = start;
  const push = (words: string) => {
    if (words === "") return;
    const last = runs.at(-1);
    if (last !== undefined && last.style === style) last.text += words;
    else runs.push({ text: words, style });
  };
  const sequence = SEQUENCE();
  sequence.lastIndex = start;
  for (let match = sequence.exec(text); match !== null; match = sequence.exec(text)) {
    push(text.slice(at, match.index));
    at = match.index + match[0].length;
    const parameters = isStyle(match);
    if (parameters !== undefined) style = apply(style, parameters);
  }
  push(text.slice(at));
  return runs;
};

export const parseAnsi = (text: string): AnsiRun[] => runsFrom(text, 0, {});

const styleAt = (text: string, end: number): AnsiStyle => {
  let style: AnsiStyle = {};
  const sequence = SEQUENCE();
  for (
    let match = sequence.exec(text);
    match !== null && match.index < end;
    match = sequence.exec(text)
  ) {
    const parameters = isStyle(match);
    if (parameters !== undefined) style = apply(style, parameters);
  }
  return style;
};

export const ansiLines = (runs: AnsiRun[]): AnsiRun[][] => {
  const lines: AnsiRun[][] = [[]];
  let returned = false;
  for (const run of runs) {
    run.text.split("\n").forEach((part, index) => {
      if (index > 0) {
        lines.push([]);
        returned = false;
      }
      const pieces = part.split("\r");
      pieces.forEach((piece, at) => {
        if (at > 0) returned = true;
        if (piece === "") return;
        if (returned) {
          lines[lines.length - 1] = [];
          returned = false;
        }
        lines.at(-1)?.push({ text: piece, style: run.style });
      });
    });
  }
  return lines;
};

export const linesText = (lines: AnsiRun[][]): string =>
  lines.map((line) => line.map((run) => run.text).join("")).join("\n");

export const plainText = (text: string): string => linesText(ansiLines(parseAnsi(text)));

export const ansiTail = (text: string, count: number): { lines: AnsiRun[][]; total: number } => {
  let total = 1;
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) total += 1;
  let from = 0;
  let end = text.length;
  for (let found = 0; found < count; found++) {
    const at = end === 0 ? -1 : text.lastIndexOf("\n", end - 1);
    if (at === -1) {
      end = -1;
      break;
    }
    end = at;
  }
  if (end !== -1) from = end + 1;
  const lines = ansiLines(runsFrom(text, from, from === 0 ? {} : styleAt(text, from)));
  return { lines, total };
};

const luminance = (color: string): number => {
  const [r, g, b] = [1, 3, 5].map((at) => {
    const c = Number.parseInt(color.slice(at, at + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

export const contrast = (a: string, b: string): number => {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
};

const readable = (color: string, ground: string, to: string): string => {
  for (let step = 0; step <= 20; step++) {
    const mixed = [1, 3, 5]
      .map((at) => {
        const [c, t] = [color, to].map((x) => Number.parseInt(x.slice(at, at + 2), 16)) as [
          number,
          number,
        ];
        return hex(Math.round(c + ((t - c) * step) / 20));
      })
      .join("");
    if (contrast(`#${mixed}`, ground) >= 4.5) return `#${mixed}`;
  }
  return to;
};

export const OUTPUT_GROUND = { light: "#f2f2f4", dark: "#222224" };

const ORDER: (keyof AnsiPalette)[] = [
  "black",
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
  "brightBlack",
  "brightRed",
  "brightGreen",
  "brightYellow",
  "brightBlue",
  "brightMagenta",
  "brightCyan",
  "brightWhite",
];

export const ANSI_COLORS: string[] = ORDER.map(
  (name) =>
    `light-dark(${readable(ANSI_LIGHT[name], OUTPUT_GROUND.light, "#000000")}, ${readable(ANSI_DARK[name], OUTPUT_GROUND.dark, "#ffffff")})`,
);
