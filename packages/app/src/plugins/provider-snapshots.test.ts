import type { SubscriptionObserver } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { compactProviderSnapshot } from "@getpaseo/protocol/provider-snapshot-codec";
import { providerSnapshotCache } from "@/data/provider-snapshot-cache";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostServerChannel, createServerPaseoApi } from "./server-channel";

type Observer = SubscriptionObserver<{ requestId: string; subscriptionId: string }>;
type Snapshot = Awaited<ReturnType<DaemonClient["getProvidersSnapshot"]>>;

const GENERATED_AT = "2026-12-23T08:00:00.000Z";

function catalog(status: "loading" | "ready", model?: string): ProviderSnapshotEntry[] {
  return [
    {
      provider: "codex",
      enabled: true,
      status,
      ...(model ? { models: [{ provider: "codex", id: model, label: model }] } : {}),
    },
  ];
}

/** Answers the way the app's `providerSnapshots: "wire"` connection does: nothing is decoded. */
function wireHost(serverId: string) {
  const observers = new Set<Observer>();
  let current = { entries: catalog("loading"), hash: `${serverId}-loading` };
  const requested = Promise.withResolvers<void>();
  let hold: Promise<void> | null = null;
  const envelope = () => ({ entries: [], snapshotHash: current.hash, generatedAt: GENERATED_AT });
  const client = {
    getProvidersSnapshot: async (): Promise<Snapshot> => {
      requested.resolve();
      const payload = {
        ...envelope(),
        compactSnapshot: compactProviderSnapshot(current.entries),
        requestId: "request",
      };
      await hold;
      return payload;
    },
    observeEvents: (events, options) => ({
      subscriptionId: "events",
      ready: Promise.resolve({ requestId: "events", subscriptionId: "events" }),
      closed: new Promise<void>(() => {}),
      subscribe: (observer) => {
        const { signal } = options ?? {};
        if (signal?.aborted || !events.includes("providers_snapshot_update")) return () => {};
        observers.add(observer);
        const remove = () => {
          observers.delete(observer);
        };
        signal?.addEventListener("abort", remove, { once: true });
        return () => {
          signal?.removeEventListener("abort", remove);
          remove();
        };
      },
      release: async () => {},
    }),
  } satisfies Pick<DaemonClient, "getProvidersSnapshot" | "observeEvents">;
  const announce = (extra: { cwd?: string } = {}) => {
    const message: SessionOutboundMessage = {
      type: "providers_snapshot_update",
      payload: { ...envelope(), ...extra },
    };
    for (const observer of observers) observer.update(message);
  };
  return {
    client,
    announce,
    requested: requested.promise,
    set(entries: ProviderSnapshotEntry[], hash: string) {
      current = { entries, hash: `${serverId}-${hash}` };
    },
    holdBodies(until: Promise<void> | null) {
      hold = until;
    },
  };
}

// The fake transport and test storage resolve through promises within one event loop turn.
const drainResponses = () => new Promise<void>((resolve) => setImmediate(resolve));

const lifetimes: AbortController[] = [];
afterEach(() => {
  for (const lifetime of lifetimes.splice(0)) lifetime.abort();
});

function connect(serverId: string) {
  const host = wireHost(serverId);
  let current = host;
  const listeners = new Set<() => void>();
  function replaceClient() {
    current = wireHost(serverId);
    for (const listener of listeners) listener();
    return current;
  }
  const lifetime = new AbortController();
  lifetimes.push(lifetime);
  const channel = createHostServerChannel(
    {
      getHosts: () => [{ serverId }],
      getSnapshot: () => ({
        connectionStatus: "online",
        client: current.client as unknown as DaemonClient,
      }),
      subscribeAll: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      subscribeHostList: () => () => {},
    },
    serverId,
  );
  return { host, replaceClient, paseo: createServerPaseoApi({ channel, signal: lifetime.signal }) };
}

const modelIds = (entries: ProviderSnapshotEntry[]) =>
  entries.flatMap((entry) => (entry.models ?? []).map((model) => model.id));

describe("provider snapshots for plugins on the app's connection", () => {
  it("are read decoded", async () => {
    const { host, paseo } = connect("read");
    host.set(catalog("ready", "astra"), "ready");
    expect(modelIds((await paseo.providers.snapshot()).entries)).toEqual(["astra"]);
  });

  it("reads and follows the replacement client without resubscribing", async () => {
    const { host, paseo, replaceClient } = connect("reconnect");
    const updates: string[][] = [];
    paseo.providers.subscribe(({ entries }) => updates.push(modelIds(entries)));
    const next = replaceClient();
    next.set(catalog("ready", "astra"), "ready");
    expect(modelIds((await paseo.providers.snapshot()).entries)).toEqual(["astra"]);
    host.announce();
    next.set(catalog("ready", "borealis"), "changed");
    next.announce();
    await vi.waitFor(() => expect(updates).toEqual([["borealis"]]));
  });

  it("are waited for until discovery has finished", async () => {
    const { host, paseo } = connect("wait");
    let settled = false;
    const waiting = paseo.providers.waitForReady().then((snapshot) => {
      settled = true;
      return snapshot;
    });
    await host.requested;
    await drainResponses();
    expect(settled).toBe(false);
    host.set(catalog("ready", "astra"), "ready");
    host.announce();
    expect(modelIds((await waiting).entries)).toEqual(["astra"]);
  });

  it("arrive decoded when only their hash is announced", async () => {
    const { host, paseo } = connect("push");
    const updates: { cwd?: string; models: string[] }[] = [];
    paseo.providers.subscribe(({ cwd, entries }) =>
      updates.push({ cwd, models: modelIds(entries) }),
    );
    host.set(catalog("ready", "astra"), "ready");
    host.announce({ cwd: "/repo" });
    await vi.waitFor(() => expect(updates).toEqual([{ cwd: "/repo", models: ["astra"] }]));
  });

  it("keeps the identity of a newer body returned for an old announcement", async () => {
    const { host, paseo } = connect("advanced");
    const updates: unknown[] = [];
    paseo.providers.subscribe((update) => updates.push(update));
    host.announce();
    host.set(catalog("ready", "astra"), "ready");
    await vi.waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]).toMatchObject({
      snapshotHash: "advanced-ready",
      entries: catalog("ready", "astra"),
    });
  });

  it("skip an update a newer one has replaced", async () => {
    const { host, paseo } = connect("newer");
    const updates: string[][] = [];
    paseo.providers.subscribe(({ entries }) => updates.push(modelIds(entries)));
    const body = Promise.withResolvers<void>();
    host.holdBodies(body.promise);
    host.set(catalog("ready", "astra"), "first");
    host.announce();
    await host.requested;
    host.holdBodies(null);
    host.set(catalog("ready", "borealis"), "second");
    host.announce();
    await drainResponses();
    body.resolve();
    await vi.waitFor(() => expect(updates).toEqual([["borealis"]]));
    await drainResponses();
    expect(updates).toEqual([["borealis"]]);
    expect((await providerSnapshotCache.read("newer", null))?.hash).toBe("newer-second");
  });

  it("stop arriving after unsubscribing", async () => {
    const { host, paseo } = connect("stop");
    const updates: unknown[] = [];
    const body = Promise.withResolvers<void>();
    host.holdBodies(body.promise);
    const unsubscribe = paseo.providers.subscribe((update) => updates.push(update));
    host.set(catalog("ready", "astra"), "ready");
    host.announce();
    await host.requested;
    unsubscribe();
    body.resolve();
    await drainResponses();
    expect(await providerSnapshotCache.read("stop", null)).toBeNull();
    expect(updates).toEqual([]);
  });
});
