export type WebRoute =
  | { view: "projects" }
  | { view: "documents"; projectKey: string }
  | { view: "document"; projectKey: string; documentId: string; version?: number | undefined };

function safeDecode(segment: string): string | null {
  try {
    const decoded = decodeURIComponent(segment);
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

export function parseHashRoute(rawHash: string): WebRoute {
  const stripped = rawHash.replace(/^#/, "");
  const [pathPart = "", queryPart = ""] = stripped.split("?", 2);
  const parts = pathPart.split("/").filter(Boolean);
  if (parts[0] === "projects" && parts.length === 2) {
    const projectKey = safeDecode(parts[1] ?? "");
    if (projectKey) return { view: "documents", projectKey };
  }
  if (parts[0] === "projects" && parts[2] === "docs" && parts.length === 4) {
    const projectKey = safeDecode(parts[1] ?? "");
    const documentId = safeDecode(parts[3] ?? "");
    if (projectKey && documentId) {
      const rawV = new URLSearchParams(queryPart).get("v");
      const parsed = rawV !== null && /^[1-9]\d*$/.test(rawV) ? Number(rawV) : undefined;
      return { view: "document", projectKey, documentId, version: parsed };
    }
  }
  return { view: "projects" };
}

export function formatHashRoute(route: WebRoute): string {
  if (route.view === "projects") return "#/";
  const project = encodeURIComponent(route.projectKey);
  if (route.view === "documents") return `#/projects/${project}`;
  const doc = encodeURIComponent(route.documentId);
  const query = route.version !== undefined ? `?v=${route.version}` : "";
  return `#/projects/${project}/docs/${doc}${query}`;
}
