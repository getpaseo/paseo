import type { PaseoAgentBackgroundWorkItem } from "@getpaseo/client";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { createBackgroundWorkModel } from "./model";

interface BackgroundWorkClient {
  getLastServerInfoMessage(): {
    features?: { agentBackgroundWork?: boolean; agentBackgroundWorkStop?: boolean } | null;
  } | null;
  stopAgentBackgroundWork(agentId: string, item: PaseoAgentBackgroundWorkItem): Promise<void>;
  listAgentBackgroundWork(agentId: string): Promise<PaseoAgentBackgroundWorkItem[]>;
  observeAgentBackgroundWork(): {
    subscribe(observer: {
      snapshot(): void;
      update(message: SessionOutboundMessage): void;
      error(error: unknown): void;
    }): () => void;
    release(): Promise<void>;
  };
}

type Feed = ReturnType<BackgroundWorkClient["observeAgentBackgroundWork"]>;
type Reader = Parameters<Feed["subscribe"]>[0];
const feeds = new WeakMap<BackgroundWorkClient, ReturnType<typeof openFeed>>();

// The client replays buffered updates to every new observer. Subscribe once so the next
// agent starts from a fresh list and only events received after it joins can supersede it.
function openFeed(client: BackgroundWorkClient) {
  const feed = client.observeAgentBackgroundWork();
  const readers = new Set<Reader>();
  let ready = false;
  const unsubscribe = feed.subscribe({
    snapshot() {
      ready = true;
      for (const reader of readers) reader.snapshot();
    },
    update(message) {
      for (const reader of readers) reader.update(message);
    },
    error(error) {
      close();
      for (const reader of readers) reader.error(error);
    },
  });
  function close() {
    if (feeds.get(client) !== subscribe) return;
    feeds.delete(client);
    unsubscribe();
    void feed
      .release()
      .catch((error: unknown) =>
        console.error("Background work subscription cleanup failed", error),
      );
  }
  function subscribe(reader: Reader) {
    readers.add(reader);
    if (ready) reader.snapshot();
    return () => {
      readers.delete(reader);
      if (readers.size) return;
      // React detaches the old chat before attaching its replacement.
      queueMicrotask(() => {
        if (!readers.size) close();
      });
    };
  }
  feeds.set(client, subscribe);
  return subscribe;
}

interface BackgroundWorkHost {
  getClient(): BackgroundWorkClient | null;
  subscribe(listener: () => void): () => void;
}

function hostFor(serverId: string): BackgroundWorkHost {
  const host = getHostRuntimeStore();
  return {
    getClient: () => host.getSnapshot(serverId)?.client ?? null,
    subscribe: (listener) => host.subscribe(serverId, listener),
  };
}

export function createHostBackgroundWorkModel(
  serverId: string,
  agentId: string,
  host: BackgroundWorkHost = hostFor(serverId),
) {
  let client: BackgroundWorkClient | null = null;
  const controls = (items: PaseoAgentBackgroundWorkItem[]) => {
    // COMPAT(agentBackgroundWorkStop): added after v0.15.0, remove after 2027-05-03.
    if (client?.getLastServerInfoMessage()?.features?.agentBackgroundWorkStop === true)
      return items;
    return items.map(({ canStop: _canStop, stopToken: _stopToken, ...item }) => item);
  };
  return createBackgroundWorkModel({
    stop: (item) => {
      if (!client) return Promise.reject(new Error("Host disconnected"));
      return client.stopAgentBackgroundWork(agentId, item);
    },
    list: () => {
      if (!client) return Promise.reject(new Error("Host disconnected"));
      return client.listAgentBackgroundWork(agentId).then(controls);
    },
    observe: ({ snapshot, update, disconnected, failed }) => {
      let release: (() => void) | undefined;
      const sync = () => {
        const candidate = host.getClient();
        // The runtime keeps the client across reconnects, but clears server info until handshake.
        const next = candidate?.getLastServerInfoMessage() ? candidate : null;
        if (next === client) return;
        const previousRelease = release;
        client = next;
        release = undefined;
        disconnected();
        previousRelease?.();
        if (!client) return;
        // COMPAT(agentBackgroundWork): added after v0.11.0-beta.5, remove gate after 2027-04-06.
        if (client.getLastServerInfoMessage()?.features?.agentBackgroundWork !== true) {
          failed();
          return;
        }
        const subscribe = feeds.get(client) ?? openFeed(client);
        release = subscribe({
          snapshot,
          update: (message) => {
            if (
              message.type === "agent.background_work.update" &&
              message.payload.agentId === agentId
            )
              update(controls(message.payload.items));
          },
          error: failed,
        });
      };
      const unsubscribe = host.subscribe(sync);
      sync();
      return () => {
        unsubscribe();
        client = null;
        release?.();
      };
    },
  });
}
