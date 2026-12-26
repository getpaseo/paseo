import { AccountsDevicesView } from "./access";
import { useDevicesData } from "./connected-devices-view";

/**
 * The Devices screen of a host. A host with accounts shows its accounts and protection; any other
 * host shows its password and connected clients.
 */
export function ConnectedDevicesView({ serverId }: { serverId: string }) {
  // Everything retained while a host is away belongs to one host, never the next one opened.
  return <HostDevicesContent key={serverId} serverId={serverId} />;
}

function HostDevicesContent({ serverId }: { serverId: string }) {
  const data = useDevicesData(serverId);
  return <AccountsDevicesView data={data} />;
}
