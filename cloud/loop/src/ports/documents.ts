import * as P from "@cycle/protocol/loop";

export type TicketDocumentsPort = {
  listTicketDocuments(projectKey: string, ticketKey: string): Promise<P.LoopTicketDocument[]>;
  listTicketDocumentPins(projectKey: string, ticketKey: string): Promise<P.LoopTicketDocumentPin[]>;
  pinTicketDocuments(
    projectKey: string,
    ticketKey: string,
    pins?: readonly P.LoopTicketDocumentPinInput[],
    pinnedBy?: string,
  ): Promise<P.LoopTicketDocumentPin[]>;
  releaseTicketDocumentPins(projectKey: string, ticketKey: string): Promise<number>;
  readTicketDocumentContent(
    projectKey: string,
    ticketKey: string,
    documentId: string,
    version?: number,
  ): Promise<P.LoopTicketDocumentContentResult>;
};

export type GatewayTicketDocumentsOptions = {
  baseUrl: string;
  token: string;
  fetch?: typeof fetch;
};

const enc = encodeURIComponent;

async function readErrorMessage(res: Response): Promise<string> {
  try {
    const raw = (await res.json()) as { error?: unknown; message?: unknown };
    if (typeof raw.message === "string" && raw.message.trim()) return raw.message.trim();
    if (typeof raw.error === "string" && raw.error.trim()) return raw.error.trim();
  } catch {}
  return `gateway documents request failed (${res.status})`;
}

export function createGatewayTicketDocuments(
  opts: GatewayTicketDocumentsOptions,
): TicketDocumentsPort {
  const base = opts.baseUrl.replace(/\/+$/, "");
  const doFetch = opts.fetch ?? fetch;
  const headers = (withBody: boolean): Record<string, string> => ({
    authorization: `Bearer ${opts.token}`,
    ...(withBody ? { "content-type": "application/json" } : {}),
  });

  const request = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    const res = await doFetch(`${base}${path}`, {
      method,
      headers: headers(body !== undefined),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) throw new Error(await readErrorMessage(res));
    return res.json();
  };

  return {
    async listTicketDocuments(projectKey, ticketKey) {
      const data = await request(
        "GET",
        `/v1/projects/${enc(projectKey)}/tickets/${enc(ticketKey)}/documents`,
      );
      return P.LoopTicketDocumentsListResultSchema.parse(data).documents;
    },
    async listTicketDocumentPins(projectKey, ticketKey) {
      const data = await request(
        "GET",
        `/v1/projects/${enc(projectKey)}/tickets/${enc(ticketKey)}/documents/pins`,
      );
      return P.LoopTicketDocumentPinsListResultSchema.parse(data).pins;
    },
    async pinTicketDocuments(projectKey, ticketKey, pins) {
      const data = await request(
        "POST",
        `/v1/projects/${enc(projectKey)}/tickets/${enc(ticketKey)}/documents/pins`,
        pins === undefined ? {} : { pins },
      );
      return P.LoopTicketDocumentPinsListResultSchema.parse(data).pins;
    },
    async releaseTicketDocumentPins(projectKey, ticketKey) {
      const data = await request(
        "DELETE",
        `/v1/projects/${enc(projectKey)}/tickets/${enc(ticketKey)}/documents/pins`,
      );
      return P.LoopTicketDocumentPinsReleaseResultSchema.parse(data).released;
    },
    async readTicketDocumentContent(projectKey, ticketKey, documentId, version) {
      if (version !== undefined && (!Number.isInteger(version) || version < 1)) {
        throw new Error("version must be a positive integer");
      }
      const query = version !== undefined ? `?version=${version}` : "";
      const data = await request(
        "GET",
        `/v1/projects/${enc(projectKey)}/tickets/${enc(ticketKey)}/documents/${enc(documentId)}/content${query}`,
      );
      return P.LoopTicketDocumentContentResultSchema.parse(data);
    },
  };
}
