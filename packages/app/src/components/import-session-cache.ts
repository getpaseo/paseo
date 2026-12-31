import type { QueryClient } from "@tanstack/react-query";
import type { FetchRecentProviderSessionEntry } from "@getpaseo/client/internal/daemon-client";
import type { SessionsListing } from "./import-session-sheet-view-model";

export function buildSessionsHostQueryRoot(serverId: string | null) {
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
    if (entries.length === response.entries.length) return undefined;
    return { ...listing, response: { ...response, entries } };
  });
  void client.invalidateQueries({ ...filters, refetchType: "none" });
  // Resume interrupted loads and retries only where a picker is still listening.
  void client.refetchQueries({
    ...filters,
    type: "active",
    predicate: (query) => interrupted.has(query),
  });
}
