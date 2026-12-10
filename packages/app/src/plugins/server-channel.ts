import {
  createPaseoApi,
  type OwnedSubscription,
  type PaseoApi,
  type SubscriptionObserver,
} from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";

type SubscriptionSnapshot<T> = T & { subscriptionId: string };
type TimelineSubscription = ReturnType<DaemonClient["subscribeAgentTimeline"]>;
type AgentQueueStore = ReturnType<DaemonClient["agentQueue"]>;
type AgentQueueSnapshot = ReturnType<AgentQueueStore["getSnapshot"]>;
type AgentTimelineHandler = Parameters<DaemonClient["subscribeAgentTimeline"]>[1];

export interface ServerChannelSource {
  getHosts(): readonly { serverId: string }[];
  getSnapshot(serverId: string): {
    connectionStatus: string;
    client: DaemonClient | null;
  } | null;
  getClient?(serverId: string): DaemonClient | null;
  subscribeAll(listener: () => void): () => void;
  subscribeHostList(listener: () => void): () => void;
}

/**
 * Server-anchored transport handle. Resolves the current `DaemonClient` for a `serverId`
 * at call time and notifies subscribers when the active client or online status changes.
 */
export interface ServerChannel {
  readonly serverId: string;
  getClient(): DaemonClient | null;
  isOnline(): boolean;
  subscribe(listener: () => void): () => void;
}

export interface MutableServerChannel extends ServerChannel {
  setClient(client: DaemonClient | null): void;
  bindChannel(channel: ServerChannel): void;
  dispose(): void;
}

function readSourceClient(source: ServerChannelSource, serverId: string): DaemonClient | null {
  return source.getClient
    ? source.getClient(serverId)
    : (source.getSnapshot(serverId)?.client ?? null);
}

function readSourceOnline(source: ServerChannelSource, serverId: string): boolean {
  return source.getSnapshot(serverId)?.connectionStatus === "online";
}

function isReleaseError(error: unknown): boolean {
  return error instanceof Error && error.message === "Subscription released";
}

/** Creates a live `ServerChannel` backed by a `HostRuntimeStore`-compatible source. */
export function createHostServerChannel(
  source: ServerChannelSource,
  serverId: string,
): ServerChannel {
  const listeners = new Set<() => void>();
  let releaseUpstream: (() => void) | null = null;
  let lastClient: DaemonClient | null = null;
  let lastOnline = false;

  const notifyIfChanged = () => {
    const nextClient = readSourceClient(source, serverId);
    const nextOnline = readSourceOnline(source, serverId);
    if (nextClient === lastClient && nextOnline === lastOnline) return;
    lastClient = nextClient;
    lastOnline = nextOnline;
    for (const listener of Array.from(listeners)) listener();
  };

  return {
    serverId,
    getClient: () => readSourceClient(source, serverId),
    isOnline: () => readSourceOnline(source, serverId),
    subscribe(listener) {
      listeners.add(listener);
      if (!releaseUpstream) {
        lastClient = readSourceClient(source, serverId);
        lastOnline = readSourceOnline(source, serverId);
        const unsubAll = source.subscribeAll(notifyIfChanged);
        const unsubHosts = source.subscribeHostList(notifyIfChanged);
        releaseUpstream = () => {
          unsubAll();
          unsubHosts();
        };
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && releaseUpstream) {
          releaseUpstream();
          releaseUpstream = null;
        }
      };
    },
  };
}

/**
 * Per-host channel slot owned by `PluginRegistry` until `removeHost(serverId)`.
 * Supports both live `ServerChannel` binding (from `catalog-sync`) and direct client swaps.
 */
export function createMutableServerChannel(
  serverId: string,
  initialClient: DaemonClient | null = null,
): MutableServerChannel {
  const listeners = new Set<() => void>();
  let boundChannel: ServerChannel | null = null;
  let releaseBound: (() => void) | null = null;
  let directClient: DaemonClient | null = initialClient;
  let disposed = false;

  const emit = () => {
    if (disposed) return;
    for (const listener of Array.from(listeners)) listener();
  };

  const attachBoundListener = () => {
    if (releaseBound || !boundChannel || listeners.size === 0 || disposed) return;
    releaseBound = boundChannel.subscribe(emit);
  };

  const detachBoundListener = () => {
    releaseBound?.();
    releaseBound = null;
  };

  return {
    serverId,
    getClient() {
      if (disposed) return null;
      return boundChannel ? boundChannel.getClient() : directClient;
    },
    isOnline() {
      if (disposed) return false;
      return boundChannel ? boundChannel.isOnline() : directClient !== null;
    },
    subscribe(listener) {
      if (disposed) return () => {};
      listeners.add(listener);
      attachBoundListener();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) detachBoundListener();
      };
    },
    setClient(client) {
      if (disposed) return;
      const previousClient = boundChannel ? boundChannel.getClient() : directClient;
      if (boundChannel) {
        detachBoundListener();
        boundChannel = null;
      }
      directClient = client;
      if (client !== previousClient) emit();
    },
    bindChannel(channel) {
      if (disposed || boundChannel === channel) return;
      const previousClient = boundChannel ? boundChannel.getClient() : directClient;
      detachBoundListener();
      boundChannel = channel;
      directClient = null;
      attachBoundListener();
      if (channel.getClient() !== previousClient) emit();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      detachBoundListener();
      boundChannel = null;
      directClient = null;
      listeners.clear();
    },
  };
}

/**
 * Re-attaching `OwnedSubscription` anchored to a `ServerChannel`.
 * Detaches silently on `C1 -> null` / `C1 -> C2` without firing `observer.error`,
 * and re-opens on `C2` once attached. Genuine daemon errors still propagate.
 */
export function observeOnServerChannel<T>(
  channel: Pick<ServerChannel, "getClient" | "subscribe">,
  open: (client: DaemonClient, signal: AbortSignal) => OwnedSubscription<T>,
  options?: { signal?: AbortSignal },
): OwnedSubscription<T> {
  const observers = new Set<SubscriptionObserver<SubscriptionSnapshot<T>>>();
  let disposed = false;
  let activeClient: DaemonClient | null = null;
  let activeSub: OwnedSubscription<T> | null = null;
  let activeController: AbortController | null = null;
  let unsubscribeActive: (() => void) | null = null;
  let lastSnapshot: SubscriptionSnapshot<T> | undefined;
  let releaseChannel: (() => void) | null = null;
  let teardown: Promise<void> | null = null;

  let readySettled = false;
  let resolveReadyFn!: (snapshot: SubscriptionSnapshot<T>) => void;
  let rejectReadyFn!: (error: unknown) => void;
  const ready = new Promise<SubscriptionSnapshot<T>>((resolve, reject) => {
    resolveReadyFn = resolve;
    rejectReadyFn = reject;
  });
  void ready.catch(() => {});

  const resolveReady = (snapshot: SubscriptionSnapshot<T>) => {
    if (readySettled) return;
    readySettled = true;
    resolveReadyFn(snapshot);
  };

  const rejectReady = (error: unknown) => {
    if (readySettled) return;
    readySettled = true;
    rejectReadyFn(error);
  };

  const fail = (reason: unknown) => {
    rejectReady(reason);
    for (const observer of Array.from(observers)) {
      observer.error?.(reason);
    }
    void release().catch(() => {});
  };

  const detachActive = () => {
    const prevUnsub = unsubscribeActive;
    const prevSub = activeSub;
    const prevController = activeController;
    activeClient = null;
    activeSub = null;
    activeController = null;
    unsubscribeActive = null;
    lastSnapshot = undefined;
    prevUnsub?.();
    prevController?.abort();
    void prevSub?.release().catch(() => undefined);
  };

  const reconcile = () => {
    if (disposed) return;
    const nextClient = channel.getClient();
    if (nextClient === activeClient) return;
    detachActive();
    if (!nextClient) return;

    activeClient = nextClient;
    const controller = new AbortController();
    activeController = controller;

    let sub: OwnedSubscription<T>;
    try {
      sub = open(nextClient, controller.signal);
    } catch (error) {
      activeClient = null;
      activeController = null;
      fail(error);
      return;
    }

    activeSub = sub;
    unsubscribeActive = sub.subscribe({
      snapshot: (snapshot) => {
        if (disposed || activeSub !== sub) return;
        lastSnapshot = snapshot;
        resolveReady(snapshot);
        for (const observer of Array.from(observers)) {
          observer.snapshot(snapshot);
        }
      },
      update: (message) => {
        if (disposed || activeSub !== sub) return;
        for (const observer of Array.from(observers)) {
          observer.update(message);
        }
      },
      binary: (payload) => {
        if (disposed || activeSub !== sub) return;
        for (const observer of Array.from(observers)) {
          observer.binary?.(payload);
        }
      },
      error: (reason) => {
        if (disposed || activeSub !== sub) return;
        fail(reason);
      },
    });

    void sub.ready.then(
      (snapshot) => {
        if (disposed || activeSub !== sub) return undefined;
        lastSnapshot = snapshot;
        resolveReady(snapshot);
        return undefined;
      },
      (reason) => {
        if (disposed || activeSub !== sub) return undefined;
        if (isReleaseError(reason)) return undefined;
        rejectReady(reason);
        return undefined;
      },
    );
  };

  const onAbort = () => {
    void release().catch(() => {});
  };

  const release = (): Promise<void> => {
    if (teardown) return teardown;
    disposed = true;
    options?.signal?.removeEventListener("abort", onAbort);
    releaseChannel?.();
    releaseChannel = null;
    observers.clear();
    lastSnapshot = undefined;

    const prevUnsub = unsubscribeActive;
    const prevSub = activeSub;
    const prevController = activeController;
    activeClient = null;
    activeSub = null;
    activeController = null;
    unsubscribeActive = null;

    if (!readySettled) {
      if (prevSub) {
        // Keep `ready` resolved if the active client already accepted before a same-tick close.
        void prevSub.ready.then(
          (snapshot) => resolveReady(snapshot),
          () => rejectReady(new Error("Subscription released")),
        );
      } else {
        rejectReady(new Error("Subscription released"));
      }
    }

    prevUnsub?.();
    prevController?.abort();
    teardown = prevSub ? prevSub.release() : Promise.resolve();
    return teardown;
  };

  if (options?.signal?.aborted) {
    void release();
  } else {
    options?.signal?.addEventListener("abort", onAbort, { once: true });
    releaseChannel = channel.subscribe(reconcile);
    reconcile();
  }

  return {
    get subscriptionId() {
      return activeSub?.subscriptionId ?? null;
    },
    ready,
    subscribe(observer) {
      if (disposed) throw new Error("Subscription released");
      observers.add(observer);
      if (lastSnapshot !== undefined && activeSub !== null) {
        observer.snapshot(lastSnapshot);
      }
      return () => {
        observers.delete(observer);
      };
    },
    release,
  };
}

function linkSignals(
  parent: AbortSignal,
  child?: AbortSignal,
): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  if (!child) return { signal: parent, cleanup: () => {} };
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (parent.aborted || child.aborted) {
    controller.abort();
    return { signal: controller.signal, cleanup: () => {} };
  }
  parent.addEventListener("abort", abort, { once: true });
  child.addEventListener("abort", abort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      parent.removeEventListener("abort", abort);
      child.removeEventListener("abort", abort);
    },
  };
}

function subscribeAgentTimelineOnServerChannel(
  channel: Pick<ServerChannel, "getClient" | "subscribe">,
  agentId: string,
  handler: AgentTimelineHandler,
  signal: AbortSignal,
): TimelineSubscription {
  let disposed = false;
  let activeClient: DaemonClient | null = null;
  let activeSub: TimelineSubscription | null = null;
  let releaseChannel: (() => void) | null = null;
  let teardown: Promise<void> | null = null;

  let readySettled = false;
  let resolveReadyFn!: () => void;
  let rejectReadyFn!: (error: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReadyFn = resolve;
    rejectReadyFn = reject;
  });
  void ready.catch(() => {});

  const resolveReady = () => {
    if (readySettled) return;
    readySettled = true;
    resolveReadyFn();
  };

  const rejectReady = (error: unknown) => {
    if (readySettled) return;
    readySettled = true;
    rejectReadyFn(error);
  };

  const detachActive = () => {
    const prev = activeSub;
    activeClient = null;
    activeSub = null;
    void prev?.release().catch(() => undefined);
  };

  const reconcile = () => {
    if (disposed) return;
    const nextClient = channel.getClient();
    if (nextClient === activeClient) return;
    detachActive();
    if (!nextClient) return;

    activeClient = nextClient;
    let sub: TimelineSubscription;
    try {
      sub = nextClient.subscribeAgentTimeline(agentId, (message) => {
        if (disposed || activeSub !== sub) return;
        handler(message);
      });
    } catch (error) {
      activeClient = null;
      rejectReady(error);
      return;
    }
    activeSub = sub;
    void sub.ready.then(
      () => {
        if (!disposed && activeSub === sub) resolveReady();
        return undefined;
      },
      (reason) => {
        if (!disposed && activeSub === sub && !isReleaseError(reason)) rejectReady(reason);
        return undefined;
      },
    );
  };

  const onAbort = () => {
    void release().catch(() => {});
  };

  const release = (): Promise<void> => {
    if (teardown) return teardown;
    disposed = true;
    signal.removeEventListener("abort", onAbort);
    releaseChannel?.();
    releaseChannel = null;
    const prev = activeSub;
    activeClient = null;
    activeSub = null;
    if (!readySettled) {
      if (prev) {
        void prev.ready.then(
          () => resolveReady(),
          () => rejectReady(new Error("Subscription released")),
        );
      } else {
        rejectReady(new Error("Subscription released"));
      }
    }
    teardown = prev ? prev.release() : Promise.resolve();
    return teardown;
  };

  if (signal.aborted) {
    void release();
  } else {
    signal.addEventListener("abort", onAbort, { once: true });
    releaseChannel = channel.subscribe(reconcile);
    reconcile();
  }

  const stop = () => {
    void release().catch(() => {});
  };

  return Object.assign(stop, {
    ready,
    get subscriptionId() {
      return activeSub?.subscriptionId ?? null;
    },
    release,
  });
}

const LOADING_QUEUE_SNAPSHOT: AgentQueueSnapshot = {
  status: "loading",
  data: null,
  hasOlder: false,
  loadingOlder: false,
  error: null,
  pending: new Set(),
};

function createServerAgentQueueStore(
  channel: Pick<ServerChannel, "getClient" | "subscribe">,
  agentId: string,
  signal: AbortSignal,
): Pick<AgentQueueStore, "getSnapshot" | "subscribe"> {
  let lastSnapshot: AgentQueueSnapshot = LOADING_QUEUE_SNAPSHOT;

  return {
    getSnapshot() {
      if (signal.aborted) return lastSnapshot;
      const client = channel.getClient();
      if (!client) return lastSnapshot;
      const next = client.agentQueue(agentId).getSnapshot();
      lastSnapshot = next;
      return next;
    },
    subscribe(listener) {
      if (signal.aborted) return () => {};
      let disposed = false;
      let activeClient: DaemonClient | null = null;
      let releaseStore: (() => void) | null = null;

      const reconcile = () => {
        if (disposed) return;
        const nextClient = channel.getClient();
        if (nextClient === activeClient) return;
        releaseStore?.();
        releaseStore = null;
        activeClient = nextClient;
        if (!nextClient) return;
        const store = nextClient.agentQueue(agentId);
        releaseStore = store.subscribe(() => {
          if (disposed || activeClient !== nextClient) return;
          lastSnapshot = store.getSnapshot();
          listener();
        });
        const next = store.getSnapshot();
        if (next !== lastSnapshot) {
          lastSnapshot = next;
          listener();
        }
      };

      const releaseChannel = channel.subscribe(reconcile);
      const stop = () => {
        if (disposed) return;
        disposed = true;
        signal.removeEventListener("abort", stop);
        releaseChannel();
        releaseStore?.();
        releaseStore = null;
        activeClient = null;
      };
      signal.addEventListener("abort", stop, { once: true });
      reconcile();
      return stop;
    },
  };
}

/**
 * Creates a server-anchored `PaseoApi` whose calls resolve `channel.getClient()` at call time
 * and whose subscriptions survive `C1 -> null -> C2` and `C1 -> C2` client swaps.
 */
export function createServerPaseoApi(input: {
  channel: ServerChannel;
  signal: AbortSignal;
  requireOnline?: boolean;
  onDispose?: () => void;
}): PaseoApi {
  const { channel, requireOnline = false } = input;
  const lifetime = new AbortController();

  const resolveClient = (): DaemonClient => {
    if (lifetime.signal.aborted) {
      throw new Error(`Paseo client is released: ${channel.serverId}`);
    }
    const client = channel.getClient();
    if (!client || (requireOnline && !channel.isOnline())) {
      throw new Error(`Paseo host is disconnected: ${channel.serverId}`);
    }
    return client;
  };

  const observeBound = <T>(
    open: (client: DaemonClient, attachmentSignal: AbortSignal) => OwnedSubscription<T>,
    callerSignal?: AbortSignal,
  ): OwnedSubscription<T> => {
    if (lifetime.signal.aborted) {
      throw new Error(`Paseo client is released: ${channel.serverId}`);
    }
    if (requireOnline) resolveClient();
    const linked = linkSignals(lifetime.signal, callerSignal);
    const sub = observeOnServerChannel(channel, open, { signal: linked.signal });
    const release = sub.release;
    sub.release = () => {
      linked.cleanup();
      return release();
    };
    return sub;
  };

  const proxy = new Proxy({} as DaemonClient, {
    get(_target, key) {
      if (key === "then" || typeof key === "symbol") return undefined;
      if (key === "supportsDrain") {
        return lifetime.signal.aborted ? false : (channel.getClient()?.supportsDrain ?? false);
      }
      if (key === "getLastServerInfoMessage") {
        return () =>
          lifetime.signal.aborted
            ? null
            : (channel.getClient()?.getLastServerInfoMessage?.() ?? null);
      }
      if (key === "observeEvents") {
        return (
          events: Parameters<DaemonClient["observeEvents"]>[0],
          options?: Parameters<DaemonClient["observeEvents"]>[1],
        ) =>
          observeBound(
            (client, attachmentSignal) =>
              client.observeEvents(events, { ...options, signal: attachmentSignal }),
            options?.signal,
          );
      }
      if (key === "observeWorkspaces") {
        return (options?: Parameters<DaemonClient["observeWorkspaces"]>[0]) =>
          observeBound(
            (client, attachmentSignal) =>
              client.observeWorkspaces({ ...options, signal: attachmentSignal }),
            options?.signal,
          );
      }
      if (key === "observeAgents") {
        return (options?: Parameters<DaemonClient["observeAgents"]>[0]) =>
          observeBound(
            (client, attachmentSignal) =>
              client.observeAgents({ ...options, signal: attachmentSignal }),
            options?.signal,
          );
      }
      if (key === "observeHosts") {
        return () => observeBound((client) => client.observeHosts());
      }
      if (key === "observeAgentBackgroundWork") {
        return (options?: Parameters<DaemonClient["observeAgentBackgroundWork"]>[0]) =>
          observeBound(
            (client, attachmentSignal) =>
              client.observeAgentBackgroundWork({ ...options, signal: attachmentSignal }),
            options?.signal,
          );
      }
      if (key === "subscribeAgentTimeline") {
        return (agentId: string, handler: AgentTimelineHandler) => {
          if (lifetime.signal.aborted) {
            throw new Error(`Paseo client is released: ${channel.serverId}`);
          }
          if (requireOnline) resolveClient();
          return subscribeAgentTimelineOnServerChannel(channel, agentId, handler, lifetime.signal);
        };
      }
      if (key === "agentQueue") {
        return (agentId: string) => {
          if (lifetime.signal.aborted) {
            throw new Error(`Paseo client is released: ${channel.serverId}`);
          }
          if (requireOnline) resolveClient();
          return createServerAgentQueueStore(channel, agentId, lifetime.signal);
        };
      }

      return (...args: unknown[]) => {
        const client = resolveClient();
        const value: unknown = Reflect.get(client, key, client);
        if (typeof value !== "function") return value;
        return Reflect.apply(value, client, args);
      };
    },
  });

  const api = createPaseoApi(proxy, { signal: lifetime.signal });
  const originalDispose = api.dispose;

  const dispose = (): Promise<void> => {
    input.onDispose?.();
    input.signal.removeEventListener("abort", onParentAbort);
    const result = originalDispose();
    lifetime.abort();
    return result;
  };

  const onParentAbort = () => {
    void dispose().catch((error) => console.error("Server Paseo API cleanup failed", error));
  };

  if (input.signal.aborted) {
    onParentAbort();
  } else {
    input.signal.addEventListener("abort", onParentAbort, { once: true });
  }

  api.dispose = dispose;
  return api;
}

/** Creates a server-anchored plugin RPC invoker resolving `channel.getClient()` at call time. */
export function createServerPluginInvoke(input: {
  channel: Pick<ServerChannel, "serverId" | "getClient">;
  pluginId: string;
  lifetime: AbortSignal;
}): (method: string, rpcInput: unknown) => Promise<unknown> {
  const { channel, pluginId, lifetime } = input;
  return async (method, rpcInput) => {
    if (lifetime.aborted) {
      throw new Error("Plugin has stopped");
    }
    const client = channel.getClient();
    if (!client) {
      throw new Error(`Paseo host is disconnected: ${channel.serverId}`);
    }
    return client.invokePluginRpc(pluginId, method, rpcInput);
  };
}
