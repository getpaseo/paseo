import type { ReactNode } from "react";
import { AccountsDevicesView } from "./access";
import { useDevicesData } from "./connected-devices-view";

/**
 * The Devices screen of a host. A host with accounts shows its accounts and protection; any other
 * host shows its password and connected clients.
 */
export function ConnectedDevicesView({
  serverId,
  renderConnectionAlert,
}: {
  serverId: string;
  renderConnectionAlert?: (fallback?: ReactNode) => ReactNode;
}) {
  // Everything retained while a host is away belongs to one host, never the next one opened.
  return (
    <HostDevicesContent
      key={serverId}
      serverId={serverId}
      renderConnectionAlert={renderConnectionAlert}
    />
  );
}

function HostDevicesContent({
  serverId,
  renderConnectionAlert,
}: {
  serverId: string;
  renderConnectionAlert?: (fallback?: ReactNode) => ReactNode;
}) {
  const data = useDevicesData(serverId);
  return <AccountsDevicesView data={data} renderConnectionAlert={renderConnectionAlert} />;
}
