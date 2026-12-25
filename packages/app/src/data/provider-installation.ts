import type { QueryClient } from "@tanstack/react-query";

/** Every answer about one provider's program, whatever settings it was read for. */
export function providerInstallationQueryKey(serverId: string, provider: string) {
  return ["provider-installation", serverId, provider] as const;
}

export function providerUpdatesQueryKey(serverId: string, provider: string) {
  return ["provider-updates", serverId, provider] as const;
}

/**
 * Drops the answers about one provider's program and asks again. For a change the provider's
 * published settings do not show, such as one secret value replacing another.
 */
export function resetProviderInstallation(
  queryClient: QueryClient,
  serverId: string,
  provider: string,
): void {
  void queryClient.resetQueries({ queryKey: providerInstallationQueryKey(serverId, provider) });
  void queryClient.resetQueries({ queryKey: providerUpdatesQueryKey(serverId, provider) });
}
