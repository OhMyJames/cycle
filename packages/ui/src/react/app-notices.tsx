import { AccountNotice } from "./account.tsx";
import { AnalyticsNotice } from "./analytics.tsx";
import { useAppState } from "./store-context.tsx";
import { DaemonNotice, InterfaceNotice, UpdateNotice } from "./update.tsx";

export function AppNotices({ at = "sidebar" }: { at?: "sidebar" | "top" }) {
  const daemons = useAppState((s) =>
    s.locations
      .filter((e) => s.status[e.id]?.incompatible !== undefined || s.status[e.id]?.daemon?.upgrade)
      .map((e) => e.id)
      .join("\n"),
  );
  return (
    <div data-slot="app-notices" data-at={at}>
      <AccountNotice />
      {daemons === ""
        ? null
        : daemons.split("\n").map((id) => <DaemonNotice key={id} locationId={id} />)}
      <UpdateNotice />
      <InterfaceNotice />
      <AnalyticsNotice />
    </div>
  );
}
