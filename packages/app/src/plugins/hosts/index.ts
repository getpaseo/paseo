import type { PaseoApi } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { PluginHostAppearance, PluginHostSummary } from "@getpaseo/plugin/client";
import {
  defaultHostAppearance,
  resolveHostBadgeDisplay,
  resolveHostIcon,
  type HostAppearance,
} from "@/hosts/appearance";
import type { LocalDaemonServerIdState } from "@/hooks/use-is-local-daemon";
import { createHostServerChannel, createServerPaseoApi } from "../server-channel";

export interface PluginHostsSource {
  getHosts(): readonly { serverId: string; label: string; appearance?: HostAppearance }[];
  getSnapshot(serverId: string): {
    connectionStatus: PluginHostSummary["status"];
    client: DaemonClient | null;
  } | null;
  subscribeAll(listener: () => void): () => void;
  subscribeHostList(listener: () => void): () => void;
}

/** What the sidebar's host badge reads besides the host's own stored appearance. */
export interface PluginHostAppearanceContext {
  /** Machine kind the host last reported; kept while the host is disconnected. */
  getDetectedMachineKind(serverId: string): string | null;
  /** The desktop's built-in daemon; resolved to null where there is no local host. */
  getLocalServerId(): LocalDaemonServerIdState;
  subscribe(listener: () => void): () => void;
}

/** No detected machine kinds and no local host: for callers that never read `appearance`. */
const NO_APPEARANCE_CONTEXT: PluginHostAppearanceContext = {
  getDetectedMachineKind: () => null,
  getLocalServerId: () => ({ status: "resolved", serverId: null }),
  subscribe: () => () => {},
};

function resolvePluginHostAppearance(input: {
  serverId: string;
  appearance: HostAppearance;
  context: PluginHostAppearanceContext;
  local: LocalDaemonServerIdState;
}): PluginHostAppearance {
  const { serverId, appearance, context, local } = input;
  return {
    color: appearance.color,
    icon: resolveHostIcon({
      appearance,
      detectedMachineKind: context.getDetectedMachineKind(serverId),
    }),
    // While the desktop is still resolving its built-in daemon the sidebar draws no badge for an
    // untouched host (it cannot tell local, hidden, from remote, named yet). Report that as
    // "hidden" so plugins draw what the sidebar draws; the snapshot updates once it resolves.
    badgeDisplay:
      resolveHostBadgeDisplay({
        appearance,
        isLocalHost: local.status === "resolved" && local.serverId === serverId,
        localHostResolutionPending: local.status !== "resolved",
      }) ?? "hidden",
  };
}

/** Each evaluated installation owns its borrowed server-anchored APIs and registry subscriptions. */
export function createPluginHosts(
  source: PluginHostsSource,
  signal: AbortSignal,
  appearanceContext: PluginHostAppearanceContext = NO_APPEARANCE_CONTEXT,
) {
  const clients = new Map<string, { api: PaseoApi; lifetime: AbortController }>();
  const listeners = new Set<() => void>();
  let snapshot: readonly PluginHostSummary[] = [];

  function readHosts(): readonly PluginHostSummary[] {
    const local = appearanceContext.getLocalServerId();
    return source.getHosts().map(({ serverId, label, appearance }) => ({
      serverId,
      label,
      status: source.getSnapshot(serverId)?.connectionStatus ?? "offline",
      appearance: resolvePluginHostAppearance({
        serverId,
        appearance: appearance ?? defaultHostAppearance(),
        context: appearanceContext,
        local,
      }),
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
  // Appearance edits in Settings replace the host list, so subscribeHostList covers them.
  const unsubscribeHosts = source.subscribeHostList(refresh);
  const unsubscribeAppearance = appearanceContext.subscribe(refresh);

  function stop() {
    unsubscribeRuntime();
    unsubscribeHosts();
    unsubscribeAppearance();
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
