import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CYCLE_GATEWAY_SSO } from "@cycle/oidc";
import { type MockIdp, startMockIdp } from "@cycle/oidc/mock-idp";

export const signedIn = async (
  userDataDir: string,
): Promise<{ idp: MockIdp; env: { CYCLE_SSO_ISSUER: string } }> => {
  const idp = await startMockIdp({ clientId: CYCLE_GATEWAY_SSO.clientId });
  mkdirSync(userDataDir, { recursive: true });
  const user = idp.controls.user;
  writeFileSync(
    join(userDataDir, "account-test.json"),
    JSON.stringify({
      issuer: idp.issuer,
      clientId: idp.clientId,
      sub: user.sub,
      name: user.name ?? "",
      email: user.email ?? "",
      renewedAt: Date.now(),
      refreshToken: idp.issueRefreshToken(),
    }),
    { mode: 0o600 },
  );
  return { idp, env: { CYCLE_SSO_ISSUER: idp.issuer } };
};
