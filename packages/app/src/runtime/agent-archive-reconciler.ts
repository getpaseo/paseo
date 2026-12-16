import { DaemonConnectionError, type DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { Agent } from "@/stores/session-store";
import {
  createDesiredStateReconciler,
  type DesiredStateEntry,
  type DesiredStateReconciler,
} from "@/sync/desired-state-reconciler";
import type { AgentArchiveOverlay } from "./directory-sync/agent-replica";

export const IDLE_ARCHIVE_DISPATCH_DELAY_MS = 250;
export const CLOSE_ITEMS_MAX_CHUNK_SIZE = 15;

export type AgentArchiveDesiredState = "active" | "archived";

export interface AgentArchiveMeta {
  readonly serverId: string;
  readonly agentId: string;
  readonly confirmedRunning?: boolean;
  readonly optimisticProjection?: boolean;
  readonly agentSnapshot?: Agent;
  readonly archivedAt?: Date;
  readonly terminalIds?: readonly string[];
  readonly onHistoryDiverged?: () => void;
  readonly onError?: (error: unknown) => void;
  readonly onConverged?: (state: AgentArchiveDesiredState) => void;
}

export interface AgentArchiveDirectoryPort {
  getObservedAgent(agentId: string): Agent | undefined;
  getObservedArchiveState(agentId: string): AgentArchiveDesiredState | undefined;
  setAgentArchiveOverlay(agentId: string, overlay: AgentArchiveOverlay | null): void;
  commitObservedAgentArchived(agentId: string, archivedAt: string): void;
  commitObservedAgentActive(agentId: string, fallbackAgent?: Agent): void;
}

export interface AgentArchiveReconcilerPorts {
  getDirectory(serverId: string): AgentArchiveDirectoryPort | undefined;
  getClient(
    serverId: string,
  ):
    | (Pick<DaemonClient, "archiveAgent" | "refreshAgent" | "closeItems"> &
        Partial<Pick<DaemonClient, "unarchiveAgent" | "getLastServerInfoMessage">>)
    | null;
  isConnected(serverId: string): boolean;
  getServerInfo(serverId: string): { features?: { unarchiveAgent?: boolean } } | null | undefined;
  onConverged?: (serverId: string, agentId: string, state: AgentArchiveDesiredState) => void;
}

export interface SetAgentArchiveDesiredOptions {
  immediate?: boolean;
  confirmedRunning?: boolean;
  optimisticProjection?: boolean;
  agentSnapshot?: Agent;
  onHistoryDiverged?: () => void;
  onError?: (error: unknown) => void;
  onConverged?: (state: AgentArchiveDesiredState) => void;
}

export interface SetAgentArchiveDesiredBatchItem {
  serverId: string;
  agentId: string;
  desired: AgentArchiveDesiredState;
  optimisticProjection?: boolean;
  agentSnapshot?: Agent;
  terminalIds?: readonly string[];
  onError?: (error: unknown) => void;
  onConverged?: (state: AgentArchiveDesiredState) => void;
}

export function toAgentArchiveKey(serverId: string, agentId: string): string {
  return `${serverId}:${agentId}`;
}

function isTransportTimeoutOrDisconnectError(error: unknown): boolean {
  return (
    error instanceof DaemonConnectionError ||
    (error instanceof Error && error.name === "DaemonConnectionError")
  );
}

function toOverlay(
  entry: DesiredStateEntry<AgentArchiveDesiredState, AgentArchiveMeta>,
): AgentArchiveOverlay {
  return {
    desired: entry.desired,
    archivedAt: entry.meta?.archivedAt,
    fallbackAgent: entry.meta?.agentSnapshot,
    optimisticProjection: entry.meta?.optimisticProjection ?? true,
  };
}

function overlayEquals(a: AgentArchiveOverlay, b: AgentArchiveOverlay): boolean {
  return (
    a.desired === b.desired &&
    a.optimisticProjection === b.optimisticProjection &&
    a.archivedAt?.getTime() === b.archivedAt?.getTime() &&
    a.fallbackAgent === b.fallbackAgent
  );
}

function parseServerAndAgent(
  key: string,
  meta: AgentArchiveMeta | undefined,
): { serverId: string; agentId: string } {
  if (meta) {
    return { serverId: meta.serverId, agentId: meta.agentId };
  }
  const separator = key.indexOf(":");
  if (separator < 0) {
    return { serverId: "", agentId: key };
  }
  return {
    serverId: key.slice(0, separator),
    agentId: key.slice(separator + 1),
  };
}

function chunkArray<T>(items: readonly T[], chunkSize: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
}

export interface AgentArchiveReconciler {
  setDesired(
    serverId: string,
    agentId: string,
    desired: AgentArchiveDesiredState,
    options?: SetAgentArchiveDesiredOptions,
  ): number;
  setDesiredBatch(
    items: readonly SetAgentArchiveDesiredBatchItem[],
    options?: { immediate?: boolean },
  ): void;
  onObservedAgentsChanged(serverId: string, agentIds: readonly string[]): void;
  whenSettled(serverId: string, agentId: string): Promise<void>;
  isArchiving(serverId: string, agentId: string): boolean;
  isUnarchiving(serverId: string, agentId: string): boolean;
  getPendingArchiveKeys(): ReadonlySet<string>;
  hasPendingForServer(serverId: string): boolean;
  flush(): void;
  flushForServer(serverId: string): void;
  clearForServer(serverId: string): void;
  subscribe(listener: () => void): () => void;
  dispose(): void;
}

export function createAgentArchiveReconciler(
  ports: AgentArchiveReconcilerPorts,
): AgentArchiveReconciler {
  const activeOverlays = new Map<
    string,
    { serverId: string; agentId: string; overlay: AgentArchiveOverlay }
  >();
  const lastKnownSnapshotByKey = new Map<string, Agent>();
  const listeners = new Set<() => void>();
  let pendingArchiveKeysCache: ReadonlySet<string> = new Set();
  let pendingArchiveKeysDirty = false;
  let unconsumedBatchTerminalsByServer: Map<string, readonly string[]> | null = null;

  async function applySingle(
    key: string,
    target: AgentArchiveDesiredState,
    meta: AgentArchiveMeta | undefined,
  ): Promise<void> {
    const { serverId, agentId } = parseServerAndAgent(key, meta);
    const client = ports.getClient(serverId);
    if (!client || !ports.isConnected(serverId)) {
      throw new DaemonConnectionError("Host is disconnected", "DAEMON_CONNECTION_LOST");
    }

    if (target === "archived") {
      const result = await client.archiveAgent(agentId);
      ports.getDirectory(serverId)?.commitObservedAgentArchived(agentId, result.archivedAt);
      return;
    }

    const serverInfo = ports.getServerInfo(serverId) ?? client.getLastServerInfoMessage?.();
    if (serverInfo?.features?.unarchiveAgent === true && client.unarchiveAgent) {
      await client.unarchiveAgent(agentId);
    } else {
      const refreshed = await client.refreshAgent(agentId);
      if (
        refreshed &&
        typeof refreshed === "object" &&
        "historyDiverged" in refreshed &&
        refreshed.historyDiverged
      ) {
        meta?.onHistoryDiverged?.();
      }
    }
    const fallback = meta?.agentSnapshot ?? lastKnownSnapshotByKey.get(key);
    ports.getDirectory(serverId)?.commitObservedAgentActive(agentId, fallback);
  }

  function recordCloseChunkOutcome(
    serverId: string,
    chunk: ReadonlyArray<{ key: string; agentId: string }>,
    response: Awaited<ReturnType<DaemonClient["closeItems"]>> | undefined,
    failedKeys: Map<string, unknown>,
  ): void {
    const directory = ports.getDirectory(serverId);
    const confirmedIds = new Set<string>();
    for (const result of response?.agents ?? []) {
      confirmedIds.add(result.agentId);
      directory?.commitObservedAgentArchived(result.agentId, result.archivedAt);
    }

    const explicitFailures = new Map<string, string>();
    for (const failed of response?.failedAgents ?? []) {
      explicitFailures.set(failed.agentId, failed.error);
    }

    for (const item of chunk) {
      const explicitError = explicitFailures.get(item.agentId);
      if (explicitError !== undefined) {
        failedKeys.set(item.key, new Error(explicitError));
      } else if (!confirmedIds.has(item.agentId)) {
        failedKeys.set(item.key, new Error("Failed to archive agent"));
      }
    }
  }

  async function archiveServerBatch(
    serverId: string,
    serverEntries: ReadonlyArray<{
      key: string;
      agentId: string;
      meta: AgentArchiveMeta | undefined;
    }>,
    failedKeys: Map<string, unknown>,
  ): Promise<void> {
    const client = ports.getClient(serverId);
    if (!client || !ports.isConnected(serverId)) {
      const disconnectedError = new DaemonConnectionError(
        "Host is disconnected",
        "DAEMON_CONNECTION_LOST",
      );
      for (const entry of serverEntries) {
        failedKeys.set(entry.key, disconnectedError);
      }
      return;
    }

    const terminalIds = Array.from(
      new Set(serverEntries.flatMap((entry) => entry.meta?.terminalIds ?? [])),
    );
    const chunks = chunkArray(serverEntries, CLOSE_ITEMS_MAX_CHUNK_SIZE);
    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index]!;
      const chunkTerminals = index === 0 ? terminalIds : [];
      try {
        if (index === 0 && chunkTerminals.length > 0) {
          unconsumedBatchTerminalsByServer?.delete(serverId);
        }
        const response = await client.closeItems({
          agentIds: chunk.map((entry) => entry.agentId),
          terminalIds: chunkTerminals,
        });
        recordCloseChunkOutcome(serverId, chunk, response, failedKeys);
      } catch (error) {
        for (const item of chunk) {
          failedKeys.set(item.key, error);
        }
      }
    }
  }

  async function applyBatch(
    entries: ReadonlyArray<{
      key: string;
      target: AgentArchiveDesiredState;
      meta: AgentArchiveMeta | undefined;
    }>,
  ): Promise<ReadonlyMap<string, unknown>> {
    const failedKeys = new Map<string, unknown>();
    const archivedByServer = new Map<
      string,
      Array<{ key: string; agentId: string; meta: AgentArchiveMeta | undefined }>
    >();
    const activeEntries: (typeof entries)[number][] = [];

    for (const entry of entries) {
      const { serverId, agentId } = parseServerAndAgent(entry.key, entry.meta);
      if (entry.target === "active") {
        activeEntries.push(entry);
        continue;
      }
      const list = archivedByServer.get(serverId) ?? [];
      list.push({ key: entry.key, agentId, meta: entry.meta });
      archivedByServer.set(serverId, list);
    }

    for (const entry of activeEntries) {
      try {
        await applySingle(entry.key, entry.target, entry.meta);
      } catch (error) {
        failedKeys.set(entry.key, error);
      }
    }

    for (const [serverId, serverEntries] of archivedByServer) {
      await archiveServerBatch(serverId, serverEntries, failedKeys);
    }

    return failedKeys;
  }

  const reconciler: DesiredStateReconciler<AgentArchiveDesiredState, AgentArchiveMeta> =
    createDesiredStateReconciler<AgentArchiveDesiredState, AgentArchiveMeta>({
      getObserved: (key) => {
        const entry = reconciler.getEntry(key);
        const { serverId, agentId } = parseServerAndAgent(key, entry?.meta);
        return ports.getDirectory(serverId)?.getObservedArchiveState(agentId);
      },
      getDispatchDelayMs: (_key, desired, meta) => {
        if (desired === "active" || meta?.confirmedRunning) {
          return 0;
        }
        return IDLE_ARCHIVE_DISPATCH_DELAY_MS;
      },
      shouldHoldOnError: isTransportTimeoutOrDisconnectError,
      apply: applySingle,
      applyBatch,
      onError: (_key, _desired, error, meta) => {
        meta?.onError?.(error);
      },
      onConverged: (key, state, meta) => {
        const { serverId, agentId } = parseServerAndAgent(key, meta);
        meta?.onConverged?.(state);
        ports.onConverged?.(serverId, agentId, state);
      },
    });

  function syncOverlays(): void {
    const snapshot = reconciler.getSnapshot();
    let changed = false;

    for (const [key, tracked] of Array.from(activeOverlays.entries())) {
      if (snapshot.has(key)) continue;
      activeOverlays.delete(key);
      lastKnownSnapshotByKey.delete(key);
      ports.getDirectory(tracked.serverId)?.setAgentArchiveOverlay(tracked.agentId, null);
      changed = true;
    }

    for (const [key, entry] of snapshot) {
      const { serverId, agentId } = parseServerAndAgent(key, entry.meta);
      const nextOverlay = toOverlay(entry);
      const existing = activeOverlays.get(key);
      if (!existing || !overlayEquals(existing.overlay, nextOverlay)) {
        activeOverlays.set(key, { serverId, agentId, overlay: nextOverlay });
        ports.getDirectory(serverId)?.setAgentArchiveOverlay(agentId, nextOverlay);
        changed = true;
      }
    }

    if (changed || pendingArchiveKeysDirty) {
      pendingArchiveKeysDirty = true;
      for (const listener of listeners) {
        listener();
      }
    }
  }

  const stopReconcilerSub = reconciler.subscribe(() => {
    pendingArchiveKeysDirty = true;
    syncOverlays();
  });

  function resolveSnapshotForMeta(
    serverId: string,
    agentId: string,
    explicitSnapshot?: Agent,
  ): Agent | undefined {
    const key = toAgentArchiveKey(serverId, agentId);
    const snapshot =
      explicitSnapshot ??
      ports.getDirectory(serverId)?.getObservedAgent(agentId) ??
      lastKnownSnapshotByKey.get(key);
    if (snapshot) {
      lastKnownSnapshotByKey.set(key, snapshot);
    }
    return snapshot;
  }

  return {
    setDesired(serverId, agentId, desired, options) {
      const key = toAgentArchiveKey(serverId, agentId);
      const existingOverlay = activeOverlays.get(key)?.overlay;
      const agentSnapshot = resolveSnapshotForMeta(serverId, agentId, options?.agentSnapshot);
      const archivedAt =
        desired === "archived"
          ? ((existingOverlay?.desired === "archived" ? existingOverlay.archivedAt : undefined) ??
            new Date())
          : undefined;
      return reconciler.setDesired(key, desired, {
        immediate: options?.immediate,
        meta: {
          serverId,
          agentId,
          confirmedRunning: options?.confirmedRunning,
          optimisticProjection: options?.optimisticProjection ?? true,
          agentSnapshot,
          archivedAt,
          onHistoryDiverged: options?.onHistoryDiverged,
          onError: options?.onError,
          onConverged: options?.onConverged,
        },
      });
    },

    setDesiredBatch(items, options) {
      if (items.length === 0) return;
      const now = new Date();
      const pendingTerminals = new Map<string, string[]>();
      for (const item of items) {
        if (item.desired !== "archived" || !item.terminalIds?.length) continue;
        const existing = pendingTerminals.get(item.serverId) ?? [];
        for (const terminalId of item.terminalIds) {
          if (!existing.includes(terminalId)) {
            existing.push(terminalId);
          }
        }
        pendingTerminals.set(item.serverId, existing);
      }

      unconsumedBatchTerminalsByServer = pendingTerminals;
      try {
        reconciler.setDesiredBatch(
          items.map((item) => {
            const key = toAgentArchiveKey(item.serverId, item.agentId);
            const existingOverlay = activeOverlays.get(key)?.overlay;
            const agentSnapshot = resolveSnapshotForMeta(
              item.serverId,
              item.agentId,
              item.agentSnapshot,
            );
            return {
              key,
              desired: item.desired,
              meta: {
                serverId: item.serverId,
                agentId: item.agentId,
                optimisticProjection: item.optimisticProjection ?? true,
                agentSnapshot,
                archivedAt:
                  item.desired === "archived"
                    ? ((existingOverlay?.desired === "archived"
                        ? existingOverlay.archivedAt
                        : undefined) ?? now)
                    : undefined,
                terminalIds: item.terminalIds,
                onError: item.onError,
                onConverged: item.onConverged,
              },
            };
          }),
          options,
        );
      } finally {
        unconsumedBatchTerminalsByServer = null;
      }

      for (const [serverId, terminalIds] of pendingTerminals) {
        if (terminalIds.length === 0) continue;
        const client = ports.getClient(serverId);
        if (!client || !ports.isConnected(serverId)) continue;
        void client.closeItems({ agentIds: [], terminalIds }).catch((error) => {
          console.warn("[AgentArchiveReconciler] Failed to close terminals for archived batch", {
            error,
            serverId,
            terminalIds,
          });
        });
      }
    },

    onObservedAgentsChanged(serverId, agentIds) {
      for (const agentId of agentIds) {
        reconciler.onObservedChange(toAgentArchiveKey(serverId, agentId));
      }
    },

    whenSettled(serverId, agentId) {
      return reconciler.whenSettled(toAgentArchiveKey(serverId, agentId));
    },

    isArchiving(serverId, agentId) {
      return reconciler.getEntry(toAgentArchiveKey(serverId, agentId))?.desired === "archived";
    },

    isUnarchiving(serverId, agentId) {
      return reconciler.getEntry(toAgentArchiveKey(serverId, agentId))?.desired === "active";
    },

    getPendingArchiveKeys() {
      if (pendingArchiveKeysDirty) {
        const next = new Set<string>();
        for (const [key, entry] of reconciler.getSnapshot()) {
          if (entry.desired === "archived") {
            next.add(key);
          }
        }
        pendingArchiveKeysCache = next;
        pendingArchiveKeysDirty = false;
      }
      return pendingArchiveKeysCache;
    },

    hasPendingForServer(serverId) {
      const prefix = `${serverId}:`;
      for (const key of reconciler.getSnapshot().keys()) {
        if (key.startsWith(prefix)) return true;
      }
      return false;
    },

    flush() {
      reconciler.flush();
    },

    flushForServer(serverId) {
      const prefix = `${serverId}:`;
      reconciler.flush((key) => key.startsWith(prefix));
    },

    clearForServer(serverId) {
      const prefix = `${serverId}:`;
      reconciler.clearWhere((key) => key.startsWith(prefix));
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    dispose() {
      stopReconcilerSub();
      reconciler.dispose();
      activeOverlays.clear();
      lastKnownSnapshotByKey.clear();
      listeners.clear();
    },
  };
}
