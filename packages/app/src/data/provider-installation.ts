import type { QueryClient, QueryKey } from "@tanstack/react-query";

export function providerInstallationQueryKey(serverId: string | null, provider: string) {
  return ["provider-installation", serverId, provider] as const;
}

export function providerUpdatesQueryKey(serverId: string | null, provider: string) {
  return ["provider-updates", serverId, provider] as const;
}

/**
 * Ask the host again about these providers' installed programs, after something that can change the
 * answer. The answers on screen stay until the new ones arrive, and a read still on its way is
 * dropped because it was asked before the change.
 */
export function invalidateProviderInstallations(
  queryClient: QueryClient,
  serverId: string | null,
  providers: readonly string[],
): void {
  for (const provider of providers) {
    void readAgain(queryClient, providerInstallationQueryKey(serverId, provider));
    void readAgain(queryClient, providerUpdatesQueryKey(serverId, provider));
  }
}

async function readAgain(queryClient: QueryClient, queryKey: QueryKey): Promise<void> {
  // Invalidating alone would join a first read that has no answer yet, and keep what it returns.
  await queryClient.cancelQueries({ queryKey });
  await queryClient.invalidateQueries({ queryKey });
}
