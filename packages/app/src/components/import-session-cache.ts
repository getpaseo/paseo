import type { QueryClient } from "@tanstack/react-query";
import type { FetchRecentProviderSessionEntry } from "@getpaseo/client/internal/daemon-client";
import type { SessionsListing } from "./import-session-sheet-view-model";

function buildSessionsHostQueryRoot(serverId: string | null) {
  return ["recent-provider-sessions", serverId] as const;
}

export function buildSessionsQueryKey(input: {
  serverId: string | null;
  cwd: string | null;
  query: string;
  limit: number;
  provider: string;
}) {
  return [
    ...buildSessionsHostQueryRoot(input.serverId),
    input.cwd,
    input.query,
    input.limit,
    input.provider,
  ] as const;
}

export async function refreshHostSessions(client: QueryClient, serverId: string | null) {
  const filters = { queryKey: buildSessionsHostQueryRoot(serverId) };
  // Cancel in-flight reads on this host first so a late response from another
  // scope cannot land after invalidation and mark stale rows fresh again.
  await client.cancelQueries(filters);
  await client.invalidateQueries(filters, { cancelRefetch: false });
}

export async function invalidateImportedSession(
  client: QueryClient,
  serverId: string | null,
  entry: FetchRecentProviderSessionEntry,
) {
  // Different provider profiles can share one session store. Recheck all scopes on this host,
  // but only remove a row locally when both its provider and handle match.
  const filters = { queryKey: buildSessionsHostQueryRoot(serverId) };
  const interrupted = new Set(
    client.getQueryCache().findAll({ ...filters, fetchStatus: "fetching" }),
  );
  // Let even an already settled refresh finish publishing before changing the cached rows.
  await client.cancelQueries(filters);
  client.setQueriesData<SessionsListing>(filters, (listing) => {
    if (!listing?.response) return undefined;
    const response = listing.response;
    const entries = response.entries.filter(
      (row) =>
        row.providerId !== entry.providerId || row.providerHandleId !== entry.providerHandleId,
    );
    const removedCount = response.entries.length - entries.length;
    if (removedCount === 0) return undefined;
    return {
      ...listing,
      response: {
        ...response,
        entries,
        filteredAlreadyImportedCount: (response.filteredAlreadyImportedCount ?? 0) + removedCount,
      },
    };
  });
  await client.invalidateQueries({ ...filters, refetchType: "none" });
  if (interrupted.size === 0) return;
  // Resume interrupted loads and retries only where a picker is still listening.
  void client.refetchQueries({
    ...filters,
    type: "active",
    predicate: (query) => interrupted.has(query),
  });
}
