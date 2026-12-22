import type { PaseoApi } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type {
  PluginAddHostInput,
  PluginAddHostResult,
  PluginHostSummary,
} from "@getpaseo/plugin/client";
import { createHostServerChannel, createServerPaseoApi } from "../server-channel";

export interface PluginHostsSource {
  addInvitedHost?(input: PluginAddHostInput, signal: AbortSignal): Promise<string | null>;
  getHosts(): readonly { serverId: string; label: string }[];
  getSnapshot(serverId: string): {
    connectionStatus: PluginHostSummary["status"];
    client: DaemonClient | null;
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
    return source.getHosts().map(({ serverId, label }) => ({
      serverId,
      label,
      status: source.getSnapshot(serverId)?.connectionStatus ?? "offline",
    }));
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
    async addHost(input: PluginAddHostInput): Promise<PluginAddHostResult> {
      if (signal.aborted) throw new Error("Plugin has stopped");
      if (!source.addInvitedHost) throw new Error("Host pairing is unavailable");
      const serverId = await source.addInvitedHost(input, signal);
      if (serverId === null) return { status: "cancelled" };
      const host = readHosts().find((entry) => entry.serverId === serverId);
      if (!host) throw new Error("The paired host is no longer saved");
      return { status: "saved", host };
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
