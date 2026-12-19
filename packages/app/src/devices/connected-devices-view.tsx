import { AccountsDevicesView, type AccountView } from "./access";
import { LegacyDevicesView, useDevicesData } from "./devices-sections";

export function ConnectedDevicesView({
  serverId,
  onAddDeviceForAccount,
}: {
  serverId: string;
  /** Offers "Add device" on shared accounts when the caller can handle it. */
  onAddDeviceForAccount?: (account: AccountView) => void;
}) {
  const data = useDevicesData(serverId);
  if (!data.daemonAccounts) {
    return <LegacyDevicesView data={data} />;
  }
  return <AccountsDevicesView data={data} onAddDeviceForAccount={onAddDeviceForAccount} />;
}
