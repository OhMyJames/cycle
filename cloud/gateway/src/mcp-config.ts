export type McpProjectAccess = "member";
export type McpClient = {
  clientId: string;
  name: string;
  redirectUris: string[];
  projectAccess?: McpProjectAccess;
};
export type McpConfig = { resource: string; clients: McpClient[] };
export function loadMcpConfig(
  env: Record<string, string | undefined>,
  base: string,
  reservedClientIds: readonly string[],
): McpConfig | undefined {
  const enabled = env.CYCLE_GATEWAY_MCP_ENABLED;
  if (enabled !== undefined && enabled !== "0" && enabled !== "1")
    throw Error("CYCLE_GATEWAY_MCP_ENABLED must be 0 or 1");
  if (enabled !== "1") return undefined;
  const raw = env.CYCLE_GATEWAY_MCP_CLIENTS_JSON ?? "";
  let clients: unknown;
  try {
    clients = JSON.parse(raw);
  } catch {
    throw Error("invalid MCP client configuration");
  }
  if (!Array.isArray(clients) || !clients.length || clients.length > 32)
    throw Error("invalid MCP clients");
  const ids = new Set<string>();
  for (const c of clients) {
    if (
      !c ||
      typeof c.clientId !== "string" ||
      !/^[a-zA-Z0-9._-]{1,128}$/.test(c.clientId) ||
      reservedClientIds.includes(c.clientId) ||
      ids.has(c.clientId) ||
      typeof c.name !== "string" ||
      !c.name.trim() ||
      c.name.trim() !== c.name ||
      [...c.name].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) ||
      c.name.length > 200 ||
      (c.projectAccess !== undefined && c.projectAccess !== "member") ||
      !Array.isArray(c.redirectUris) ||
      !c.redirectUris.length ||
      c.redirectUris.length > 16
    )
      throw Error("invalid MCP client");
    ids.add(c.clientId);
    for (const value of c.redirectUris) {
      if (typeof value !== "string" || value.length > 2048) throw Error("invalid MCP callback");
      const u = new URL(value);
      const loop = u.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(u.hostname);
      if (
        (!loop && u.protocol !== "https:") ||
        u.username ||
        u.password ||
        u.hash ||
        u.href !== value
      )
        throw Error("invalid MCP callback");
    }
  }
  return { resource: `${base}/cycle/mcp`, clients: clients as McpClient[] };
}
export function matchesMcpRedirect(client: McpClient, value: string): boolean {
  try {
    const u = new URL(value);
    if (u.username || u.password || u.hash || value.length > 2048) return false;
    return client.redirectUris.some((raw) => {
      const allowed = new URL(raw);
      if (allowed.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(allowed.hostname)) {
        return (
          u.protocol === allowed.protocol &&
          u.hostname === allowed.hostname &&
          !!u.port &&
          u.pathname === allowed.pathname &&
          u.search === allowed.search
        );
      }
      return value === raw;
    });
  } catch {
    return false;
  }
}
