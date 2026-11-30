import { describe, expect, test } from "bun:test";
import {
  GATEWAY_AUTH_NEEDED_REASONS,
  GATEWAY_AUTH_NEEDED_SOURCES,
  GatewayAuthNeededSchema,
  NOTIFICATIONS,
  TEAM_REASONS,
  TEAM_STATES,
  TeamCredentialsSchema,
  TeamStatusSchema,
  teamClear,
  teamRefresh,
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
    expect(TEAM_REASONS).toEqual([
      "unauthorized",
      "account_disabled",
      "unreachable",
      "rate_limited",
      "budget_exceeded",
      "not_configured",
      "gateway_error",
      "empty_catalog",
      "renewal_throttled",
      "other",
    ]);
    const base = {
      state: "error" as const,
      sub: null,
      tokenId: null,
      label: null,
      syncedAt: null,
      models: [],
    };
    for (const reason of TEAM_REASONS) {
      const parsed = TeamStatusSchema.parse({ ...base, reason, token: "leak" });
      expect(parsed.reason).toBe(reason);
      expect("token" in parsed).toBe(false);
    }
    expect(TeamStatusSchema.safeParse({ ...base, reason: "boom" }).success).toBe(false);
  });
  test("names the notifications, accepts optional refresh force and revoke", () => {
    expect(NOTIFICATIONS.teamChanged).toBe("_cycle/team_changed");
    expect(NOTIFICATIONS.gatewayAuthNeeded).toBe("_cycle/gateway_auth_needed");
    expect(teamClear.params.parse({ revoke: true })).toEqual({ revoke: true });
    expect(teamRefresh.params.parse({})).toEqual({});
    expect(teamRefresh.params.parse({ force: true })).toEqual({ force: true });
    expect(teamRefresh.params.parse({ force: false })).toEqual({ force: false });
    expect(teamRefresh.params.safeParse({ force: "yes" }).success).toBe(false);
  });
  test("gateway_auth_needed accepts fixed reason and source words and strips secrets", () => {
    expect(GATEWAY_AUTH_NEEDED_REASONS).toEqual(["unauthorized", "account_disabled"]);
    expect(GATEWAY_AUTH_NEEDED_SOURCES).toEqual(["refresh", "inference"]);
    for (const reason of GATEWAY_AUTH_NEEDED_REASONS) {
      for (const source of GATEWAY_AUTH_NEEDED_SOURCES) {
        const parsed = GatewayAuthNeededSchema.parse({
          reason,
          source,
          token: "cyc_gw_secret",
          message: "raw upstream error",
        });
        expect(parsed).toEqual({ reason, source });
        expect("token" in parsed).toBe(false);
        expect("message" in parsed).toBe(false);
      }
    }
    expect(
      GatewayAuthNeededSchema.safeParse({ reason: "unreachable", source: "refresh" }).success,
    ).toBe(false);
    expect(
      GatewayAuthNeededSchema.safeParse({ reason: "unauthorized", source: "startup" }).success,
    ).toBe(false);
    expect(GatewayAuthNeededSchema.safeParse({}).success).toBe(false);
  });
});
