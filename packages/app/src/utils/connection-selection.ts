import type { HostConnection } from "@/types/host-connection";

export interface ConnectionCandidate {
  connectionId: string;
  connection: HostConnection;
}

export type ConnectionProbeState =
  | { status: "pending"; latencyMs: null }
  | { status: "unavailable"; latencyMs: null }
  | { status: "available"; latencyMs: number };

export interface SelectBestConnectionInput {
  candidates: ConnectionCandidate[];
  probeByConnectionId: Map<string, ConnectionProbeState>;
  preferredConnectionId?: string | null;
}

export interface SelectPriorityUpgradeInput {
  activeConnection: HostConnection;
  candidates: readonly HostConnection[];
  probeByConnectionId: Map<string, ConnectionProbeState>;
  preferredConnectionId?: string | null;
}

/**
 * Private local IPC transports (Unix domain sockets and Windows named pipes)
 * authenticate directly as the local daemon owner over OS permissions rather
 * than traversing the network stack.
 */
export function isLocalIpcConnection(connection: HostConnection): boolean {
  return connection.type === "directSocket" || connection.type === "directPipe";
}

function getAvailableLatency(input: {
  connectionId: string;
  probeByConnectionId: Map<string, ConnectionProbeState>;
}): number | null {
  const probe = input.probeByConnectionId.get(input.connectionId);
  return probe?.status === "available" ? probe.latencyMs : null;
}

function probePriorityRank(
  connection: HostConnection,
  preferredConnectionId: string | null | undefined,
): number {
  const isLocalIpc = isLocalIpcConnection(connection);
  const isPreferred = preferredConnectionId != null && connection.id === preferredConnectionId;
  if (isLocalIpc && isPreferred) return 0;
  if (isLocalIpc) return 1;
  if (isPreferred) return 2;
  return 3;
}

/**
 * Orders connections for probing so preferred private local IPC routes start
 * first, followed by other local IPC routes, the preferred network route, and
 * remaining routes in their original order.
 */
export function orderConnectionsForProbe(
  connections: readonly HostConnection[],
  preferredConnectionId?: string | null,
): HostConnection[] {
  return [...connections].sort(
    (left, right) =>
      probePriorityRank(left, preferredConnectionId) -
      probePriorityRank(right, preferredConnectionId),
  );
}

function isBetterAvailableCandidate(input: {
  candidate: ConnectionCandidate;
  candidateLatencyMs: number;
  best: ConnectionCandidate;
  bestLatencyMs: number;
  preferredConnectionId: string | null | undefined;
}): boolean {
  const { candidate, candidateLatencyMs, best, bestLatencyMs, preferredConnectionId } = input;
  const candidateIsIpc = isLocalIpcConnection(candidate.connection);
  const bestIsIpc = isLocalIpcConnection(best.connection);
  if (candidateIsIpc !== bestIsIpc) {
    return candidateIsIpc;
  }

  const candidateIsPreferred =
    preferredConnectionId != null && candidate.connectionId === preferredConnectionId;
  const bestIsPreferred =
    preferredConnectionId != null && best.connectionId === preferredConnectionId;

  if (candidateIsIpc && bestIsIpc && candidateIsPreferred !== bestIsPreferred) {
    return candidateIsPreferred;
  }

  if (candidateLatencyMs !== bestLatencyMs) {
    return candidateLatencyMs < bestLatencyMs;
  }

  return candidateIsPreferred && !bestIsPreferred;
}

export function selectBestConnection(input: SelectBestConnectionInput): string | null {
  const { candidates, probeByConnectionId, preferredConnectionId } = input;
  if (candidates.length === 0) {
    return null;
  }

  let best: ConnectionCandidate | null = null;
  let bestLatencyMs: number | null = null;

  for (const candidate of candidates) {
    const latencyMs = getAvailableLatency({
      connectionId: candidate.connectionId,
      probeByConnectionId,
    });
    if (latencyMs === null) {
      continue;
    }
    if (
      best === null ||
      bestLatencyMs === null ||
      isBetterAvailableCandidate({
        candidate,
        candidateLatencyMs: latencyMs,
        best,
        bestLatencyMs,
        preferredConnectionId,
      })
    ) {
      best = candidate;
      bestLatencyMs = latencyMs;
    }
  }

  return best?.connectionId ?? null;
}

/**
 * Returns a freshly probed route that strictly outranks an already-online
 * active connection by transport class (private local IPC over network routes,
 * or a preferred local IPC route over a non-preferred one) without waiting for
 * network RTT hysteresis.
 */
export function selectPriorityUpgradeConnection(input: SelectPriorityUpgradeInput): string | null {
  const { activeConnection, candidates, probeByConnectionId, preferredConnectionId } = input;
  const localIpcCandidates: ConnectionCandidate[] = candidates
    .filter((connection) => isLocalIpcConnection(connection))
    .map((connection) => ({ connectionId: connection.id, connection }));

  if (localIpcCandidates.length === 0) {
    return null;
  }

  if (!isLocalIpcConnection(activeConnection)) {
    return selectBestConnection({
      candidates: localIpcCandidates,
      probeByConnectionId,
      preferredConnectionId,
    });
  }

  if (preferredConnectionId && activeConnection.id !== preferredConnectionId) {
    const preferredCandidate = localIpcCandidates.find(
      (candidate) => candidate.connectionId === preferredConnectionId,
    );
    if (
      preferredCandidate &&
      getAvailableLatency({
        connectionId: preferredCandidate.connectionId,
        probeByConnectionId,
      }) !== null
    ) {
      return preferredCandidate.connectionId;
    }
  }

  return null;
}
