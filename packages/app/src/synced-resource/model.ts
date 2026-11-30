import type { SyncedResourceSnapshot, SyncedResourceSubscription } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ServerInfoStatusPayload } from "@getpaseo/protocol/messages";
import type {
  SyncedResourceDefinition,
  SyncedResourceScope,
  SyncedResourceScopeShape,
  SyncedResourceValue,
} from "@getpaseo/protocol/synced-resource";
import type { z } from "zod";
import { getHostRuntimeStore } from "@/runtime/host-runtime";

export type SyncedResourceFeature = keyof NonNullable<ServerInfoStatusPayload["features"]>;

export type SyncedResourceClient = Pick<
  DaemonClient,
  "getLastServerInfoMessage" | "observeSyncedResource"
>;

export interface SyncedResourceHost<Client extends SyncedResourceClient = SyncedResourceClient> {
  getClient(): Client | null;
  /** Notifies when the client or its connection changes. */
  subscribe(listener: () => void): () => void;
}

export function hostRuntimeSyncedResourceHost(serverId: string): SyncedResourceHost<DaemonClient> {
  const runtime = getHostRuntimeStore();
  return {
    getClient: () => runtime.getClient(serverId),
    subscribe: (listener) => runtime.subscribe(serverId, listener),
  };
}

export interface SyncedResourceModelOptions<
  TPrefix extends string,
  TScope extends SyncedResourceScopeShape,
  TValue extends z.ZodTypeAny,
> {
  serverId: string;
  resource: SyncedResourceDefinition<TPrefix, TScope, TValue>;
  scope: SyncedResourceScope<TScope>;
  /** A host without this feature is never asked, and the resource reads as empty. */
  feature?: SyncedResourceFeature;
  initialActive?: boolean;
  host?: SyncedResourceHost;
}

export interface SyncedResourceModel<Value> {
  getSnapshot(): SyncedResourceSnapshot<Value>;
  subscribe(listener: () => void): () => void;
  /** An inactive model keeps its data and holds nothing on the host. */
  setActive(active: boolean): void;
  retry(): void;
}

/**
 * One host's copy of a synced resource. It holds a subscription only while somebody listens,
 * the model is active, and a connected host supports the resource. The client resumes from its
 * cursor when the model subscribes again.
 */
export function createHostSyncedResourceModel<
  TPrefix extends string,
  TScope extends SyncedResourceScopeShape,
  TValue extends z.ZodTypeAny,
>(
  options: SyncedResourceModelOptions<TPrefix, TScope, TValue>,
): SyncedResourceModel<SyncedResourceValue<TValue>> {
  type Value = SyncedResourceValue<TValue>;
  const {
    resource,
    scope,
    feature,
    host = hostRuntimeSyncedResourceHost(options.serverId),
  } = options;
  let active = options.initialActive ?? true;
  let snapshot: SyncedResourceSnapshot<Value> = { status: "loading", data: null, error: null };
  let attached: {
    client: SyncedResourceClient;
    subscription: SyncedResourceSubscription<Value>;
  } | null = null;
  let unsubscribeHost: (() => void) | null = null;
  const listeners = new Set<() => void>();

  const publish = (next: SyncedResourceSnapshot<Value>) => {
    if (
      next.status === snapshot.status &&
      Object.is(next.data, snapshot.data) &&
      next.error === snapshot.error
    ) {
      return;
    }
    snapshot = next;
    for (const listener of listeners) listener();
  };

  const forward = () => {
    if (!attached) return;
    const next = attached.subscription.getSnapshot();
    // A new subscription has no data yet. Keep what is on screen until the host answers.
    const data = next.status === "ready" ? next.data : (next.data ?? snapshot.data);
    const status = next.status === "loading" && data !== null ? "stale" : next.status;
    publish({ status, data, error: next.error });
  };

  const detach = () => {
    const previous = attached;
    attached = null;
    if (previous) void previous.subscription.release();
  };

  const sync = () => {
    const client = listeners.size > 0 ? host.getClient() : null;
    // The runtime keeps the client across reconnects, but clears server info until handshake.
    const serverInfo = client?.getLastServerInfoMessage() ?? null;
    const unsupported =
      serverInfo !== null && feature !== undefined && serverInfo.features?.[feature] !== true;
    const target = active && serverInfo && !unsupported ? client : null;

    if (target !== (attached?.client ?? null)) {
      detach();
      if (target) {
        attached = {
          client: target,
          subscription: target.observeSyncedResource(resource, scope),
        };
        attached.subscription.subscribe(forward);
      }
    }

    if (attached) forward();
    else if (unsupported) publish({ status: "ready", data: null, error: null });
    else {
      const { data } = snapshot;
      publish({ status: data === null ? "loading" : "stale", data, error: null });
    }
  };

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      unsubscribeHost ??= host.subscribe(sync);
      sync();
      return () => {
        if (!listeners.delete(listener) || listeners.size > 0) return;
        unsubscribeHost?.();
        unsubscribeHost = null;
        sync();
      };
    },
    setActive(next) {
      if (next === active) return;
      active = next;
      sync();
    },
    retry() {
      if (attached) attached.subscription.retry();
      else sync();
    },
  };
}
