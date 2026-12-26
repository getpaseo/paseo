import appPackage from "../../package.json";
import { afterEach, expect, it } from "vitest";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { HostRuntimeSnapshot } from "@/runtime/host-runtime";
import type { DaemonServerInfo } from "@/stores/session-store";
import { createPluginAudioOutput } from "./audio-output";
import { startPluginCatalogSync } from "./catalog-sync";
import { createPluginClientRuntime } from "./client-runtime";
import { getPluginClientApi } from "./client-state/api";
import { PluginExecutionApprovals } from "./execution-approval/store";
import { createPluginHosts } from "./hosts";
import { PluginRegistry } from "./registry";
import { catalogFixture } from "./catalog-fixture";
import { releasable } from "@/test/releasable";

type Catalog = Awaited<ReturnType<DaemonClient["getPluginCatalog"]>>;
type Observation = ReturnType<DaemonClient["observeEvents"]>;
type Observer = Parameters<Observation["subscribe"]>[0];

function memoryStorage(initial?: Record<string, Record<string, "approved" | "declined">>) {
  const values = new Map<string, string>();
  if (initial) {
    values.set("@paseo:plugin-execution-approvals", JSON.stringify(initial));
  }
  return {
    async getItem(key: string) {
      return values.get(key) ?? null;
    },
    async setItem(key: string, value: string) {
      values.set(key, value);
    },
    async removeItem(key: string) {
      values.delete(key);
    },
  };
}

class FakeDaemonClient extends DaemonClient {
  catalog: Catalog = [];
  fetches = 0;
  observations = 0;
  releases = 0;
  activeObservations = 0;
  rpcCalls: Array<{ pluginId: string; method: string; input: unknown }> = [];
  configGets = 0;
  private readonly observers = new Set<Observer>();

  constructor(readonly name: string) {
    super({ url: "ws://unused.test", clientId: `catalog-sync-${name}` });
  }

  override async getPluginCatalog(): Promise<Catalog> {
    this.fetches += 1;
    return this.catalog;
  }

  override async invokePluginRpc(pluginId: string, method: string, input: unknown) {
    this.rpcCalls.push({ pluginId, method, input });
    return { from: this.name };
  }

  override async getDaemonConfig(): ReturnType<DaemonClient["getDaemonConfig"]> {
    this.configGets += 1;
    return {
      requestId: `cfg-${this.name}`,
      config: { pluginsEnabled: true } as Awaited<
        ReturnType<DaemonClient["getDaemonConfig"]>
      >["config"],
    };
  }

  emitUpdate(message: Parameters<Observer["update"]>[0]): void {
    for (const observer of this.observers) observer.update(message);
  }

  override observeEvents(): Observation {
    this.observations += 1;
    this.activeObservations += 1;
    const snapshot = {
      requestId: `req-${this.observations}`,
      subscriptionId: `sub-${this.observations}`,
    };
    const subscribers = new Set<Observer>();
    return {
      subscriptionId: snapshot.subscriptionId,
      ready: Promise.resolve(snapshot),
      subscribe: (observer) => {
        subscribers.add(observer);
        this.observers.add(observer);
        observer.snapshot(snapshot);
        return () => {
          subscribers.delete(observer);
          this.observers.delete(observer);
        };
      },
      ...releasable(() => {
        this.releases += 1;
        this.activeObservations -= 1;
        for (const observer of subscribers) this.observers.delete(observer);
        subscribers.clear();
      }),
    };
  }
}

class FakeHostStore {
  private hostList: Array<{ serverId: string; label: string }> = [];
  private clients = new Map<string, DaemonClient | null>();
  private snapshots = new Map<string, HostRuntimeSnapshot | null>();
  private hostListListeners = new Set<() => void>();
  private allListeners = new Set<() => void>();

  getHosts = (): readonly { serverId: string; label: string }[] => this.hostList;

  subscribeHostList = (listener: () => void): (() => void) => {
    this.hostListListeners.add(listener);
    return () => this.hostListListeners.delete(listener);
  };

  subscribeAll = (listener: () => void): (() => void) => {
    this.allListeners.add(listener);
    return () => this.allListeners.delete(listener);
  };

  getClient = (serverId: string): DaemonClient | null => this.clients.get(serverId) ?? null;

  getSnapshot = (serverId: string): HostRuntimeSnapshot | null =>
    this.snapshots.get(serverId) ?? null;

  setHost(serverId: string, input: { client: DaemonClient | null; connected: boolean }): void {
    const isNew = !this.hostList.some((host) => host.serverId === serverId);
    if (isNew) {
      this.hostList = [...this.hostList, { serverId, label: serverId }];
    }
    this.clients.set(serverId, input.client);
    this.snapshots.set(serverId, {
      serverId,
      activeConnectionId: "conn-1",
      activeConnection: null,
      connectionStatus: input.connected ? "online" : "offline",
      client: input.client,
      lastError: null,
      lastOnlineAt: input.connected ? "2026-01-01T00:00:00.000Z" : null,
      agentDirectoryStatus: "ready",
      agentDirectoryError: null,
      hasEverLoadedAgentDirectory: true,
      hasEverSettledConnection: true,
      probeByConnectionId: new Map(),
      clientGeneration: 1,
      connectionEpoch: 1,
    });
    if (isNew) this.emitHostList();
    this.emitAll();
  }

  removeHost(serverId: string): void {
    this.hostList = this.hostList.filter((host) => host.serverId !== serverId);
    this.clients.delete(serverId);
    this.snapshots.delete(serverId);
    this.emitHostList();
  }

  reconcileServerId(oldServerId: string, newServerId: string): void {
    const client = this.clients.get(oldServerId) ?? null;
    const snapshot = this.snapshots.get(oldServerId) ?? null;
    this.clients.delete(oldServerId);
    this.snapshots.delete(oldServerId);
    this.clients.set(newServerId, client);
    this.snapshots.set(newServerId, snapshot ? { ...snapshot, serverId: newServerId } : null);
    this.hostList = this.hostList.map((host) =>
      host.serverId === oldServerId ? { serverId: newServerId, label: newServerId } : host,
    );
    this.emitHostList();
    this.emitAll();
  }

  emitHostList(): void {
    for (const listener of this.hostListListeners) listener();
  }

  emitAll(): void {
    for (const listener of this.allListeners) listener();
  }
}

class FakeFeatureStore {
  private infos = new Map<string, DaemonServerInfo | null>();
  private listeners = new Set<() => void>();

  get = (serverId: string): DaemonServerInfo | null => this.infos.get(serverId) ?? null;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  setServerInfo(serverId: string, info: DaemonServerInfo | null): void {
    this.infos.set(serverId, info);
    this.emit();
  }

  emit(): void {
    for (const listener of this.listeners) listener();
  }
}

function serverInfo(serverId: string, plugins = true): DaemonServerInfo {
  return {
    serverId,
    hostname: serverId,
    version: appPackage.version,
    features: { plugins },
  };
}

function probeCatalog(id: string): Catalog {
  return [
    catalogFixture({
      id,
      requirements: { paseo: `>=${appPackage.version}` },
      clientBundle: `(function() { return { default: function(plugin) {
        plugin.addTimelineTransformer({
          id: "probe",
          query: { itemType: "tool_call" },
          transform() { return undefined; }
        });
        return function() {};
      } }; })`,
    }),
  ];
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
});

function createHarness(initialApprovals?: Record<string, Record<string, "approved" | "declined">>) {
  const hosts = new FakeHostStore();
  const features = new FakeFeatureStore();
  const audio = createPluginAudioOutput();
  const approvals = new PluginExecutionApprovals(memoryStorage(initialApprovals));
  let evaluations = 0;
  let disposals = 0;
  const removedHosts: string[] = [];
  const clearedPending: string[] = [];
  const catalogChanges: string[] = [];

  const registry = new PluginRegistry({
    localeSource: { getLocale: () => "en", subscribe: () => () => {} },
    version: appPackage.version,
    admitCode: (serverId, pluginId, hash) =>
      approvals.admitCode(serverId, pluginId, hash) === "approved",
    createRuntime(installation) {
      evaluations += 1;
      return {
        hosts: createPluginHosts(hosts, installation.lifetime.signal),
        paseo: getPluginClientApi(installation).paseo,
        i18n: installation.i18n,
        rpc: async () => {
          throw new Error("Unexpected runtime RPC");
        },
        openSettings() {},
        openScreen() {},
        openSurface() {},
        composers: () => [],
        async playAudio() {},
        async recordAudio() {},
        workspaceLayout: () => {
          throw new Error("Layouts are not used here");
        },
        openPanel() {},
        addComposerPill: () => ({ update() {}, remove() {} }),
        addHeaderButton: () => ({ update() {}, remove() {} }),
        subscribe: () => {
          throw new Error("Subscriptions are not used here");
        },
      };
    },
  });

  const originalRemoveHost = registry.removeHost.bind(registry);
  registry.removeHost = (serverId: string) => {
    removedHosts.push(serverId);
    for (const plugin of registry.getSnapshot()) {
      if (plugin.serverId === serverId) disposals += 1;
    }
    originalRemoveHost(serverId);
  };

  const originalClearHostPending = approvals.clearHostPending.bind(approvals);
  approvals.clearHostPending = (serverId: string) => {
    clearedPending.push(serverId);
    originalClearHostPending(serverId);
  };

  function start() {
    const stop = startPluginCatalogSync({
      hosts,
      features,
      audio,
      registry,
      approvals,
      onCatalogChanged: (serverId) => catalogChanges.push(serverId),
    });
    cleanups.push(stop);
    return stop;
  }

  cleanups.push(() => {
    originalRemoveHost("host-a");
    originalRemoveHost("host-b");
    originalRemoveHost("host-new");
  });

  return {
    hosts,
    features,
    audio,
    approvals,
    registry,
    start,
    evaluations: () => evaluations,
    disposals: () => disposals,
    removedHosts,
    clearedPending,
    catalogChanges,
  };
}

it("starts one sync for a host with client and ignores repeated notifications with unchanged inputs", async () => {
  const h = createHarness({ "host-a": { alpha: "approved" } });
  const client = new FakeDaemonClient("a");
  client.catalog = probeCatalog("alpha");
  h.hosts.setHost("host-a", { client, connected: true });
  h.features.setServerInfo("host-a", serverInfo("host-a", true));

  h.start();
  await expect.poll(() => h.registry.getSnapshot().map((item) => item.id)).toEqual(["alpha"]);
  expect(client.observations).toBe(1);
  expect(client.fetches).toBe(1);

  // Streaming session updates and redundant host notifications must not restart sync or release observations.
  h.features.emit();
  h.features.emit();
  h.hosts.emitAll();
  h.hosts.emitHostList();
  // Even a new serverInfo object with identical plugin feature flags leaves sync intact.
  h.features.setServerInfo("host-a", serverInfo("host-a", true));

  expect(client.observations).toBe(1);
  expect(client.releases).toBe(0);
  expect(client.fetches).toBe(1);
  expect(h.evaluations()).toBe(1);
  expect(h.removedHosts).toEqual([]);
});

it("synchronously removes the host, clears pending approvals, and releases observation when the host leaves the list", async () => {
  const h = createHarness();
  const client = new FakeDaemonClient("a");
  client.catalog = probeCatalog("pending-plugin");
  h.hosts.setHost("host-a", { client, connected: true });
  h.features.setServerInfo("host-a", serverInfo("host-a", true));

  h.start();
  await expect.poll(() => h.approvals.getQueueState().current?.pluginId).toBe("pending-plugin");
  expect(client.activeObservations).toBe(1);

  h.clearedPending.length = 0;
  h.removedHosts.length = 0;

  h.hosts.removeHost("host-a");

  // Synchronous teardown in the same tick — zero timers.
  expect(h.removedHosts).toEqual(["host-a"]);
  expect(h.clearedPending).toContain("host-a");
  expect(h.approvals.getQueueState().current).toBeNull();
  expect(h.registry.getSnapshot()).toEqual([]);
  await expect.poll(() => client.activeObservations).toBe(0);
});

it("preserves unchanged installations across C1 -> C2 make-before-break client swap", async () => {
  const h = createHarness({ "host-a": { alpha: "approved" } });
  const firstClient = new FakeDaemonClient("first");
  firstClient.catalog = probeCatalog("alpha");
  const secondClient = new FakeDaemonClient("second");
  secondClient.catalog = probeCatalog("alpha");

  h.hosts.setHost("host-a", { client: firstClient, connected: true });
  h.features.setServerInfo("host-a", serverInfo("host-a", true));
  h.start();

  await expect.poll(() => h.registry.getSnapshot().length).toBe(1);
  const firstInstallation = h.registry.getSnapshot()[0]!;
  firstInstallation.queryClient.setQueryData(["probe"], "kept");
  expect(h.registry.getCatalogStatus("host-a")).toBe("ready");

  const statusChanges: string[] = [];
  const unsubStatus = h.registry.subscribe(() => {
    statusChanges.push(h.registry.getCatalogStatus("host-a"));
  });

  h.hosts.setHost("host-a", { client: secondClient, connected: true });

  expect(h.removedHosts).toEqual([]);
  expect(h.clearedPending).toEqual([]);
  await expect.poll(() => firstClient.releases).toBe(1);
  await expect.poll(() => secondClient.fetches).toBe(1);
  unsubStatus();

  expect(h.registry.getSnapshot()).toEqual([firstInstallation]);
  expect(firstInstallation.lifetime.signal.aborted).toBe(false);
  expect(firstInstallation.queryClient.getQueryData(["probe"])).toBe("kept");
  expect(h.evaluations()).toBe(1);
  expect(h.disposals()).toBe(0);
  expect(h.removedHosts).toEqual([]);
  expect(h.clearedPending).toEqual([]);
  expect(h.registry.getCatalogStatus("host-a")).toBe("ready");
  expect(statusChanges).not.toContain("loading");

  // RPCs and Paseo calls route transparently to C2.
  await expect(firstInstallation.invoke("ping", { ok: true })).resolves.toEqual({ from: "second" });
  await expect(firstInstallation.paseo.config.get()).resolves.toMatchObject({
    requestId: "cfg-second",
  });
});

it("preserves installations, catalogStatus, and pending approvals across C1 -> null -> C2 failover", async () => {
  const h = createHarness({ "host-a": { alpha: "approved" } });
  const firstClient = new FakeDaemonClient("first");
  firstClient.catalog = [...probeCatalog("alpha"), ...probeCatalog("pending-beta")];
  const secondClient = new FakeDaemonClient("second");
  secondClient.catalog = [...probeCatalog("alpha"), ...probeCatalog("pending-beta")];

  h.hosts.setHost("host-a", { client: firstClient, connected: true });
  h.features.setServerInfo("host-a", serverInfo("host-a", true));
  h.start();

  await expect.poll(() => h.registry.getSnapshot().map((item) => item.id)).toEqual(["alpha"]);
  await expect.poll(() => h.approvals.getQueueState().current?.pluginId).toBe("pending-beta");
  const installation = h.registry.getSnapshot()[0]!;
  installation.queryClient.setQueryData(["state"], 42);
  expect(h.registry.getCatalogStatus("host-a")).toBe("ready");
  h.clearedPending.length = 0;

  // Failover step 1: client drops to null.
  h.hosts.setHost("host-a", { client: null, connected: false });

  expect(h.removedHosts).toEqual([]);
  expect(h.clearedPending).toEqual([]);
  expect(h.disposals()).toBe(0);
  expect(h.registry.getSnapshot()).toEqual([installation]);
  expect(h.registry.getCatalogStatus("host-a")).toBe("ready");
  expect(installation.lifetime.signal.aborted).toBe(false);
  expect(h.approvals.getQueueState().current?.pluginId).toBe("pending-beta");
  await expect.poll(() => firstClient.releases).toBe(1);

  // Calls while disconnected reject cleanly without tearing down the plugin.
  await expect(installation.invoke("ping", {})).rejects.toThrow("disconnected");
  expect(() => installation.paseo.config.get()).toThrow("disconnected");

  // Failover step 2: C2 connects.
  h.hosts.setHost("host-a", { client: secondClient, connected: true });

  await expect.poll(() => secondClient.fetches).toBe(1);
  expect(h.evaluations()).toBe(1);
  expect(h.disposals()).toBe(0);
  expect(h.removedHosts).toEqual([]);
  expect(h.clearedPending).toEqual([]);
  expect(h.registry.getSnapshot()).toEqual([installation]);
  expect(h.registry.getCatalogStatus("host-a")).toBe("ready");
  expect(installation.queryClient.getQueryData(["state"])).toBe(42);

  // Calls now hit C2 and new catalog updates on C2 are observed.
  await expect(installation.invoke("ping", {})).resolves.toEqual({ from: "second" });
  await expect(installation.paseo.config.get()).resolves.toMatchObject({
    requestId: "cfg-second",
  });
  secondClient.catalog = [];
  secondClient.emitUpdate({
    type: "status",
    payload: { status: "plugin_catalog_changed", pluginId: "alpha" },
  });
  await expect.poll(() => h.registry.getSnapshot()).toEqual([]);
});

it("removes the host and clears pending approvals synchronously when removed while client is null", async () => {
  const h = createHarness({ "host-a": { alpha: "approved" } });
  const client = new FakeDaemonClient("a");
  client.catalog = [...probeCatalog("alpha"), ...probeCatalog("pending-beta")];

  h.hosts.setHost("host-a", { client, connected: true });
  h.features.setServerInfo("host-a", serverInfo("host-a", true));
  h.start();

  await expect.poll(() => h.registry.getSnapshot().map((item) => item.id)).toEqual(["alpha"]);
  await expect.poll(() => h.approvals.getQueueState().current?.pluginId).toBe("pending-beta");

  h.hosts.setHost("host-a", { client: null, connected: false });
  expect(h.registry.getSnapshot()).toHaveLength(1);
  h.clearedPending.length = 0;
  h.removedHosts.length = 0;

  h.hosts.removeHost("host-a");

  expect(h.removedHosts).toEqual(["host-a"]);
  expect(h.clearedPending).toContain("host-a");
  expect(h.registry.getSnapshot()).toEqual([]);
  expect(h.approvals.getQueueState().current).toBeNull();
});

it("removes the host and clears pending approvals synchronously when features.plugins becomes false", async () => {
  const h = createHarness({ "host-a": { alpha: "approved" } });
  const client = new FakeDaemonClient("a");
  client.catalog = [...probeCatalog("alpha"), ...probeCatalog("pending-beta")];

  h.hosts.setHost("host-a", { client, connected: true });
  h.features.setServerInfo("host-a", serverInfo("host-a", true));
  h.start();

  await expect.poll(() => h.registry.getSnapshot().map((item) => item.id)).toEqual(["alpha"]);
  await expect.poll(() => h.approvals.getQueueState().current?.pluginId).toBe("pending-beta");
  h.clearedPending.length = 0;
  h.removedHosts.length = 0;

  h.features.setServerInfo("host-a", serverInfo("host-a", false));

  expect(h.removedHosts).toEqual(["host-a"]);
  expect(h.clearedPending).toContain("host-a");
  expect(h.registry.getSnapshot()).toEqual([]);
  expect(h.registry.getCatalogStatus("host-a")).toBe("ready");
  expect(h.approvals.getQueueState().current).toBeNull();
});

it("enforces local approval revocation immediately while client is null", async () => {
  const h = createHarness({ "host-a": { alpha: "approved" } });
  const client = new FakeDaemonClient("a");
  client.catalog = probeCatalog("alpha");

  h.hosts.setHost("host-a", { client, connected: true });
  h.features.setServerInfo("host-a", serverInfo("host-a", true));
  h.start();

  await expect.poll(() => h.registry.getSnapshot().map((item) => item.id)).toEqual(["alpha"]);

  h.hosts.setHost("host-a", { client: null, connected: false });
  expect(h.registry.getSnapshot()).toHaveLength(1);

  h.approvals.setDecision("host-a", "alpha", "declined");
  expect(h.registry.getSnapshot()).toEqual([]);
  expect(h.removedHosts).toEqual([]);
});

it("keeps installations across connected true -> false -> true transitions", async () => {
  const h = createHarness({ "host-a": { alpha: "approved" } });
  const client = new FakeDaemonClient("a");
  client.catalog = probeCatalog("alpha");

  h.hosts.setHost("host-a", { client, connected: true });
  h.features.setServerInfo("host-a", serverInfo("host-a", true));
  h.start();

  await expect.poll(() => h.registry.getSnapshot().length).toBe(1);
  const installation = h.registry.getSnapshot()[0];

  h.hosts.setHost("host-a", { client, connected: false });
  expect(h.removedHosts).toEqual([]);
  expect(h.registry.getSnapshot()).toEqual([installation]);
  expect(installation.lifetime.signal.aborted).toBe(false);

  h.hosts.setHost("host-a", { client, connected: true });
  await expect.poll(() => client.fetches).toBe(2);
  expect(h.registry.getSnapshot()).toEqual([installation]);
  expect(h.evaluations()).toBe(1);
  expect(h.disposals()).toBe(0);
});

it("removes the old ID and starts the new ID when reconcileServerId re-keys a host", async () => {
  const h = createHarness({
    "host-a": { alpha: "approved" },
    "host-new": { alpha: "approved" },
  });
  const client = new FakeDaemonClient("a");
  client.catalog = probeCatalog("alpha");

  h.hosts.setHost("host-a", { client, connected: true });
  h.features.setServerInfo("host-a", serverInfo("host-a", true));
  h.start();

  await expect
    .poll(() => h.registry.getSnapshot().map((item) => item.serverId))
    .toEqual(["host-a"]);

  h.features.setServerInfo("host-new", serverInfo("host-new", true));
  h.hosts.reconcileServerId("host-a", "host-new");

  expect(h.removedHosts).toEqual(["host-a"]);
  await expect
    .poll(() => h.registry.getSnapshot().map((item) => item.serverId))
    .toEqual(["host-new"]);
  expect(client.fetches).toBe(2);
});

it("operates two hosts independently", async () => {
  const h = createHarness({
    "host-a": { alpha: "approved" },
    "host-b": { beta: "approved" },
  });
  const clientA = new FakeDaemonClient("a");
  clientA.catalog = probeCatalog("alpha");
  const clientB = new FakeDaemonClient("b");
  clientB.catalog = probeCatalog("beta");

  h.hosts.setHost("host-a", { client: clientA, connected: true });
  h.hosts.setHost("host-b", { client: clientB, connected: true });
  h.features.setServerInfo("host-a", serverInfo("host-a", true));
  h.features.setServerInfo("host-b", serverInfo("host-b", true));
  h.start();

  await expect
    .poll(() => h.registry.getSnapshot().map((item) => `${item.serverId}/${item.id}`))
    .toEqual(["host-a/alpha", "host-b/beta"]);

  h.hosts.removeHost("host-a");

  expect(h.removedHosts).toEqual(["host-a"]);
  expect(h.registry.getSnapshot().map((item) => `${item.serverId}/${item.id}`)).toEqual([
    "host-b/beta",
  ]);
  await expect.poll(() => clientA.activeObservations).toBe(0);
  expect(clientB.activeObservations).toBe(1);
});

it("is idempotent per registry", async () => {
  const h = createHarness({ "host-a": { alpha: "approved" } });
  const client = new FakeDaemonClient("a");
  client.catalog = probeCatalog("alpha");
  h.hosts.setHost("host-a", { client, connected: true });
  h.features.setServerInfo("host-a", serverInfo("host-a", true));

  const stopFirst = h.start();
  const stopSecond = h.start();

  await expect.poll(() => h.registry.getSnapshot().length).toBe(1);
  expect(client.observations).toBe(1);
  expect(client.fetches).toBe(1);

  stopSecond();
  stopFirst();
  await expect.poll(() => client.activeObservations).toBe(0);
});

it("ties plugin recordAudio to the installation's lifetime", async () => {
  const h = createHarness({ "host-a": { "record-probe": "approved" } });
  const client = new FakeDaemonClient("a");
  let runtime: ReturnType<typeof createPluginClientRuntime> | null = null;

  const customRegistry = new PluginRegistry({
    localeSource: { getLocale: () => "en", subscribe: () => () => {} },
    version: appPackage.version,
    admitCode: (serverId, pluginId, hash) =>
      h.approvals.admitCode(serverId, pluginId, hash) === "approved",
    createRuntime(installation, audio) {
      runtime = createPluginClientRuntime(installation, audio);
      return runtime;
    },
  });
  cleanups.push(() => customRegistry.removeHost("host-a"));

  client.catalog = probeCatalog("record-probe");
  h.hosts.setHost("host-a", { client, connected: true });
  h.features.setServerInfo("host-a", serverInfo("host-a", true));
  const stop = startPluginCatalogSync({
    hosts: h.hosts,
    features: h.features,
    audio: h.audio,
    registry: customRegistry,
    approvals: h.approvals,
    onCatalogChanged: () => {},
  });
  cleanups.push(stop);
  await expect.poll(() => customRegistry.getSnapshot().length).toBe(1);

  customRegistry.removeHost("host-a");

  // An unloaded plugin is refused before any microphone or audio engine is touched.
  await expect(
    runtime!.recordAudio(() => undefined, new AbortController().signal),
  ).rejects.toMatchObject({ name: "RecordAudioError", reason: "stopped" });
});

it("forwards plugin playAudio through late-bound audio output across engine swaps", async () => {
  const played: string[] = [];
  const h = createHarness({ "host-a": { "audio-probe": "approved" } });
  const client = new FakeDaemonClient("a");
  let capturedPlayAudio: ((source: { base64: string; mimeType: string }) => Promise<void>) | null =
    null;

  const customRegistry = new PluginRegistry({
    localeSource: { getLocale: () => "en", subscribe: () => () => {} },
    version: appPackage.version,
    admitCode: (serverId, pluginId, hash) =>
      h.approvals.admitCode(serverId, pluginId, hash) === "approved",
    createRuntime(installation, audio) {
      const runtime = createPluginClientRuntime(installation, audio);
      capturedPlayAudio = runtime.playAudio;
      return runtime;
    },
  });
  cleanups.push(() => customRegistry.removeHost("host-a"));

  client.catalog = probeCatalog("audio-probe");
  h.hosts.setHost("host-a", { client, connected: true });
  h.features.setServerInfo("host-a", serverInfo("host-a", true));

  const stop = startPluginCatalogSync({
    hosts: h.hosts,
    features: h.features,
    audio: h.audio,
    registry: customRegistry,
    approvals: h.approvals,
    onCatalogChanged: () => {},
  });
  cleanups.push(stop);

  await expect.poll(() => customRegistry.getSnapshot().length).toBe(1);
  expect(capturedPlayAudio).not.toBeNull();

  const wav = "UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=";
  await expect(capturedPlayAudio!({ base64: wav, mimeType: "audio/wav" })).rejects.toThrow(
    "Audio output is unavailable",
  );

  const detach1 = h.audio.attach({
    async play() {
      played.push("engine-1");
      return 1;
    },
  });
  await capturedPlayAudio!({ base64: wav, mimeType: "audio/wav" });
  detach1();

  const detach2 = h.audio.attach({
    async play() {
      played.push("engine-2");
      return 1;
    },
  });
  await capturedPlayAudio!({ base64: wav, mimeType: "audio/wav" });
  detach2();

  expect(played).toEqual(["engine-1", "engine-2"]);
});
