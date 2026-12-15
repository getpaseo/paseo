import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";

export type ProviderSubagentUpdate = Extract<
  SessionOutboundMessage,
  { type: "agent.provider_subagents.update" }
>["payload"];

export type ProviderSubagentFeedClient = Pick<DaemonClient, "listRunningProviderSubagents">;

export interface ProviderSubagentFeedListener {
  /** Updates flow from here on, so a list requested now misses nothing. Repeats per reconnect. */
  open(serverId: string, client: ProviderSubagentFeedClient): void;
  update(serverId: string, update: ProviderSubagentUpdate): void;
  close(serverId: string): void;
}

/**
 * Shares each host's one provider subagent subscription. The daemon sends every child's transcript
 * once per subscription, so a second one would double that traffic.
 */
export function createProviderSubagentFeed() {
  const hosts = new Map<string, ProviderSubagentFeedClient>();
  const listeners = new Set<ProviderSubagentFeedListener>();
  return {
    open(serverId: string, client: ProviderSubagentFeedClient) {
      hosts.set(serverId, client);
      for (const listener of listeners) listener.open(serverId, client);
    },
    update(serverId: string, update: ProviderSubagentUpdate) {
      for (const listener of listeners) listener.update(serverId, update);
    },
    close(serverId: string) {
      if (!hosts.delete(serverId)) return;
      for (const listener of listeners) listener.close(serverId);
    },
    /** Opens every host that is already live, then follows the feed. */
    subscribe(listener: ProviderSubagentFeedListener): () => void {
      listeners.add(listener);
      for (const [serverId, client] of hosts) listener.open(serverId, client);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export type ProviderSubagentFeed = ReturnType<typeof createProviderSubagentFeed>;

export const providerSubagentFeed = createProviderSubagentFeed();
