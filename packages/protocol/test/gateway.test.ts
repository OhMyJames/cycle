import { expect, test } from "bun:test";
import { GatewayBaseUrlSchema, GatewaySetParamsSchema, GatewayTokenSchema } from "../src/index.ts";

test("a gateway URL is https or loopback http, has no query, and loses its trailing slash", () => {
  expect(GatewayBaseUrlSchema.parse("https://cycle.ops.shrimpdot.ai/gateway/")).toBe(
    "https://cycle.ops.shrimpdot.ai/gateway",
  );
  expect(GatewayBaseUrlSchema.parse("http://127.0.0.1:8080")).toBe("http://127.0.0.1:8080");
  for (const bad of [
    "http://example.com",
    "https://a.com/?x=1",
    "https://a.com/#f",
    "https://a.com?",
    "ftp://a.com",
    "nope",
  ])
    expect(GatewayBaseUrlSchema.safeParse(bad).success).toBe(false);
});

test("a gateway token starts with cyc_gw_ and is one line", () => {
  expect(GatewayTokenSchema.safeParse("cyc_gw_abc").success).toBe(true);
  for (const bad of [
    "cyc_gw_",
    "abc_gw_xyz1",
    "cyc_gw_a\nb",
    "cyc_gw_a\0b",
    `cyc_gw_${"a".repeat(600)}`,
  ])
    expect(GatewayTokenSchema.safeParse(bad).success).toBe(false);
});

test("set params are bounded", () => {
  const ok = { baseUrl: "https://a.com/", token: "cyc_gw_abc", userId: "u", label: "cycle@local" };
  expect(GatewaySetParamsSchema.parse(ok).baseUrl).toBe("https://a.com");
  expect(GatewaySetParamsSchema.safeParse({ ...ok, label: "" }).success).toBe(false);
  expect(GatewaySetParamsSchema.safeParse({ ...ok, userId: "" }).success).toBe(false);
  expect(GatewaySetParamsSchema.safeParse({ ...ok, email: "x".repeat(255) }).success).toBe(false);
});
