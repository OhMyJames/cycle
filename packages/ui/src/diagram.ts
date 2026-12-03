export type DiagramScheme = "light" | "dark";

export type Drawn =
  | { ok: true; src: string; width: number; height: number; title: string }
  | { ok: false };

const FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif';

const SECURE = [
  "secure",
  "securityLevel",
  "startOnLoad",
  "maxTextSize",
  "suppressErrorRendering",
  "maxEdges",
  "htmlLabels",
  "flowchart",
  "theme",
  "themeVariables",
  "themeCSS",
  "fontFamily",
  "darkMode",
];

export const MAX_SOURCE = 20_000;

const colourOf = (probe: HTMLElement, token: string): string => {
  probe.style.color = `var(${token})`;
  return getComputedStyle(probe).color;
};

const themeOf = (scheme: DiagramScheme): Record<string, string | boolean> => {
  const probe = document.createElement("span");
  probe.hidden = true;
  document.body.append(probe);
  try {
    const c = (token: string) => colourOf(probe, token);
    const ink = c("--cycle-ink");
    const raised = c("--cycle-surface-raised");
    const node = c("--cycle-surface-message");
    const edge = c("--cycle-input-border");
    const line = c("--cycle-ink-muted");
    return {
      darkMode: scheme === "dark",
      fontFamily: FONT,
      fontSize: "14px",
      background: raised,
      primaryColor: node,
      primaryTextColor: ink,
      primaryBorderColor: edge,
      secondaryColor: c("--cycle-surface-hover"),
      secondaryTextColor: ink,
      secondaryBorderColor: edge,
      tertiaryColor: c("--cycle-surface-sidebar"),
      tertiaryTextColor: ink,
      tertiaryBorderColor: c("--cycle-border-default"),
      mainBkg: node,
      nodeBorder: edge,
      nodeTextColor: ink,
      textColor: ink,
      titleColor: ink,
      lineColor: line,
      clusterBkg: c("--cycle-surface-sidebar"),
      clusterBorder: c("--cycle-border-default"),
      edgeLabelBackground: raised,
      noteBkgColor: c("--cycle-surface-hover"),
      noteTextColor: ink,
      noteBorderColor: edge,
      actorBkg: node,
      actorBorder: edge,
      actorTextColor: ink,
      actorLineColor: line,
      signalColor: ink,
      signalTextColor: ink,
      labelTextColor: ink,
    };
  } finally {
    probe.remove();
  }
};

type Mermaid = typeof import("mermaid")["default"];
let loading: Promise<Mermaid> | undefined;
const loadMermaid = (): Promise<Mermaid> => {
  loading ??= import("mermaid").then((module) => module.default);
  return loading;
};

const pictureOf = (svg: string): Drawn => {
  const root = new DOMParser().parseFromString(svg, "text/html").body.firstElementChild;
  if (root === null || root.tagName.toLowerCase() !== "svg") return { ok: false };
  const box = (root.getAttribute("viewBox") ?? "").split(/[\s,]+/).map(Number);
  const width = Math.ceil(box[2] ?? 0);
  const height = Math.ceil(box[3] ?? 0);
  if (!(width > 0 && height > 0)) return { ok: false };
  root.setAttribute("width", String(width));
  root.setAttribute("height", String(height));
  root.removeAttribute("style");
  for (const link of Array.from(root.querySelectorAll("a"))) link.replaceWith(...link.childNodes);
  const title = root.querySelector(":scope > title")?.textContent?.trim() ?? "";
  const text = new XMLSerializer().serializeToString(root);
  return {
    ok: true,
    src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}`,
    width,
    height,
    title,
  };
};

let queue: Promise<unknown> = Promise.resolve();
let count = 0;
const draw = async (source: string, scheme: DiagramScheme): Promise<Drawn> => {
  if (source.trim() === "" || source.length > MAX_SOURCE) return { ok: false };
  const mermaid = await loadMermaid();
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    htmlLabels: false,
    flowchart: { htmlLabels: false },
    theme: "base",
    themeVariables: themeOf(scheme),
    fontFamily: FONT,
    sequence: { actorFontSize: 14, messageFontSize: 14, noteFontSize: 14 },
    secure: SECURE,
    suppressErrorRendering: true,
    deterministicIds: true,
  });
  try {
    count += 1;
    const { svg } = await mermaid.render(`cycle-diagram-${count}`, source);
    return pictureOf(svg);
  } catch {
    return { ok: false };
  }
};

const drawn = new Map<string, Promise<Drawn>>();
const KEPT = 64;

export const drawDiagram = (source: string, scheme: DiagramScheme): Promise<Drawn> => {
  const key = `${scheme}\n${source}`;
  const kept = drawn.get(key);
  if (kept !== undefined) return kept;
  const attempt = () => draw(source, scheme).catch((): Drawn => ({ ok: false }));
  const result = queue.then(attempt, attempt);
  queue = result;
  if (drawn.size >= KEPT) drawn.delete(drawn.keys().next().value ?? "");
  drawn.set(key, result);
  return result;
};
