import type { PluginProviderSubagentSnapshot } from "@getpaseo/plugin";
import { UnsupportedHostError } from "@getpaseo/client/internal/daemon-client";
import type { ProviderSubagentDescriptorPayload } from "@getpaseo/protocol/messages";
import equal from "fast-deep-equal";
import {
  providerSubagentFeed,
  type ProviderSubagentFeed,
  type ProviderSubagentFeedClient,
  type ProviderSubagentUpdate,
} from "@/subagents/provider-feed";
import { isDaemonConnectionLostError } from "@/hooks/open-project-launch";
import { entityRefs } from "./refs";
import type { PluginObservedSource } from "./source";

const LIST_RETRY_MS = 10_000;

type ProviderSubagents = ReadonlyMap<string, PluginProviderSubagentSnapshot>;

interface Host {
  client: ProviderSubagentFeedClient;
  running: ProviderSubagents;
  /** Updates received while a list is in flight, replayed over its result. Null when idle. */
  pending: ProviderSubagentUpdate[] | null;
  retry: ReturnType<typeof setTimeout> | null;
}

function createSnapshot(
  hostId: string,
  subagent: ProviderSubagentDescriptorPayload,
  previous: PluginProviderSubagentSnapshot | undefined,
): PluginProviderSubagentSnapshot {
  const ref = entityRefs.providerSubagent(hostId, subagent.parentAgentId, subagent.id);
  const next: PluginProviderSubagentSnapshot = {
    ref,
    hostId,
    id: subagent.id,
    agent: ref.agent,
    parentSubagentId: subagent.parentSubagentId ?? null,
    provider: subagent.provider,
    title: subagent.title,
    description: subagent.description,
    subtitle: subagent.subtitle ?? null,
    createdAt: subagent.createdAt,
  };
  return previous && equal(previous, next) ? previous : Object.freeze(next);
}

/**
 * The subagents each host's providers are running now. The daemon's list decides what is running:
 * a stored child can still say `running` after the daemon that ran it stopped, so an update can
 * change or end a listed child but never add one.
 */
export function createPluginProviderSubagentsSource(
  feed: ProviderSubagentFeed,
): PluginObservedSource<PluginProviderSubagentSnapshot> {
  const hosts = new Map<string, Host>();
  const listeners = new Set<() => void>();
  let snapshot: readonly PluginProviderSubagentSnapshot[] = Object.freeze([]);
  let errors: ReadonlyMap<string, Error> = new Map();
  let releaseFeed: (() => void) | null = null;

  function publish() {
    const next: PluginProviderSubagentSnapshot[] = [];
    for (const host of hosts.values()) next.push(...host.running.values());
    if (next.length !== snapshot.length || next.some((item, index) => item !== snapshot[index]))
      snapshot = Object.freeze(next);
    for (const listener of listeners) listener();
  }

  function setError(hostId: string, error: Error | null) {
    if (!error && !errors.has(hostId)) return;
    const next = new Map(errors);
    if (error) next.set(hostId, error);
    else next.delete(hostId);
    errors = next;
  }

  /** Returns true when the update reports a child the list has not confirmed. */
  function apply(hostId: string, host: Host, update: ProviderSubagentUpdate): boolean {
    if (update.kind === "timeline") return false;
    const { key } =
      update.kind === "upsert"
        ? entityRefs.providerSubagent(hostId, update.subagent.parentAgentId, update.subagent.id)
        : entityRefs.providerSubagent(hostId, update.parentAgentId, update.subagentId);
    const current = host.running.get(key);
    const isRunning = update.kind === "upsert" && update.subagent.status === "running";
    if (!current) return isRunning;
    const running = new Map(host.running);
    if (isRunning) running.set(key, createSnapshot(hostId, update.subagent, current));
    else running.delete(key);
    host.running = running;
    return false;
  }

  function cancelRetry(host: Host | undefined) {
    if (!host?.retry) return;
    clearTimeout(host.retry);
    host.retry = null;
  }

  async function list(hostId: string, host: Host): Promise<void> {
    cancelRetry(host);
    const pending: ProviderSubagentUpdate[] = [];
    host.pending = pending;
    let failure: unknown = null;
    try {
      const subagents = await host.client.listRunningProviderSubagents();
      if (hosts.get(hostId) !== host) return;
      host.running = new Map(
        subagents.map((subagent) => {
          const { key } = entityRefs.providerSubagent(hostId, subagent.parentAgentId, subagent.id);
          return [key, createSnapshot(hostId, subagent, host.running.get(key))];
        }),
      );
    } catch (error) {
      if (hosts.get(hostId) !== host) return;
      failure = error;
    }
    host.pending = null;
    let needsList = false;
    for (const update of pending) needsList = apply(hostId, host, update) || needsList;
    setError(hostId, failure instanceof UnsupportedHostError ? failure : null);
    publish();
    if (hosts.get(hostId) !== host) return;
    if (!failure) {
      if (needsList) void list(hostId, host);
      return;
    }
    // Readers keep the last rows: a host that did not answer is not a reason to fail their view.
    // A lost connection lists again when the feed reopens, and an unsupported host once updated.
    if (failure instanceof UnsupportedHostError || isDaemonConnectionLostError(failure)) return;
    console.warn("[Plugins] Failed to list running subagents", failure);
    host.retry = setTimeout(() => void list(hostId, host), LIST_RETRY_MS);
  }

  const feedListener = {
    open(hostId: string, client: ProviderSubagentFeedClient) {
      // Cached rows stay readable until the new list lands, as agents do across a reconnect.
      const host: Host = {
        client,
        running: hosts.get(hostId)?.running ?? new Map(),
        pending: null,
        retry: null,
      };
      cancelRetry(hosts.get(hostId));
      hosts.set(hostId, host);
      void list(hostId, host);
    },
    update(hostId: string, update: ProviderSubagentUpdate) {
      const host = hosts.get(hostId);
      if (!host || update.kind === "timeline") return;
      if (host.pending) {
        host.pending.push(update);
        return;
      }
      const previous = host.running;
      if (apply(hostId, host, update)) void list(hostId, host);
      else if (host.running !== previous) publish();
    },
    close(hostId: string) {
      cancelRetry(hosts.get(hostId));
      hosts.delete(hostId);
      setError(hostId, null);
      publish();
    },
  };

  return {
    getSnapshot: () => snapshot,
    getErrors: () => errors,
    subscribe(listener) {
      listeners.add(listener);
      releaseFeed ??= feed.subscribe(feedListener);
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0 || !releaseFeed) return;
        releaseFeed();
        releaseFeed = null;
        for (const host of hosts.values()) cancelRetry(host);
        hosts.clear();
        snapshot = Object.freeze([]);
        errors = new Map();
      };
    },
  };
}

export const pluginProviderSubagents = createPluginProviderSubagentsSource(providerSubagentFeed);
