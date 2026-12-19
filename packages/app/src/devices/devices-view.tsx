import { AccountsDevicesView, type InviteTargetAccount } from "./access";
import { useDevicesData } from "./connected-devices-view";

/**
 * The Devices screen of a host. A host with accounts shows its accounts and protection; any other
 * host shows its password and connected clients.
 */
export function ConnectedDevicesView({
  serverId,
  onAddDeviceForAccount,
}: {
  serverId: string;
  /** Offers `Add device` on each shared account when the surface that handles it exists. */
  onAddDeviceForAccount?: (account: InviteTargetAccount) => void;
}) {
  const data = useDevicesData(serverId);
  return <AccountsDevicesView data={data} onAddDeviceForAccount={onAddDeviceForAccount} />;
}
