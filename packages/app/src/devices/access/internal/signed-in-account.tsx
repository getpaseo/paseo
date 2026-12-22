import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { HostAccountAvatar } from "@/accounts";
import { SettingsCard, SettingsRow, SettingsSection } from "@/components/settings";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { roleOfEntry } from "./model";
import { RoleBadge } from "./role-badge";

/** Who this device is signed in as on a host, while it is connected to one that has accounts. */
export function SignedInAccountSection({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const hasAccounts = useHostFeature(serverId, "daemonAccounts");
  const isOnline = useHostRuntimeSnapshot(serverId)?.connectionStatus === "online";
  const serverInfo = useSessionStore((state) => state.sessions[serverId]?.serverInfo);
  const account = serverInfo?.currentAccount;
  const role = account
    ? roleOfEntry({ id: account.id, permissions: serverInfo?.permissions })
    : null;

  const avatar = useMemo(
    () =>
      account ? (
        <HostAccountAvatar
          serverId={serverId}
          accountId={account.id}
          label={account.label}
          avatarRevision={account.avatarRevision}
        />
      ) : null,
    [account, serverId],
  );
  const badge = useMemo(() => (role ? <RoleBadge role={role} /> : null), [role]);

  if (!hasAccounts || !isOnline || !account) return null;

  return (
    <SettingsSection title={t("devices.access.yourAccountTitle")}>
      <SettingsCard testID="host-page-account-card">
        <SettingsRow label={account.label} leading={avatar} labelAccessory={badge} />
      </SettingsCard>
    </SettingsSection>
  );
}
