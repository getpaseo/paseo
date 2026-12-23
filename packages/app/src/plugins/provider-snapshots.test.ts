import type { OwnedSubscription, SubscriptionObserver } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { compactProviderSnapshot } from "@getpaseo/protocol/provider-snapshot-codec";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostServerChannel, createServerPaseoApi } from "./server-channel";

type Observer = SubscriptionObserver<{ subscriptionId: string }>;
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
  let hold: Promise<void> | null = null;
  const envelope = () => ({ entries: [], snapshotHash: current.hash, generatedAt: GENERATED_AT });
  const client = {
    getProvidersSnapshot: vi.fn(async (): Promise<Snapshot> => {
      const payload = {
        ...envelope(),
        compactSnapshot: compactProviderSnapshot(current.entries),
        requestId: "request",
      };
      await hold;
      return payload;
    }),
    observeEvents: (): OwnedSubscription<object> => ({
      subscriptionId: "events",
      ready: Promise.resolve({ subscriptionId: "events" }),
      subscribe: (observer) => {
        observers.add(observer);
        return () => observers.delete(observer);
      },
      release: async () => {},
    }),
  } as unknown as DaemonClient;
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
    set(entries: ProviderSnapshotEntry[], hash: string) {
      current = { entries, hash: `${serverId}-${hash}` };
    },
    holdBodies(until: Promise<void> | null) {
      hold = until;
    },
  };
}

const lifetimes: AbortController[] = [];
afterEach(() => {
  for (const lifetime of lifetimes.splice(0)) lifetime.abort();
});

function connect(serverId: string) {
  const host = wireHost(serverId);
  const lifetime = new AbortController();
  lifetimes.push(lifetime);
  const channel = createHostServerChannel(
    {
      getHosts: () => [{ serverId }],
      getSnapshot: () => ({ connectionStatus: "online", client: host.client }),
      subscribeAll: () => () => {},
      subscribeHostList: () => () => {},
    },
    serverId,
  );
  return { host, paseo: createServerPaseoApi({ channel, signal: lifetime.signal }) };
}

const modelIds = (entries: ProviderSnapshotEntry[]) =>
  entries.flatMap((entry) => (entry.models ?? []).map((model) => model.id));

describe("provider snapshots for plugins on the app's connection", () => {
  it("are read decoded", async () => {
    const { host, paseo } = connect("read");
    host.set(catalog("ready", "astra"), "ready");
    expect(modelIds((await paseo.providers.snapshot()).entries)).toEqual(["astra"]);
  });

  it("are waited for until discovery has finished", async () => {
    const { host, paseo } = connect("wait");
    const settled = vi.fn();
    const waiting = paseo.providers.waitForReady().then((snapshot) => {
      settled();
      return snapshot;
    });
    await vi.waitFor(() => expect(host.client.getProvidersSnapshot).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).not.toHaveBeenCalled();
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

  it("skip an update a newer one has replaced", async () => {
    const { host, paseo } = connect("newer");
    const updates: string[][] = [];
    paseo.providers.subscribe(({ entries }) => updates.push(modelIds(entries)));
    let release = () => {};
    host.holdBodies(new Promise((resolve) => (release = resolve)));
    host.set(catalog("ready", "astra"), "first");
    host.announce();
    await vi.waitFor(() => expect(host.client.getProvidersSnapshot).toHaveBeenCalledTimes(1));
    host.holdBodies(null);
    host.set(catalog("ready", "borealis"), "second");
    host.announce();
    await vi.waitFor(() => expect(updates).toEqual([["borealis"]]));
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(updates).toEqual([["borealis"]]);
  });

  it("stop arriving after unsubscribing", async () => {
    const { host, paseo } = connect("stop");
    const handler = vi.fn();
    const unsubscribe = paseo.providers.subscribe(handler);
    host.set(catalog("ready", "astra"), "ready");
    host.announce();
    unsubscribe();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(handler).not.toHaveBeenCalled();
  });
});
