import type { QueryClient } from "@tanstack/react-query";

/** Every answer about one provider's program, whatever settings it was asked for. */
export function installationQueryKey(serverId: string, provider: string) {
  return ["provider-installation", serverId, provider] as const;
}

export function updateCheckQueryKey(serverId: string, provider: string) {
  return ["provider-updates", serverId, provider] as const;
}

function providerInstallationQueryKeys(serverId: string, provider: string) {
  return [
    installationQueryKey(serverId, provider),
    updateCheckQueryKey(serverId, provider),
  ] as const;
}

/** Latest settlement timestamp (`data` or `error`) for a query state, or `0` if unsettled. */
export function settledAt(state: { dataUpdatedAt: number; errorUpdatedAt: number }): number {
  return Math.max(state.dataUpdatedAt, state.errorUpdatedAt);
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
  const keys = providerInstallationQueryKeys(serverId, provider);
  // Invalidating alone would join a first request that has not answered yet.
  await Promise.all(keys.map((queryKey) => queryClient.cancelQueries({ queryKey })));
  for (const queryKey of keys) {
    void queryClient.invalidateQueries({ queryKey });
  }
}

// Tracks the latest succeeded update operation reconciled with each QueryClient's cache so
// reopening Settings after an update finishes while unmounted still invalidates stale reads once,
// without comparing skewed client/daemon clocks or double-invalidating row + detail.
const reconciledUpdatesByClient = new WeakMap<QueryClient, Map<string, string>>();

function hasSettledAnswer(queryClient: QueryClient, serverId: string, provider: string): boolean {
  for (const queryKey of providerInstallationQueryKeys(serverId, provider)) {
    const queries = queryClient.getQueryCache().findAll({ queryKey });
    if (queries.some(({ state }) => settledAt(state) > 0)) {
      return true;
    }
  }
  return false;
}

/**
 * Invalidates cached installation and update-check answers once per succeeded update operation ID:
 * always when the observer watched it run (`force: true`), or on first snapshot if any answer is
 * already settled in `queryClient`.
 */
export function reconcileSucceededProviderUpdate(
  queryClient: QueryClient,
  serverId: string,
  provider: string,
  operationId: string,
  { force }: { force: boolean },
): void {
  let byProvider = reconciledUpdatesByClient.get(queryClient);
  if (!byProvider) {
    byProvider = new Map<string, string>();
    reconciledUpdatesByClient.set(queryClient, byProvider);
  }
  const key = JSON.stringify([serverId, provider]);
  if (byProvider.get(key) === operationId) return;
  byProvider.set(key, operationId);
  if (!force && !hasSettledAnswer(queryClient, serverId, provider)) return;
  void askProviderInstallationAgain(queryClient, serverId, provider);
}
