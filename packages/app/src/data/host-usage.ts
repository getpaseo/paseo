import type { QueryClient } from "@tanstack/react-query";

/** Every usage report list of a host: its own and each agent's. */
export function hostUsageQueryKey(serverId: string) {
  return ["usage", serverId] as const;
}

/**
 * Asks the host for its usage reports again, for a change that the reports already shown do not
 * reflect. Resolves once in-flight reads are cancelled, without waiting for the new ones.
 */
export async function askHostUsageAgain(queryClient: QueryClient, serverId: string): Promise<void> {
  const queryKey = hostUsageQueryKey(serverId);
  // Invalidating alone would join a first request that has not answered yet.
  await queryClient.cancelQueries({ queryKey });
  void queryClient.invalidateQueries({ queryKey });
}
