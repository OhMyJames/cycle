// Concurrency and lease settings (CYC-575). The loop schedules graph nodes onto run slots per role; these are the
// numbers. Every field is optional in the file; one left out keeps its default. Validation is in `parse`, so a
// deployment with `heartbeatTimeoutSeconds <= heartbeatSeconds` fails at load, not at the first reap.

import { z } from "zod";

export const LEASE_ROLES = ["coder", "qa", "reviewer", "research"] as const;
export type LeaseRole = (typeof LEASE_ROLES)[number];

const whole = (min: number, max: number) => z.number().int().min(min).max(max);

export const ConcurrencySchema = z
  .object({
    coder: whole(1, 64),
    qa: whole(1, 64),
    reviewer: whole(1, 64),
    research: whole(1, 64),
    leaseSeconds: whole(1, 3600),
    heartbeatSeconds: whole(1, 600),
    heartbeatTimeoutSeconds: whole(1, 3600),
    fairness: z.literal("ready_at"),
  })
  .partial()
  .strict();

export interface ConcurrencyConfig {
  slots: Record<LeaseRole, number>;
  leaseMs: number;
  heartbeatMs: number;
  heartbeatTimeoutMs: number;
  fairness: "ready_at";
}

export const DEFAULT_CONCURRENCY = {
  coder: 3,
  qa: 2,
  reviewer: 2,
  research: 2,
  leaseSeconds: 90,
  heartbeatSeconds: 15,
  heartbeatTimeoutSeconds: 45,
  fairness: "ready_at",
} as const;

/** The file's `concurrency` section (or none) as a validated config; throws a message naming the bad field. */
export const resolveConcurrency = (raw: unknown, source = "config"): ConcurrencyConfig => {
  const parsed = ConcurrencySchema.safeParse(raw ?? {});
  if (!parsed.success) {
    throw new Error(
      `${source}: ${parsed.error.issues
        .map((i) => `invalid concurrency.${i.path.join(".")}: ${i.message}`)
        .join("; ")}`,
    );
  }
  const d = parsed.data;
  const D = DEFAULT_CONCURRENCY;
  const c = {
    coder: d.coder ?? D.coder,
    qa: d.qa ?? D.qa,
    reviewer: d.reviewer ?? D.reviewer,
    research: d.research ?? D.research,
    leaseSeconds: d.leaseSeconds ?? D.leaseSeconds,
    heartbeatSeconds: d.heartbeatSeconds ?? D.heartbeatSeconds,
    heartbeatTimeoutSeconds: d.heartbeatTimeoutSeconds ?? D.heartbeatTimeoutSeconds,
    fairness: d.fairness ?? D.fairness,
  };
  if (c.heartbeatTimeoutSeconds <= c.heartbeatSeconds)
    throw new Error(
      `${source}: invalid concurrency.heartbeatTimeoutSeconds: must be greater than heartbeatSeconds`,
    );
  if (c.leaseSeconds <= c.heartbeatSeconds)
    throw new Error(
      `${source}: invalid concurrency.leaseSeconds: must be greater than heartbeatSeconds`,
    );
  return {
    slots: { coder: c.coder, qa: c.qa, reviewer: c.reviewer, research: c.research },
    leaseMs: c.leaseSeconds * 1000,
    heartbeatMs: c.heartbeatSeconds * 1000,
    heartbeatTimeoutMs: c.heartbeatTimeoutSeconds * 1000,
    fairness: c.fairness,
  };
};
