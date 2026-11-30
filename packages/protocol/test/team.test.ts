import { describe, expect, test } from "bun:test";
import {
  GATEWAY_AUTH_NEEDED_REASONS,
  GATEWAY_AUTH_NEEDED_SOURCES,
  GatewayAuthNeededSchema,
  NOTIFICATIONS,
  TEAM_REASONS,
  TEAM_STATES,
  TeamStatusSchema,
  teamRefresh,
  teamStatus,
} from "../src/index.ts";

describe("team models", () => {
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
  test("names the methods and notifications, and accepts optional refresh force", () => {
    expect(teamStatus.name).toBe("_cycle/team/status");
    expect(teamRefresh.name).toBe("_cycle/team/refresh");
    expect(NOTIFICATIONS.teamChanged).toBe("_cycle/team_changed");
    expect(NOTIFICATIONS.gatewayAuthNeeded).toBe("_cycle/gateway_auth_needed");
    expect(teamStatus.params.parse({})).toEqual({});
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
