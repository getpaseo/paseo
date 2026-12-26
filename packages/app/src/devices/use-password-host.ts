import { useMemo } from "react";
import { useRetainedValue } from "@/hooks/use-retained-value";
import { useSessionStore } from "@/stores/session-store";
import { useAccessStatus } from "./access/use-access-status";
import type { PasswordHost } from "./host-password-effects";
import type { LiveClients } from "./live-clients";

/** Reads, for as long as `enabled`, what decides the effects of a password change on this host. */
export function usePasswordHost(
  serverId: string,
  clients: LiveClients,
  enabled = true,
): PasswordHost {
  const serverInfo = useSessionStore((state) => state.sessions[serverId]?.serverInfo ?? null);
  const hasAccounts = serverInfo?.features?.daemonAccounts === true;
  const { data: liveAccess } = useAccessStatus(serverId, enabled && hasAccounts);
  // Keep the last access answer while the host is away or re-reading after a reconnect.
  const access = useRetainedValue(liveAccess, liveAccess !== undefined);
  const isLocalCredential = serverInfo?.localCredentialAuth === true;
  // COMPAT(independentHostPassword): added in v0.23.0, remove gate after 2027-06-25.
  const independentHostPassword = serverInfo?.features?.independentHostPassword === true;
  const currentCredentialId = serverInfo?.currentCredentialId;
  const policy = access?.policy ?? null;
  const accountLabel = access?.currentAccount?.label ?? null;
  return useMemo(
    () => ({
      isLocalCredential,
      clients,
      accounts: hasAccounts
        ? { independentHostPassword, policy, accountLabel, currentCredentialId }
        : null,
    }),
    [
      accountLabel,
      clients,
      currentCredentialId,
      hasAccounts,
      independentHostPassword,
      isLocalCredential,
      policy,
    ],
  );
}
