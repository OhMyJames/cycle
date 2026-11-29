import { describe, expect, test } from "bun:test";
import {
  NOTIFICATIONS,
  TEAM_REASONS,
  TEAM_STATES,
  TeamCredentialsSchema,
  TeamStatusSchema,
  teamClear,
} from "../src/index.ts";

describe("team models", () => {
  const creds = { sub: "u", tokenId: 1, token: "t", label: "cycle@mac#abc123" };
  test("accepts https and loopback http gateways, refuses the rest", () => {
    for (const gatewayUrl of [
      "https://llm-portal.ops.shrimpdot.ai",
      "http://127.0.0.1:8080",
      "http://localhost:3000",
      "http://[::1]:3000",
    ]) {
      expect(TeamCredentialsSchema.safeParse({ ...creds, gatewayUrl }).success).toBe(true);
    }
    for (const gatewayUrl of [
      "http://llm-portal.ops.shrimpdot.ai",
      "https://user:pw@llm-portal.ops.shrimpdot.ai",
      "ftp://127.0.0.1",
      "nope",
    ]) {
      expect(TeamCredentialsSchema.safeParse({ ...creds, gatewayUrl }).success).toBe(false);
    }
  });
  test("a status has fixed states and reasons, and no token field", () => {
    expect(TEAM_STATES).toEqual(["disconnected", "connecting", "connected", "error"]);
    expect(TEAM_REASONS).toContain("empty_catalog");
    const status = TeamStatusSchema.parse({
      state: "error",
      sub: null,
      tokenId: null,
      label: null,
      reason: "unreachable",
      syncedAt: null,
      models: [],
      token: "leak",
    });
    expect("token" in status).toBe(false);
    expect(TeamStatusSchema.safeParse({ ...status, reason: "boom" }).success).toBe(false);
  });
  test("names the notification and takes an optional revoke", () => {
    expect(NOTIFICATIONS.teamChanged).toBe("_cycle/team_changed");
    expect(teamClear.params.parse({ revoke: true })).toEqual({ revoke: true });
  });
});
