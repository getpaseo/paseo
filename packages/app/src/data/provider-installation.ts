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
 * show. Resolves once in-flight reads are cancelled and cached entries are marked invalidated,
 * without waiting for the new host reads to answer.
 */
export async function askProviderInstallationAgain(
  queryClient: QueryClient,
  serverId: string,
  provider: string,
): Promise<void> {
  const keys = [installationQueryKey(serverId, provider), updateCheckQueryKey(serverId, provider)];
  // Invalidating alone would join a first request that has not answered yet.
  await Promise.all(keys.map((queryKey) => queryClient.cancelQueries({ queryKey })));
  for (const queryKey of keys) {
    void queryClient.invalidateQueries({ queryKey });
  }
}
