import type { QueryClient } from "@tanstack/react-query";

/** Every answer about one provider's program, whatever settings it was asked for. */
export function installationQueryKey(serverId: string, provider: string) {
  return ["provider-installation", serverId, provider] as const;
}

export function updateCheckQueryKey(serverId: string, provider: string) {
  return ["provider-updates", serverId, provider] as const;
}

/**
 * Asks the host about one provider's program again, for a change that its published settings don't
 * show. Requests already out are dropped, because they may answer for what was there before.
 */
export function askProviderInstallationAgain(
  queryClient: QueryClient,
  serverId: string,
  provider: string,
): void {
  for (const queryKey of [
    installationQueryKey(serverId, provider),
    updateCheckQueryKey(serverId, provider),
  ]) {
    // Invalidating alone would join a first request that has not answered yet.
    void queryClient
      .cancelQueries({ queryKey })
      .then(() => queryClient.invalidateQueries({ queryKey }));
  }
}
