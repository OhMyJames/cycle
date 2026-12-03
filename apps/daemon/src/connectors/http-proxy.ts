export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

const TO_SERVER = [
  "accept",
  "content-type",
  "mcp-session-id",
  "mcp-protocol-version",
  "last-event-id",
] as const;

const TO_AGENT = [
  "content-type",
  "mcp-session-id",
  "mcp-protocol-version",
  "cache-control",
] as const;

export type HeldRequest = {
  method: string;
  headers: Record<string, string>;
  body: ArrayBuffer | undefined;
  signal: AbortSignal;
};

export const hold = async (request: Request): Promise<HeldRequest> => {
  const headers: Record<string, string> = {};
  for (const name of TO_SERVER) {
    const value = request.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  const body =
    request.method === "GET" || request.method === "HEAD" || request.method === "DELETE"
      ? undefined
      : await request.arrayBuffer();
  return { method: request.method, headers, body, signal: request.signal };
};

export const send = async (
  fetchImpl: Fetch,
  url: string,
  held: HeldRequest,
  credentials: Record<string, string>,
): Promise<Response> => {
  const upstream = await fetchImpl(url, {
    method: held.method,
    headers: { ...held.headers, ...credentials },
    ...(held.body !== undefined ? { body: held.body } : {}),
    redirect: "error",
    signal: held.signal,
  });
  const headers = new Headers();
  for (const name of TO_AGENT) {
    const value = upstream.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  return new Response(upstream.body, { status: upstream.status, headers });
};
