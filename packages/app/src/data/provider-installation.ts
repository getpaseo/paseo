import type { QueryClient } from "@tanstack/react-query";

export function providerInstallationQueryKey(serverId: string | null, provider: string) {
  return ["provider-installation", serverId, provider] as const;
}

export function providerUpdatesQueryKey(serverId: string | null, provider: string) {
  return ["provider-updates", serverId, provider] as const;
}

/**
 * Ask the host again about these providers' installed programs, after something that can change the
 * answer. The answers on screen stay until the new ones arrive.
 */
export function invalidateProviderInstallations(
  queryClient: QueryClient,
  serverId: string | null,
  providers: readonly string[],
): void {
  for (const provider of providers) {
    void queryClient.invalidateQueries({
      queryKey: providerInstallationQueryKey(serverId, provider),
    });
    void queryClient.invalidateQueries({ queryKey: providerUpdatesQueryKey(serverId, provider) });
  }
}
