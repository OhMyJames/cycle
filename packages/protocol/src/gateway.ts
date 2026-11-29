import { z } from "zod";
import { cycleMethod } from "./method.ts";
import { DoneSchema } from "./methods.ts";

/**
 * The cloud gateway credential (docs/protocol.md §18): the `cyc_gw_` token the desktop mints at `cloud/gateway` and
 * hands to each daemon. It goes in and never comes out: `status` says whether one is kept, never the token.
 */

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** https, or http to a loopback address; no query or fragment; no trailing slash. */
export const GatewayBaseUrlSchema = z
  .string()
  .min(1)
  .max(2048)
  .refine((v) => {
    try {
      const u = new URL(v);
      if (u.search !== "" || u.hash !== "" || v.includes("?") || v.includes("#")) return false;
      if (u.username !== "" || u.password !== "") return false;
      return u.protocol === "https:" || (u.protocol === "http:" && LOOPBACK_HOSTS.has(u.hostname));
    } catch {
      return false;
    }
  }, "A gateway URL is https, or http to a loopback address, without query or fragment")
  .transform((v) => v.replace(/\/+$/, ""));

export const GATEWAY_TOKEN_PREFIX = "cyc_gw_";

/** One line, `cyc_gw_` first. */
export const GatewayTokenSchema = z
  .string()
  .min(8)
  .max(512)
  .refine((v) => v.startsWith(GATEWAY_TOKEN_PREFIX) && !/[\n\r\0]/.test(v), "Not a gateway token");

export const GatewaySetParamsSchema = z.object({
  baseUrl: GatewayBaseUrlSchema,
  token: GatewayTokenSchema,
  userId: z.string().min(1).max(128),
  email: z.string().max(254).optional(),
  label: z.string().min(1).max(100),
});
export type GatewaySetParams = z.infer<typeof GatewaySetParamsSchema>;

export const GatewayStatusResultSchema = z.object({
  configured: z.boolean(),
  baseUrl: z.string().optional(),
  userId: z.string().optional(),
  email: z.string().optional(),
  label: z.string().optional(),
  updatedAt: z.string().optional(),
});
export type GatewayStatus = z.infer<typeof GatewayStatusResultSchema>;

export const gatewayStatus = cycleMethod(
  "_cycle/gateway/status",
  z.object({}),
  GatewayStatusResultSchema,
);

/** Keeps the credential (replaces any); the daemon writes it to `gateway.json`, mode 0600. */
export const gatewaySet = cycleMethod("_cycle/gateway/set", GatewaySetParamsSchema, DoneSchema);

/** Removes the credential; none kept is already removed. */
export const gatewayClear = cycleMethod("_cycle/gateway/clear", z.object({}), DoneSchema);
