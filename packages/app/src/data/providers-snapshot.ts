import { CancelledError, type QueryClient } from "@tanstack/react-query";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { GetProvidersSnapshotResponseMessage } from "@getpaseo/protocol/messages";
import { providerSnapshotCache, type ProviderSnapshotCache } from "./provider-snapshot-cache";
import { queryClient as singletonQueryClient } from "./query-client";
import { replaceProviderSnapshotIcons } from "@/data/provider-icons";
import {
  agentCommandsQueryRoot,
  invalidateCommandsForProviderChange,
} from "@/agent-commands/cache";
import type { AgentProvider } from "@getpaseo/protocol/agent-types";
import { normalizeWorkspacePath } from "@/utils/workspace-identity";

export const PROVIDERS_SNAPSHOT_QUERY_ROOT = "providersSnapshot";

/**
 * The host may be on this machine or the local network while the browser reports offline, and a
 * paused fetch leaves whoever awaits it waiting.
 */
const HOST_FETCH_NETWORK_MODE = "always";

export function normalizeProvidersSnapshotCwd(cwd?: string | null): string | null {
  return normalizeWorkspacePath(cwd);
}

export function providersSnapshotQueryRoot(serverId: string | null) {
  return [PROVIDERS_SNAPSHOT_QUERY_ROOT, serverId] as const;
}

export function providersSnapshotQueryKey(serverId: string | null, cwd?: string | null) {
  const normalizedCwd = normalizeProvidersSnapshotCwd(cwd);
  return normalizedCwd
    ? ([PROVIDERS_SNAPSHOT_QUERY_ROOT, serverId, "cwd", normalizedCwd] as const)
    : ([PROVIDERS_SNAPSHOT_QUERY_ROOT, serverId, "home"] as const);
}

export function providersSnapshotRequestOptions(input: {
  cwd?: string | null;
  providers?: AgentProvider[];
  ifNoneMatch?: string;
  knownHashes?: string[];
}) {
  const normalizedCwd = normalizeProvidersSnapshotCwd(input.cwd);
  return {
    ...(normalizedCwd ? { cwd: normalizedCwd } : {}),
    ...(input.providers ? { providers: input.providers } : {}),
    ...(input.ifNoneMatch ? { ifNoneMatch: input.ifNoneMatch } : {}),
    ...(input.knownHashes?.length ? { knownHashes: input.knownHashes } : {}),
  };
}

export function isProvidersSnapshotHomeScope(cwd?: string | null): boolean {
  return normalizeProvidersSnapshotCwd(cwd) === null;
}

type Snapshot = GetProvidersSnapshotResponseMessage["payload"];
type SnapshotClient = Pick<DaemonClient, "getProvidersSnapshot">;

export async function fetchProvidersSnapshot(input: {
  client: SnapshotClient;
  serverId: string;
  cwd: string | null;
  queryClient?: QueryClient;
  cache?: ProviderSnapshotCache;
  signal?: AbortSignal;
  snapshot?: Snapshot;
}): Promise<Snapshot> {
  const cache = input.cache ?? providerSnapshotCache;
  const queryClient = input.queryClient ?? singletonQueryClient;
  // A catalog is identified by its content, so a body held for any directory answers this
  // one: the daemon names the hash, and the body travels only when no held hash matches.
  async function request(ifNoneMatch?: string): Promise<Snapshot> {
    return input.client.getProvidersSnapshot(
      providersSnapshotRequestOptions({
        cwd: input.cwd,
        // COMPAT(providerSnapshotKnownHashes): added in v0.21.3, remove after 2027-06-13 once
        // the daemon floor is v0.21.3. Older daemons compare only this directory's last hash.
        ifNoneMatch,
        knownHashes: await cache.knownHashes(input.serverId),
      }),
    );
  }
  const cached = input.snapshot ? null : await cache.read(input.serverId, input.cwd);
  let snapshot = input.snapshot ?? (await request(cached?.hash));
  if (snapshot.snapshotHash && !snapshot.compactSnapshot) {
    const known =
      cached?.hash === snapshot.snapshotHash
        ? cached
        : await cache.readHash(input.serverId, snapshot.snapshotHash);
    if (known) snapshot = { ...snapshot, compactSnapshot: known.compactSnapshot };
    else {
      const hash = snapshot.snapshotHash;
      const body = await queryClient.fetchQuery({
        queryKey: ["providerSnapshotContent", input.serverId, hash],
        networkMode: HOST_FETCH_NETWORK_MODE,
        gcTime: 0,
        structuralSharing: false,
        staleTime: 0,
        retry: false,
        // Materialize before settling so simultaneous directory announcements share
        // both the transfer and decoded body through the existing query deduplication.
        queryFn: async () => cache.materialize(input.serverId, await request()),
      });
      if (body.snapshotHash === hash) {
        snapshot = { ...snapshot, compactSnapshot: body.compactSnapshot };
      } else if (normalizeProvidersSnapshotCwd(body.cwd) === input.cwd) {
        snapshot = body;
      } else {
        snapshot = await request();
      }
    }
  }
  if (input.signal?.aborted) throw new CancelledError();
  snapshot = await cache.materialize(input.serverId, snapshot);
  if (snapshot.compactSnapshot && snapshot.snapshotHash) {
    await cache.write({
      serverId: input.serverId,
      cwd: input.cwd,
      hash: snapshot.snapshotHash,
      generatedAt: snapshot.generatedAt,
      fetchedAt: snapshot.fetchedAt,
      compactSnapshot: snapshot.compactSnapshot,
      signal: input.signal,
    });
  }
  if (input.signal?.aborted) throw new CancelledError();
  replaceProviderSnapshotIcons(input.serverId, snapshot.entries);
  return snapshot;
}

/**
 * The providers snapshot as a replica query: its key and its fetch together, so the model picker
 * and anything else that needs the catalog read the same cache entry. `client` is asked when the
 * fetch runs.
 */
export function providersSnapshotQuery(input: {
  serverId: string;
  cwd?: string | null;
  client: () => SnapshotClient;
  queryClient?: QueryClient;
  cache?: ProviderSnapshotCache;
}) {
  const cwd = normalizeProvidersSnapshotCwd(input.cwd);
  return {
    queryKey: providersSnapshotQueryKey(input.serverId, cwd),
    // The content-hash cache already owns catalog and model identity.
    structuralSharing: false as const,
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      fetchProvidersSnapshot({
        client: input.client(),
        serverId: input.serverId,
        cwd,
        queryClient: input.queryClient,
        cache: input.cache,
        signal,
      }),
  };
}

/**
 * Takes a provider the host has removed out of what is cached, ahead of the host's next update.
 * That update finds the provider already gone, so what depended on it is refreshed here.
 */
export function dropProvidersSnapshotEntry(input: {
  queryClient: QueryClient;
  serverId: string;
  providerId: string;
}): void {
  const { queryClient, serverId, providerId } = input;
  const snapshots = queryClient.getQueriesData<Snapshot>({
    queryKey: providersSnapshotQueryRoot(serverId),
  });
  for (const [queryKey, snapshot] of snapshots) {
    if (!snapshot) continue;
    const entries = snapshot.entries.filter((entry) => entry.provider !== providerId);
    // The catalog and its hash still describe the provider, so they go with it.
    queryClient.setQueryData<Snapshot>(queryKey, {
      ...snapshot,
      entries,
      compactSnapshot: undefined,
      snapshotHash: undefined,
    });
    // Every directory's commands for it are stale, whichever directory this snapshot is of.
    void invalidateCommandsForProviderChange({
      queryClient,
      serverId,
      cwd: null,
      previous: snapshot.entries,
      current: entries,
    });
  }
}

/**
 * Fetches a snapshot in place of whatever is fetching it now. Whoever was waiting on the old fetch
 * gets the new answer. Never cancel a snapshot fetch any other way: TanStack Query hands a plainly
 * cancelled fetch the data from before.
 */
export async function replaceProvidersSnapshotFetch(input: {
  client: SnapshotClient;
  queryClient: QueryClient;
  serverId: string;
  cwd: string | null;
  cache?: ProviderSnapshotCache;
  /** A snapshot the host pushed, applied instead of asking for one. */
  announcement?: Snapshot;
}): Promise<Snapshot> {
  const cwd = normalizeProvidersSnapshotCwd(input.cwd);
  const queryKey = providersSnapshotQueryKey(input.serverId, cwd);
  let announcement = input.announcement;
  function queryFn({ signal }: { signal: AbortSignal }) {
    const snapshot = announcement;
    announcement = undefined;
    return fetchProvidersSnapshot({ ...input, cwd, snapshot, signal });
  }
  // Nothing may be awaited before the next fetch starts, or the cancelled one has none to follow.
  void input.queryClient.cancelQueries({ queryKey, exact: true }, { silent: true, revert: false });
  for (;;) {
    try {
      return await input.queryClient.fetchQuery({
        queryKey,
        queryFn,
        networkMode: HOST_FETCH_NETWORK_MODE,
        staleTime: 0,
        retry: false,
        structuralSharing: false,
      });
    } catch (error) {
      // TanStack Query follows one replacement. After a second, join the fetch now running.
      if (!(error instanceof CancelledError && error.silent)) throw error;
    }
  }
}

/** Resolves once the cache holds what the host found, so "checking" can end there. */
export async function refreshAndApplyProvidersSnapshot(input: {
  client: SnapshotClient & Pick<DaemonClient, "refreshProvidersSnapshot">;
  queryClient: QueryClient;
  serverId: string;
  cwd: string | null;
  providers?: AgentProvider[];
  cache?: ProviderSnapshotCache;
}) {
  const result = await input.client.refreshProvidersSnapshot(
    providersSnapshotRequestOptions(input),
  );
  await replaceProvidersSnapshotFetch(input);
  void input.queryClient.invalidateQueries({
    queryKey: agentCommandsQueryRoot(input.serverId),
    exact: false,
  });
  if (isProvidersSnapshotHomeScope(input.cwd)) {
    void input.queryClient.invalidateQueries({
      queryKey: providersSnapshotQueryRoot(input.serverId),
      exact: false,
    });
  }
  return result;
}
