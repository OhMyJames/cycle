import { expect, test } from "bun:test";
import { AgyConfigSchema, findAgyExecutable } from "../harness/agy/src/harness.ts";

// The preload (scripts/test-env.ts) is what keeps a test's daemon from starting the agy installed on this machine,
// and with it the keychain and sign-in windows. Integration runs keep the real programs on purpose.
test.skipIf(process.env.CYCLE_TEST_REAL_AGENTS === "1")(
  "a test cannot find the agy installed on this machine",
  () => {
    expect(process.env.HOME).toContain("cycle-test-home-");
    expect(findAgyExecutable(AgyConfigSchema.parse({}), process.env)).toBeUndefined();
    expect(Bun.which("agy", { PATH: process.env.PATH ?? "" })).toBeNull();
  },
);
