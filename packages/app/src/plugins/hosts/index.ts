import type { PaseoApi } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { PluginHostSummary } from "@getpaseo/plugin/client";
import type { ActiveConnection } from "../../runtime/host-runtime";
import { createHostServerChannel, createServerPaseoApi } from "../server-channel";

export interface PluginHostsSource {
  getHosts(): readonly { serverId: string; label: string }[];
  getSnapshot(serverId: string): {
    connectionStatus: PluginHostSummary["status"];
    client: DaemonClient | null;
    activeConnection: ActiveConnection | null;
  } | null;
  subscribeAll(listener: () => void): () => void;
  subscribeHostList(listener: () => void): () => void;
}

/** Each evaluated installation owns its borrowed server-anchored APIs and registry subscriptions. */
export function createPluginHosts(source: PluginHostsSource, signal: AbortSignal) {
  const clients = new Map<string, { api: PaseoApi; lifetime: AbortController }>();
  const listeners = new Set<() => void>();
  let snapshot: readonly PluginHostSummary[] = [];

  function readHosts(): readonly PluginHostSummary[] {
    return source.getHosts().map(({ serverId, label }) => {
      const runtime = source.getSnapshot(serverId);
      const status = runtime?.connectionStatus ?? "offline";
      const connection = status === "online" ? runtime?.activeConnection : null;
      return {
        serverId,
        label,
        status,
        activeConnection: connection
          ? {
              type: connection.type,
              address: connection.type === "routed" ? null : connection.endpoint,
            }
          : null,
      };
    });
  }

  function assertOnlineHost(serverId: string): void {
    if (signal.aborted) throw new Error("Plugin has stopped");
    if (!source.getHosts().some((host) => host.serverId === serverId)) {
      throw new Error(`Unknown Paseo host: ${serverId}`);
    }
    const host = source.getSnapshot(serverId);
    if (host?.connectionStatus !== "online" || !host.client) {
      throw new Error(`Paseo host is disconnected: ${serverId}`);
    }
  }

  function refresh() {
    const currentIds = new Set(source.getHosts().map((host) => host.serverId));
    for (const [serverId, entry] of clients) {
      if (!currentIds.has(serverId)) {
        clients.delete(serverId);
        entry.lifetime.abort();
      }
    }
    const next = readHosts();
    if (JSON.stringify(snapshot) === JSON.stringify(next)) return;
    snapshot = next;
    for (const listener of listeners) listener();
  }

  snapshot = readHosts();
  const unsubscribeRuntime = source.subscribeAll(refresh);
  const unsubscribeHosts = source.subscribeHostList(refresh);

  function stop() {
    unsubscribeRuntime();
    unsubscribeHosts();
    listeners.clear();
    for (const entry of clients.values()) entry.lifetime.abort();
    clients.clear();
  }

  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      if (signal.aborted) return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getPaseoClient(serverId: string): PaseoApi {
      assertOnlineHost(serverId);
      const existing = clients.get(serverId);
      if (existing) return existing.api;
      const lifetime = new AbortController();
      const channel = createHostServerChannel(source, serverId);
      const api = createServerPaseoApi({
        channel,
        signal: lifetime.signal,
        requireOnline: true,
        onDispose: () => {
          if (clients.get(serverId)?.api === api) clients.delete(serverId);
        },
      });
      clients.set(serverId, { api, lifetime });
      return api;
    },
  };
}
