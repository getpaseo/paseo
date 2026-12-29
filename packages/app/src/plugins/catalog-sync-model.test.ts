import { getPluginClientApi } from "./client-state/api";
import appPackage from "../../package.json";
import { afterEach, expect, it } from "vitest";
import { QueryObserver } from "@tanstack/react-query";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type {
  GetProvidersSnapshotResponseMessage,
  SessionOutboundMessage,
} from "@getpaseo/protocol/messages";
import { compactProviderSnapshot } from "@getpaseo/protocol/provider-snapshot-codec";
import { settingsRpc } from "@getpaseo/plugin";
import { providerSnapshotIcons, replaceProviderSnapshotIcons } from "@/data/provider-icons";
import { syncPluginCatalog } from "./catalog-sync-model";
import { createPluginHosts } from "./hosts";
import { openPluginNotification } from "./notification-open";
import { PluginExecutionApprovals } from "./execution-approval/store";
import { PluginRegistry } from "./registry";
import { catalogFixture } from "./catalog-fixture";
import { pluginSettingsKey } from "./settings/query";
import type { InstalledPlugin } from "./types";
import { releasable } from "@/test/releasable";

const audio = { play: async () => 0 };
const rpc = settingsRpc("preferences");
type Catalog = Awaited<ReturnType<DaemonClient["getPluginCatalog"]>>;
type Observation = ReturnType<DaemonClient["observeEvents"]>;
type Observer = Parameters<Observation["subscribe"]>[0];

class SettingsStore {
  private revision = 1;
  private values = { label: "original" };
  reads = 0;

  read() {
    this.reads++;
    return { status: "ready", revision: String(this.revision), values: this.values } as const;
  }

  write(input: unknown) {
    const write = rpc.write.input.parse(input);
    if (write.revision !== String(this.revision)) {
      return { status: "conflict", error: "Settings changed" } as const;
    }
    const values = write.values;
    if (typeof values !== "object" || values === null || !("label" in values)) {
      throw new Error("Expected settings values");
    }
    if (typeof values.label !== "string") throw new Error("Expected label");
    this.values = { label: values.label };
    this.revision++;
    return { status: "saved", revision: String(this.revision), values: this.values } as const;
  }
}

/** In-memory daemon port; it delivers owned snapshots and stops updates on release. */
class CatalogClient extends DaemonClient {
  catalog = catalog("one");
  installedPlugins: Array<{
    id: string;
    path: string;
    enabled: boolean;
    status: "running" | "disabled" | "failed";
  }> = [];
  fetches = 0;
  listFetches = 0;
  releases = 0;
  events: Parameters<DaemonClient["observeEvents"]>[0] = [];
  private readonly observers = new Set<Observer>();

  constructor(readonly settings = new SettingsStore()) {
    super({ url: "ws://unused.test", clientId: "catalog-sync-test" });
  }

  override async getPluginCatalog(): Promise<Catalog> {
    this.fetches++;
    return this.catalog;
  }

  override async listPlugins() {
    this.listFetches++;
    return this.installedPlugins;
  }

  override observeEvents(events: Parameters<DaemonClient["observeEvents"]>[0]): Observation {
    this.events = events;
    const snapshot = { requestId: "events", subscriptionId: "catalog" };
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
        this.releases++;
        for (const observer of subscribers) this.observers.delete(observer);
        subscribers.clear();
      }),
    };
  }

  override async invokePluginRpc(_pluginId: string, method: string, input: unknown) {
    if (method === rpc.read.name) return this.settings.read();
    if (method === rpc.write.name) return this.settings.write(input);
    throw new Error(`Unexpected RPC: ${method}`);
  }

  update(message: SessionOutboundMessage) {
    for (const observer of this.observers) observer.update(message);
  }

  snapshot() {
    for (const observer of this.observers) {
      observer.snapshot({ requestId: "reconnect", subscriptionId: "catalog" });
    }
  }
}

function catalog(marker: string): Catalog {
  return [
    {
      id: "reports",
      clientBundleHash: marker,
      requirements: { paseo: `>=${appPackage.version}` },
      clientBundle: `(function() { return { default: function(plugin) {
      plugin.addTimelineTransformer({
        id: "report", query: { itemType: "tool_call" },
        transform() { return ${JSON.stringify(marker)} ? { items: [] } : undefined; }
      });
      return function() { plugin.openSettings("cleanup"); };
    } }; })`,
    },
  ];
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
});

function harness() {
  let evaluations = 0;
  let disposals = 0;
  const registry = new PluginRegistry({
    localeSource: { getLocale: () => "en", subscribe: () => () => {} },
    version: appPackage.version,
    admitCode: null,
    createRuntime(installation) {
      evaluations++;
      return {
        hosts: createPluginHosts(
          {
            getHosts: () => [],
            getSnapshot: () => null,
            subscribeAll: () => () => {},
            subscribeHostList: () => () => {},
          },
          installation.lifetime.signal,
        ),
        paseo: getPluginClientApi(installation).paseo,
        i18n: installation.i18n,
        rpc: async () => {
          throw new Error("Unexpected runtime RPC");
        },
        openSettings: () => {
          disposals++;
        },
        openScreen() {},
        openSurface() {},
        composers: () => [],
        async playAudio() {},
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
  const client = new CatalogClient();
  cleanups.push(() => {
    registry.removeHost("host");
    registry.removeHost("other");
  });
  function sync(options: Partial<Parameters<typeof syncPluginCatalog>[0]> = {}) {
    const stop = syncPluginCatalog({
      serverId: "host",
      client,
      audio,
      connected: true,
      supported: true,
      registry,
      ...options,
    });
    cleanups.push(stop);
    return stop;
  }
  function installed(serverId = "host") {
    const plugin = registry.getSnapshot().find((entry) => entry.serverId === serverId);
    if (!plugin) throw new Error(`Missing installation: ${serverId}`);
    return plugin;
  }
  return {
    registry,
    client,
    sync,
    installed,
    evaluations: () => evaluations,
    disposals: () => disposals,
  };
}

async function connected() {
  const h = harness();
  const stop = h.sync();
  await expect.poll(() => h.registry.getSnapshot().length).toBe(1);
  return { ...h, stop };
}

it("keeps a restored plugin screen loading until its catalog arrives", async () => {
  const h = harness();
  expect(h.registry.getCatalogStatus("host")).toBe("loading");
  const pending = Promise.withResolvers<Catalog>();
  class PendingClient extends CatalogClient {
    override getPluginCatalog() {
      this.fetches++;
      return pending.promise;
    }
  }
  const client = new PendingClient();
  h.sync({ client });

  expect(h.registry.getCatalogStatus("host")).toBe("loading");
  expect(h.registry.getSnapshot()).toEqual([]);
  pending.resolve(client.catalog);

  await expect.poll(() => h.registry.getCatalogStatus("host")).toBe("ready");
  expect(h.installed().id).toBe("reports");
  expect(client.fetches).toBe(1);
});

it("settles an empty catalog without leaving missing plugin screens loading", async () => {
  const h = harness();
  h.client.catalog = [];
  const snapshot = h.registry.getSnapshot();
  const statuses: string[] = [];
  cleanups.push(
    h.registry.subscribe(() => {
      statuses.push(h.registry.getCatalogStatus("host"));
    }),
  );
  h.sync();

  await expect.poll(() => h.registry.getCatalogStatus("host")).toBe("ready");
  expect(h.registry.getSnapshot()).toBe(snapshot);
  expect(statuses).toEqual(["loading", "ready"]);
});

it("settles a failed catalog request instead of loading indefinitely", async () => {
  const h = harness();
  class FailingClient extends CatalogClient {
    override async getPluginCatalog(): Promise<Catalog> {
      throw new Error("Catalog request failed");
    }
  }
  h.sync({ client: new FailingClient() });

  await expect.poll(() => h.registry.getCatalogStatus("host")).toBe("error");
  expect(h.registry.getSnapshot()).toEqual([]);
});

it("ignores an old failed request after a new connection loads its catalog", async () => {
  const h = harness();
  const pending = Promise.withResolvers<Catalog>();
  const started = Promise.withResolvers<void>();
  class PendingClient extends CatalogClient {
    override getPluginCatalog() {
      started.resolve();
      return pending.promise;
    }
  }
  const stop = h.sync({ client: new PendingClient() });
  await started.promise;
  stop();
  h.sync();
  await expect.poll(() => h.registry.getCatalogStatus("host")).toBe("ready");
  const plugin = h.installed();

  pending.reject(new Error("Old connection failed"));
  await pending.promise.catch(() => undefined);
  await new Promise<void>((resolve) => setTimeout(resolve, 0));

  expect(h.registry.getCatalogStatus("host")).toBe("ready");
  expect(h.installed()).toBe(plugin);
});

function settingsQuery(plugin: InstalledPlugin) {
  return {
    queryKey: pluginSettingsKey("preferences"),
    queryFn: async () => rpc.read.output.parse(await plugin.invoke(rpc.read.name, {})),
    // The replica policy used by useSettings deliberately disables automatic refetches.
    gcTime: Infinity,
    staleTime: Infinity,
    refetchOnMount: false,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
    retry: false,
  } as const;
}

it("retains installations and timeline transforms while disconnected", async () => {
  const h = await connected();
  const plugin = h.installed();
  const snapshot = h.registry.getSnapshot();
  const transformers = plugin.timelineTransformers;
  h.stop();
  h.sync({ connected: false });
  h.client.update({
    type: "status",
    payload: { status: "plugin_catalog_changed", pluginId: "reports" },
  });
  expect(h.registry.getSnapshot()).toBe(snapshot);
  expect(h.installed().timelineTransformers).toBe(transformers);
  expect(plugin.lifetime.signal.aborted).toBe(false);
  expect(h.disposals()).toBe(0);
  expect(h.client.fetches).toBe(1);
  expect(h.client.events).toEqual([
    "status.plugin_catalog_changed",
    "status.plugin_settings_changed",
  ]);
});

it.each(["mounted", "unmounted"])(
  "refreshes %s settings and revisions after another client saves offline",
  async (surface) => {
    const h = await connected();
    const plugin = h.installed();
    const snapshot = h.registry.getSnapshot();
    const options = settingsQuery(plugin);
    const original = await plugin.queryClient.fetchQuery(options);
    const observer = new QueryObserver(plugin.queryClient, options);
    const unsubscribe = observer.subscribe(() => {});
    cleanups.push(unsubscribe);
    if (surface === "unmounted") unsubscribe();
    plugin.queryClient.setQueryData(["attachment-search"], "retained");
    const otherClient = new CatalogClient();
    h.registry.installCatalog("other", otherClient.catalog, { client: otherClient, audio });
    const otherPlugin = h.installed("other");
    await otherPlugin.queryClient.fetchQuery(settingsQuery(otherPlugin));
    // Another host publishes new presentation snapshots without replacing the owning lifetime.
    const beforeReconnect = h.registry.getSnapshot();
    const retainedInstallation = h.installed();

    h.stop();
    h.sync({ connected: false });
    const clientB = new CatalogClient(h.client.settings);
    expect(
      await clientB.invokePluginRpc("reports", rpc.write.name, {
        revision: original.revision,
        values: { label: "client B" },
      }),
    ).toEqual({ status: "saved", revision: "2", values: { label: "client B" } });
    expect(plugin.queryClient.getQueryData(options.queryKey)).toEqual(original);
    h.sync();

    await expect
      .poll(() => plugin.queryClient.getQueryData(options.queryKey))
      .toEqual({
        status: "ready",
        revision: "2",
        values: { label: "client B" },
      });
    const refreshed = await plugin.queryClient.fetchQuery(options);
    expect(
      await plugin.invoke(rpc.write.name, {
        revision: refreshed.revision,
        values: { label: "client A" },
      }),
    ).toEqual({ status: "saved", revision: "3", values: { label: "client A" } });
    expect(h.registry.getSnapshot()).toBe(beforeReconnect);
    expect(h.installed()).toBe(retainedInstallation);
    expect(h.installed().lifetime).toBe(plugin.lifetime);
    expect(h.installed().queryClient).toBe(plugin.queryClient);
    expect(h.installed().timelineTransformers).toBe(snapshot[0].timelineTransformers);
    expect(plugin.queryClient.getQueryData(["attachment-search"])).toBe("retained");
    expect(otherClient.settings.reads).toBe(1);
    expect(otherPlugin.queryClient.getQueryState(options.queryKey)?.isInvalidated).toBe(false);
    expect(otherPlugin.queryClient.getQueryData(options.queryKey)).toEqual(original);
    expect(h.evaluations()).toBe(2);
    expect(h.disposals()).toBe(0);
  },
);

it("replaces changed bundles on reconnect and disposes the old installation", async () => {
  const h = await connected();
  const plugin = h.installed();
  plugin.queryClient.setQueryData(["attachment-search"], "old");
  h.stop();
  h.client.catalog = catalog("two");
  h.sync();
  await expect.poll(() => h.installed() === plugin).toBe(false);
  expect(plugin.lifetime.signal.aborted).toBe(true);
  expect(plugin.queryClient.getQueryCache().getAll()).toEqual([]);
  expect(h.installed().timelineTransformers.map((entry) => entry.id)).toEqual(["report"]);
  expect(h.evaluations()).toBe(2);
  expect(h.disposals()).toBe(1);
});

it("replaces an explicitly reloaded bundle even when its source is unchanged", async () => {
  let catalogChanges = 0;
  const h = harness();
  const stop = h.sync({
    onCatalogChanged: () => {
      catalogChanges++;
    },
  });
  cleanups.push(stop);
  await expect.poll(() => h.registry.getSnapshot().length).toBe(1);
  const plugin = h.installed();
  h.client.update({
    type: "status",
    payload: { status: "plugin_catalog_changed", pluginId: "reports" },
  });
  await expect.poll(() => h.installed() === plugin).toBe(false);
  expect(catalogChanges).toBe(1);
  expect(h.disposals()).toBe(1);
  expect(h.evaluations()).toBe(2);
});

it("disposes plugins when unsupported", async () => {
  const h = await connected();
  const plugin = h.installed();
  h.stop();
  h.sync({ supported: false });
  expect(h.registry.getSnapshot()).toEqual([]);
  expect(plugin.lifetime.signal.aborted).toBe(true);
  expect(h.disposals()).toBe(1);
});

it("refreshes settings on a replayed subscription snapshot without reinstalling", async () => {
  const h = await connected();
  const plugin = h.installed();
  const options = settingsQuery(plugin);
  await plugin.queryClient.fetchQuery(options);
  h.client.settings.write({ revision: "1", values: { label: "replayed" } });
  h.client.snapshot();
  await expect
    .poll(() => plugin.queryClient.getQueryData(options.queryKey))
    .toEqual({
      status: "ready",
      revision: "2",
      values: { label: "replayed" },
    });
  expect(h.installed()).toBe(plugin);
  expect(h.evaluations()).toBe(1);
});

it("invalidates only the named settings on its host for a live notification", async () => {
  const h = await connected();
  const plugin = h.installed();
  const options = settingsQuery(plugin);
  await plugin.queryClient.fetchQuery(options);
  const observer = new QueryObserver(plugin.queryClient, options);
  cleanups.push(observer.subscribe(() => {}));
  plugin.queryClient.setQueryData(pluginSettingsKey("other-settings"), "unchanged");
  const other = new CatalogClient();
  h.registry.installCatalog("other", other.catalog, { client: other, audio });
  await h.installed("other").queryClient.fetchQuery(settingsQuery(h.installed("other")));

  const beforeNotification = h.registry.getSnapshot();
  const retainedInstallation = h.installed();
  h.client.settings.write({ revision: "1", values: { label: "live" } });
  h.client.update({
    type: "status",
    payload: {
      status: "plugin_settings_changed",
      pluginId: "reports",
      settingsId: "preferences",
    },
  });

  await expect
    .poll(() => plugin.queryClient.getQueryData(options.queryKey))
    .toEqual({
      status: "ready",
      revision: "2",
      values: { label: "live" },
    });
  expect(plugin.queryClient.getQueryState(pluginSettingsKey("other-settings"))?.isInvalidated).toBe(
    false,
  );
  expect(other.settings.reads).toBe(1);
  expect(h.registry.getSnapshot()).toBe(beforeNotification);
  expect(h.installed()).toBe(retainedInstallation);
  expect(h.installed().lifetime).toBe(plugin.lifetime);
  expect(h.installed().queryClient).toBe(plugin.queryClient);
  expect(h.evaluations()).toBe(2);
  expect(h.client.fetches).toBe(1);
});

it("ignores an in-flight catalog snapshot after disconnect", async () => {
  const h = await connected();
  const plugin = h.installed();
  await plugin.queryClient.fetchQuery(settingsQuery(plugin));
  const snapshot = h.registry.getSnapshot();
  h.stop();
  let resolveCatalog: (value: Catalog) => void = () => {};
  const pending = new Promise<Catalog>((resolve) => {
    resolveCatalog = resolve;
  });
  let fetching: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    fetching = resolve;
  });
  class PendingClient extends CatalogClient {
    override getPluginCatalog() {
      fetching();
      return pending;
    }
  }
  const stop = h.sync({ client: new PendingClient(h.client.settings) });
  await started;
  stop();
  resolveCatalog(catalog("late"));
  await pending;
  // Drain the catalog continuation through a subsequently queued task.
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(h.registry.getSnapshot()).toBe(snapshot);
  expect(h.client.settings.reads).toBe(1);
  expect(h.evaluations()).toBe(1);
});

it("keeps catalog loading before server_info arrives so cold-launch plugin taps wait for onNotificationOpen", async () => {
  const h = harness();
  h.client.catalog = [
    {
      id: "ci-alerts",
      clientBundleHash: "ci-alerts",
      requirements: { paseo: `>=${appPackage.version}` },
      clientBundle: `(function() { return { default: function(plugin) {
        plugin.addScreen({ id: "alert", title: "Alert", Component: function() { return null; } });
        plugin.onNotificationOpen(function(ctx) {
          ctx.openScreen({ screenId: "alert", params: { buildId: String(ctx.event.data && ctx.event.data.buildId || "") } });
        });
        return function() {};
      } }; })`,
    },
  ];

  // Before server_info arrives: supported is null (unknown) and connected is false.
  const stopUnknown = h.sync({ connected: false, supported: null });
  expect(h.registry.getCatalogStatus("host")).toBe("loading");

  const openedRoutes: string[] = [];
  const pendingTap = openPluginNotification(
    {
      kind: "plugin",
      serverId: "host",
      pluginId: "ci-alerts",
      notificationId: "notif-cold",
      open: { type: "screen", screenId: "fallback" },
      data: { buildId: 77 },
    },
    {
      registry: h.registry,
      timeoutMs: 1_000,
      openAgent: () => undefined,
      openWorkspace: () => undefined,
      openRoute: (route) => openedRoutes.push(route),
    },
  );

  // Tap stays pending while server_info has not arrived (does not jump to fallback).
  await Promise.resolve();
  expect(openedRoutes).toEqual([]);

  // Host connects and advertises plugin support -> catalog loads and invokes onNotificationOpen.
  stopUnknown();
  h.sync({ connected: true, supported: true });

  await pendingTap;
  expect(h.registry.getCatalogStatus("host")).toBe("ready");
  expect(openedRoutes).toEqual(["/h/host/plugin/ci-alerts/surface/alert?param.buildId=77"]);
});

function providerSnapshotPayload(
  provider: string,
  iconSvg: string,
  snapshotHash: string,
): GetProvidersSnapshotResponseMessage["payload"] {
  const entries = [
    {
      provider,
      label: provider,
      iconSvg,
      enabled: true,
      available: true,
      status: "ready" as const,
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ];
  const compactSnapshot = compactProviderSnapshot(entries);
  return {
    requestId: "snapshot-req",
    snapshotHash,
    generatedAt: "2026-01-01T00:00:00.000Z",
    entries,
    compactSnapshot,
  };
}

it("hydrates provider snapshot icons before installing plugins and refreshes them on catalog changes", async () => {
  replaceProviderSnapshotIcons("host", []);
  const events: string[] = [];
  const firstSvg = '<svg viewBox="0 0 24 24"><path d="M2 2h20v20H2z" /></svg>';
  const secondSvg = '<svg viewBox="0 0 24 24"><path d="M6 6h12v12H6z" /></svg>';
  let current = { svg: firstSvg, hash: "hash-1" };

  class SnapshotCatalogClient extends CatalogClient {
    override async getProvidersSnapshot() {
      events.push(`snapshot:${current.hash}`);
      return providerSnapshotPayload("direct-example", current.svg, current.hash);
    }

    override async getPluginCatalog() {
      events.push(
        `catalog:${providerSnapshotIcons.getState().get("host")?.get("direct-example") ?? "missing"}`,
      );
      return super.getPluginCatalog();
    }
  }

  const h = harness();
  const client = new SnapshotCatalogClient();
  h.sync({ client, supportsProviderSnapshots: true });

  await expect.poll(() => h.registry.getCatalogStatus("host")).toBe("ready");
  expect(events).toEqual(["snapshot:hash-1", `catalog:${firstSvg}`]);
  expect(providerSnapshotIcons.getState().get("host")?.get("direct-example")).toBe(firstSvg);

  current = { svg: secondSvg, hash: "hash-2" };
  client.update({
    type: "status",
    payload: { status: "plugin_catalog_changed", pluginId: "direct-example" },
  });

  await expect
    .poll(() => providerSnapshotIcons.getState().get("host")?.get("direct-example"))
    .toBe(secondSvg);
  expect(events).toEqual([
    "snapshot:hash-1",
    `catalog:${firstSvg}`,
    "snapshot:hash-2",
    `catalog:${secondSvg}`,
  ]);
});

it("still installs the plugin catalog when provider icon hydration fails", async () => {
  replaceProviderSnapshotIcons("host", []);
  class FailingSnapshotClient extends CatalogClient {
    override async getProvidersSnapshot(): Promise<GetProvidersSnapshotResponseMessage["payload"]> {
      throw new Error("Snapshot unavailable");
    }
  }

  const h = harness();
  h.sync({ client: new FailingSnapshotClient(), supportsProviderSnapshots: true });

  await expect.poll(() => h.registry.getCatalogStatus("host")).toBe("ready");
  expect(h.installed().id).toBe("reports");
});

function memoryApprovalStorage(initial?: Record<string, Record<string, "approved" | "declined">>) {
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

function approvalHarness(initial?: Record<string, Record<string, "approved" | "declined">>) {
  const storage = memoryApprovalStorage(initial);
  const approvals = new PluginExecutionApprovals(storage);
  const executed: string[] = [];
  const opened: string[] = [];
  const registry = new PluginRegistry({
    localeSource: { getLocale: () => "en", subscribe: () => () => {} },
    version: appPackage.version,
    admitCode: (serverId, pluginId, hash) =>
      approvals.admitCode(serverId, pluginId, hash) === "approved",
    createRuntime(installation) {
      executed.push(`${installation.serverId}/${installation.id}`);
      return {
        hosts: createPluginHosts(
          {
            getHosts: () => [],
            getSnapshot: () => null,
            subscribeAll: () => () => {},
            subscribeHostList: () => () => {},
          },
          installation.lifetime.signal,
        ),
        paseo: getPluginClientApi(installation).paseo,
        i18n: installation.i18n,
        rpc: async () => {
          throw new Error("Unexpected runtime RPC");
        },
        openSettings: (screenId) => {
          opened.push(screenId);
        },
        openScreen() {},
        openSurface() {},
        composers: () => [],
        async playAudio() {},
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
  const client = new CatalogClient();
  cleanups.push(() => {
    registry.removeHost("host");
    approvals.clearHost("host");
  });
  return {
    approvals,
    registry,
    client,
    executed,
    disposals: () => opened.filter((screenId) => screenId === "cleanup").length,
    /** The versions of the fixtures' app code that have run, in order. */
    ranVersions: () => opened.filter((screenId) => screenId !== "cleanup"),
    running: () => registry.getSnapshot().map((plugin) => plugin.id),
    /** The approvals this device would load after a restart. */
    async restarted() {
      await approvals.flushPersistence();
      const reloaded = new PluginExecutionApprovals(storage);
      await reloaded.load();
      return reloaded;
    },
    /** The host announces that its plugins now serve `catalog`. */
    publish(next: Catalog) {
      client.catalog = next;
      client.update({
        type: "status",
        payload: { status: "plugin_catalog_changed", pluginId: next[0]!.id },
      });
    },
    sync(options: Partial<Parameters<typeof syncPluginCatalog>[0]> = {}) {
      const stop = syncPluginCatalog({
        serverId: "host",
        client,
        audio,
        connected: true,
        supported: true,
        registry,
        approvals,
        ...options,
      });
      cleanups.push(stop);
      return stop;
    },
  };
}

function probeEntry(
  id: string,
  requirements = { paseo: `>=${appPackage.version}` },
  version = "v1",
) {
  return catalogFixture({
    id,
    requirements,
    clientBundle: `(function() { return { default: function(plugin) {
      plugin.openSettings("${version}");
      return function() { plugin.openSettings("cleanup"); };
    } }; })`,
  });
}

it("never evaluates unapproved client bundles before explicit user approval", async () => {
  const h = approvalHarness();
  h.client.catalog = [probeEntry("alpha"), probeEntry("beta")];
  h.sync();

  await expect.poll(() => h.approvals.getQueueState().current?.pluginId).toBe("alpha");
  expect(h.approvals.getQueueState().totalInBatch).toBe(2);
  expect(h.executed).toEqual([]);
  expect(h.registry.getSnapshot()).toEqual([]);

  // Approve alpha -> alpha evaluates immediately without refetching; beta advances to front.
  h.approvals.answer(h.approvals.getQueueState().current!.id, "approved");
  expect(h.executed).toEqual(["host/alpha"]);
  expect(h.registry.getSnapshot().map((plugin) => plugin.id)).toEqual(["alpha"]);
  expect(h.client.fetches).toBe(1);
  expect(h.approvals.getQueueState().current?.pluginId).toBe("beta");

  // Decline beta -> beta never evaluates and queue closes.
  h.approvals.answer(h.approvals.getQueueState().current!.id, "declined");
  expect(h.executed).toEqual(["host/alpha"]);
  expect(h.approvals.getQueueState().current).toBeNull();
});

it("disposes running client plugins immediately when approval is revoked or host trust resets", async () => {
  const h = approvalHarness({ host: { alpha: "approved" } });
  h.client.catalog = [probeEntry("alpha")];
  h.sync();

  await expect.poll(() => h.registry.getSnapshot().map((plugin) => plugin.id)).toEqual(["alpha"]);
  expect(h.approvals.getQueueState().current).toBeNull();

  // Revoking approval disposes alpha immediately.
  h.approvals.setDecision("host", "alpha", "declined");
  expect(h.registry.getSnapshot()).toEqual([]);
  expect(h.disposals()).toBe(1);

  // Re-allowing activates alpha again immediately.
  h.approvals.setDecision("host", "alpha", "approved");
  expect(h.registry.getSnapshot().map((plugin) => plugin.id)).toEqual(["alpha"]);

  // Clearing host trust (e.g. host key change) disposes alpha and re-prompts.
  h.approvals.clearHost("host");
  expect(h.registry.getSnapshot()).toEqual([]);
  expect(h.disposals()).toBe(2);
  expect(h.approvals.getQueueState().current?.pluginId).toBe("alpha");
});

it("does not prompt for incompatible plugins, preserves queued prompts across transient disconnect, and clears them when plugins are disabled", async () => {
  const h = approvalHarness();
  h.client.catalog = [probeEntry("future-only", { paseo: ">=99.0.0" }), probeEntry("compatible")];
  const stop = h.sync();

  await expect.poll(() => h.approvals.getQueueState().current?.pluginId).toBe("compatible");
  expect(h.approvals.getQueueState().totalInBatch).toBe(1);
  expect(h.registry.getEvaluationError("host", "future-only")).toContain(">=99.0.0");
  expect(h.executed).toEqual([]);

  // Pausing observation on disconnect keeps pending prompts intact.
  stop();
  const stopOffline = h.sync({ connected: false });
  expect(h.approvals.getQueueState().current?.pluginId).toBe("compatible");
  stopOffline();

  // Disabling plugins on the host clears queued prompts immediately.
  h.sync({ supported: false });
  expect(h.approvals.getQueueState().current).toBeNull();
});

it("disposes retained client plugins immediately when blocked while the host is offline", async () => {
  const h = approvalHarness({ host: { alpha: "approved" } });
  h.client.catalog = [probeEntry("alpha")];
  const stopConnected = h.sync();

  await expect.poll(() => h.registry.getSnapshot().map((plugin) => plugin.id)).toEqual(["alpha"]);
  stopConnected();

  // Host drops offline: alpha stays retained until blocked.
  const stopOffline = h.sync({ connected: false });
  expect(h.registry.getSnapshot().map((plugin) => plugin.id)).toEqual(["alpha"]);

  h.approvals.setDecision("host", "alpha", "declined");
  expect(h.registry.getSnapshot()).toEqual([]);
  expect(h.disposals()).toBe(1);
  stopOffline();
});

it("disposes retained client plugins immediately when blocked while reconnect catalog fetch is pending or failed", async () => {
  const h = approvalHarness({ host: { alpha: "approved" } });
  h.client.catalog = [probeEntry("alpha")];
  const stopInitial = h.sync();

  await expect.poll(() => h.registry.getSnapshot().map((plugin) => plugin.id)).toEqual(["alpha"]);
  stopInitial();

  // Reconnect starts with a slow/in-flight catalog request (latestCatalog is still null).
  const pendingCatalog = Promise.withResolvers<Catalog>();
  class SlowReconnectClient extends CatalogClient {
    override getPluginCatalog() {
      this.fetches++;
      return pendingCatalog.promise;
    }
  }
  const slowClient = new SlowReconnectClient();
  const stopReconnect = h.sync({ client: slowClient, connected: true });
  expect(h.registry.getSnapshot().map((plugin) => plugin.id)).toEqual(["alpha"]);

  // Blocking alpha while the reconnect catalog has not arrived must dispose it immediately.
  h.approvals.setDecision("host", "alpha", "declined");
  expect(h.registry.getSnapshot()).toEqual([]);
  expect(h.disposals()).toBe(1);

  pendingCatalog.resolve([probeEntry("alpha")]);
  await expect.poll(() => h.registry.getCatalogStatus("host")).toBe("ready");
  expect(h.registry.getSnapshot()).toEqual([]);
  stopReconnect();
});

it("clears saved decisions after external uninstall while preserving decisions for disabled plugins", async () => {
  const h = approvalHarness({ host: { alpha: "approved", beta: "approved" } });
  h.client.catalog = [probeEntry("alpha"), probeEntry("beta")];
  h.client.installedPlugins = [
    { id: "alpha", path: "/tmp/alpha", enabled: true, status: "running" },
    { id: "beta", path: "/tmp/beta", enabled: true, status: "running" },
  ];
  h.sync({ pluginManagementSupported: true });

  await expect
    .poll(() => h.registry.getSnapshot().map((plugin) => plugin.id))
    .toEqual(["alpha", "beta"]);
  expect(h.client.listFetches).toBe(0);

  // beta is disabled (stays in installedPlugins), alpha is uninstalled via CLI/another device.
  h.client.catalog = [];
  h.client.installedPlugins = [
    { id: "beta", path: "/tmp/beta", enabled: false, status: "disabled" },
  ];
  h.client.update({
    type: "status",
    payload: { status: "plugin_catalog_changed", pluginId: "alpha" },
  });

  await expect.poll(() => h.client.listFetches).toBe(1);
  expect(h.approvals.getDecision("host", "alpha")).toBeNull();
  expect(h.approvals.getDecision("host", "beta")).toBe("approved");

  // Reinstalling alpha requires a fresh prompt; re-enabling beta runs without prompting.
  h.client.catalog = [probeEntry("alpha"), probeEntry("beta")];
  h.client.installedPlugins = [
    { id: "alpha", path: "/tmp/alpha", enabled: true, status: "running" },
    { id: "beta", path: "/tmp/beta", enabled: true, status: "running" },
  ];
  h.client.update({
    type: "status",
    payload: { status: "plugin_catalog_changed", pluginId: "alpha" },
  });

  await expect.poll(() => h.approvals.getQueueState().current?.pluginId).toBe("alpha");
  expect(h.registry.getSnapshot().map((plugin) => plugin.id)).toEqual(["beta"]);
});

it("activates queued and declined plugins immediately when bypass turns on, and disposes unapproved plugins when turned off", async () => {
  const h = approvalHarness({ host: { approved: "approved", declined: "declined" } });
  h.client.catalog = [probeEntry("approved"), probeEntry("declined"), probeEntry("pending")];
  h.sync();

  await expect.poll(() => h.approvals.getQueueState().current?.pluginId).toBe("pending");
  expect(h.registry.getSnapshot().map((plugin) => plugin.id)).toEqual(["approved"]);

  // Bypass ON: pending prompt dismisses and all compatible client plugins activate immediately.
  h.approvals.setBypassEnabled(true);
  expect(h.approvals.getQueueState().current).toBeNull();
  expect(h.registry.getSnapshot().map((plugin) => plugin.id)).toEqual([
    "approved",
    "declined",
    "pending",
  ]);
  expect(h.client.fetches).toBe(1);

  // Bypass OFF: declined and unreviewed plugins dispose immediately, unreviewed prompts again.
  h.approvals.setBypassEnabled(false);
  expect(h.registry.getSnapshot().map((plugin) => plugin.id)).toEqual(["approved"]);
  expect(h.disposals()).toBe(2);
  expect(h.approvals.getQueueState().current?.pluginId).toBe("pending");
  expect(h.approvals.getQueueState().pendingCount).toBe(1);
});

/** The same plugin serving different app code. */
function updatedEntry(id: string, version = "v2") {
  return probeEntry(id, undefined, version);
}

/** A device that has already allowed exactly this code. */
async function harnessAllowing(entry: ReturnType<typeof probeEntry>) {
  const h = approvalHarness({ host: { [entry.id]: "approved" } });
  await h.approvals.load();
  h.approvals.admitCode("host", entry.id, entry.clientBundleHash);
  return h;
}

/** Asks about other code first: an approval with no recorded code would take whatever it sees. */
function expectAllowedOnly(
  approvals: PluginExecutionApprovals,
  entry: ReturnType<typeof probeEntry>,
) {
  const other = updatedEntry(entry.id, "never served");
  expect(approvals.admitCode("host", entry.id, other.clientBundleHash)).toBe("changed");
  expect(approvals.admitCode("host", entry.id, entry.clientBundleHash)).toBe("approved");
}

it("stops changed app code and asks again before running it", async () => {
  const h = approvalHarness();
  h.client.catalog = [probeEntry("alpha")];
  h.sync();
  await expect.poll(() => h.approvals.getQueueState().current?.reason).toBe("first_run");
  h.approvals.answer(h.approvals.getQueueState().current!.id, "approved");
  expect(h.ranVersions()).toEqual(["v1"]);

  h.publish([updatedEntry("alpha")]);

  await expect.poll(() => h.approvals.getQueueState().current?.reason).toBe("changed");
  expect(h.running()).toEqual([]);
  expect(h.disposals()).toBe(1);
  expect(h.ranVersions()).toEqual(["v1"]);
  // Waiting for an answer reads like a plugin that has not had its first one.
  expect(h.approvals.getEffectiveDecision("host", "alpha")).toBeNull();

  h.approvals.answer(h.approvals.getQueueState().current!.id, "approved");

  expect(h.running()).toEqual(["alpha"]);
  expect(h.ranVersions()).toEqual(["v1", "v2"]);
  expect(h.approvals.getEffectiveDecision("host", "alpha")).toBe("approved");
  expectAllowedOnly(await h.restarted(), updatedEntry("alpha"));
});

it("blocks the plugin when its changed app code is not allowed", async () => {
  const h = await harnessAllowing(probeEntry("alpha"));
  h.client.catalog = [updatedEntry("alpha")];
  h.sync();
  await expect.poll(() => h.approvals.getQueueState().current?.reason).toBe("changed");

  h.approvals.answer(h.approvals.getQueueState().current!.id, "declined");

  expect(h.running()).toEqual([]);
  expect(h.ranVersions()).toEqual([]);
  expect((await h.restarted()).getDecision("host", "alpha")).toBe("declined");
});

it("asks about the newest app code when it changes while the prompt is open", async () => {
  const h = await harnessAllowing(probeEntry("alpha"));
  h.client.catalog = [updatedEntry("alpha", "v2")];
  h.sync();
  await expect.poll(() => h.approvals.getQueueState().current?.reason).toBe("changed");
  const shown = h.approvals.getQueueState().current!;

  h.publish([updatedEntry("alpha", "v3")]);
  await expect.poll(() => h.approvals.getQueueState().current?.id).not.toBe(shown.id);
  h.approvals.answer(shown.id, "approved");

  expect(h.ranVersions()).toEqual([]);
  expectAllowedOnly(await h.restarted(), probeEntry("alpha"));

  h.approvals.answer(h.approvals.getQueueState().current!.id, "approved");
  expect(h.ranVersions()).toEqual(["v3"]);
  expectAllowedOnly(await h.restarted(), updatedEntry("alpha", "v3"));
});

it("carries an earlier approval over to the first app code it sees, then asks on change", async () => {
  const h = approvalHarness({ host: { alpha: "approved" } });
  h.client.catalog = [probeEntry("alpha")];
  h.sync();

  await expect.poll(() => h.running()).toEqual(["alpha"]);
  expect(h.approvals.getQueueState().current).toBeNull();
  expectAllowedOnly(await h.restarted(), probeEntry("alpha"));

  h.publish([updatedEntry("alpha")]);
  await expect.poll(() => h.approvals.getQueueState().current?.reason).toBe("changed");
  expect(h.running()).toEqual([]);
});

it("records no app code for a plugin this app cannot run", async () => {
  const h = approvalHarness({ host: { future: "approved", serverOnly: "approved" } });
  h.client.catalog = [
    probeEntry("future", { paseo: ">=99.0.0" }),
    { ...probeEntry("serverOnly"), clientBundle: "" },
  ];
  h.sync();
  await expect.poll(() => h.registry.getCatalogStatus("host")).toBe("ready");

  // With no code recorded, each approval still covers whatever it is asked about first.
  const restarted = await h.restarted();
  const later = updatedEntry("future").clientBundleHash;
  expect(restarted.admitCode("host", "future", later)).toBe("approved");
  expect(restarted.admitCode("host", "serverOnly", later)).toBe("approved");
});

it("keeps a blocked plugin blocked without asking when its app code changes", async () => {
  const h = approvalHarness({ host: { alpha: "declined" } });
  h.client.catalog = [probeEntry("alpha")];
  h.sync();
  await expect.poll(() => h.registry.getCatalogStatus("host")).toBe("ready");

  // A second, new plugin shows the changed catalog has been applied.
  h.publish([updatedEntry("alpha"), probeEntry("beta")]);

  await expect.poll(() => h.approvals.getQueueState().current?.pluginId).toBe("beta");
  expect(h.approvals.getQueueState().pendingCount).toBe(1);
  expect(h.ranVersions()).toEqual([]);
});

it("runs changed app code without asking while prompts are turned off", async () => {
  const h = await harnessAllowing(probeEntry("alpha"));
  await h.approvals.setBypassEnabled(true);
  h.client.catalog = [updatedEntry("alpha")];
  h.sync();

  await expect.poll(() => h.ranVersions()).toEqual(["v2"]);
  expect(h.approvals.getQueueState().current).toBeNull();
});

it("binds an approval given while the host is offline to the next app code", async () => {
  const h = approvalHarness({ host: { alpha: "declined" } });
  h.client.catalog = [probeEntry("alpha")];
  const stopConnected = h.sync();
  await expect.poll(() => h.registry.getCatalogStatus("host")).toBe("ready");
  stopConnected();
  const stopOffline = h.sync({ connected: false });

  h.approvals.setDecision("host", "alpha", "approved");
  stopOffline();

  h.client.catalog = [updatedEntry("alpha")];
  h.sync();
  await expect.poll(() => h.ranVersions()).toEqual(["v2"]);
  expect(h.approvals.getQueueState().current).toBeNull();
  expectAllowedOnly(await h.restarted(), updatedEntry("alpha"));
});

it("coalesces the eager catalog fetch with a synchronous subscription snapshot and reports lifecycle callbacks", async () => {
  const h = harness();
  const events: string[] = [];
  h.sync({
    prepare: async () => {
      events.push("prepare");
    },
    onCatalogInstalled: (installed) => {
      events.push(`installed:${installed.length}`);
    },
    onCatalogFailed: () => {
      events.push("failed");
    },
  });

  await expect.poll(() => h.registry.getCatalogStatus("host")).toBe("ready");
  expect(h.client.fetches).toBe(1);
  expect(events).toEqual(["prepare", "installed:1"]);

  h.client.snapshot();
  await expect.poll(() => h.client.fetches).toBe(2);
  expect(events).toEqual(["prepare", "installed:1", "installed:1"]);
});

it("restores a cached catalog only when starting a cold installation and skips cancelled reads", async () => {
  const h = harness();
  let reads = 0;
  const saved: Catalog[] = [];
  let pendingNetwork: PromiseWithResolvers<Catalog> | null = Promise.withResolvers<Catalog>();
  class DelayedClient extends CatalogClient {
    override getPluginCatalog() {
      this.fetches++;
      return pendingNetwork ? pendingNetwork.promise : super.getPluginCatalog();
    }
  }
  const client = new DelayedClient();
  const cachedCatalog = {
    async read() {
      reads++;
      return catalog("one");
    },
    async write(_serverId: string, entries: Catalog) {
      saved.push(entries);
    },
  };

  const stop = h.sync({ client, cachedCatalog });
  await expect.poll(() => h.registry.getSnapshot().length).toBe(1);
  const retained = h.installed();
  expect(reads).toBe(1);

  const initialNetwork = pendingNetwork!;
  pendingNetwork = null;
  initialNetwork.resolve(catalog("one"));
  await expect.poll(() => h.registry.getCatalogStatus("host")).toBe("ready");
  expect(h.installed()).toBe(retained);
  expect(h.evaluations()).toBe(1);
  expect(saved).toEqual([catalog("one")]);

  stop();
  const fetchesBeforeReconnect = client.fetches;
  h.sync({ client, cachedCatalog });
  await expect.poll(() => client.fetches).toBeGreaterThan(fetchesBeforeReconnect);
  expect(reads).toBe(1);
  expect(h.installed()).toBe(retained);

  const cancelledRead = Promise.withResolvers<Catalog | null>();
  const h2 = harness();
  const stopCancelled = h2.sync({
    cachedCatalog: {
      read: () => cancelledRead.promise,
      write: async () => {},
    },
  });
  stopCancelled();
  cancelledRead.resolve(catalog("one"));
  await cancelledRead.promise;
  expect(h2.registry.getSnapshot()).toEqual([]);
});
