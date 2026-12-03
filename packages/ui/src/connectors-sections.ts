export const CONNECTORS_SECTIONS = ["plugins", "mcp"] as const;
export type ConnectorsSection = (typeof CONNECTORS_SECTIONS)[number];
