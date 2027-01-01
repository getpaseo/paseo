import appPackage from "../../package.json";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { pluginExecutionApprovals } from "./execution-approval";
import { PluginRegistry, pluginRegistry as registry } from "./registry";
import { createPluginClientRuntime } from "./client-runtime";
import { catalogFixture } from "./catalog-fixture";

const audio = { play: async () => 0 };

vi.mock("./navigation", () => ({
  createPluginNavigation: () => ({}),
}));
vi.mock("./client-runtime", () => ({
  createPluginClientRuntime: () => ({
    paseo: { dispose: async () => {} },
    rpc: async () => undefined,
    openSurface: () => undefined,
    openPanel: () => undefined,
    addComposerPill: () => ({ update() {}, remove() {} }),
    addHeaderButton: () => ({ update() {}, remove() {} }),
  }),
}));

const daemonClient = {} as DaemonClient;
const pluginRegistry = {
  getSnapshot: registry.getSnapshot,
  subscribe: registry.subscribe,
  removeHost: registry.removeHost.bind(registry),
  installCatalog(
    serverId: string,
    catalog: Omit<Parameters<typeof registry.installCatalog>[1][number], "clientBundleHash">[],
    options: { replacePluginId?: string; client?: DaemonClient } = {},
  ) {
    for (const entry of catalog) {
      pluginExecutionApprovals.setDecision(serverId, entry.id, "approved");
    }
    return registry.installCatalog(
      serverId,
      catalog.map((entry) =>
        catalogFixture({ ...entry, requirements: { paseo: `>=${appPackage.version}` } }),
      ),
      { client: daemonClient, ...options, audio },
    );
  },
};

function bundle(marker: string): string {
  return `(function() {
    const module = { exports: {} };
    module.exports.default = function(plugin) {
      function Surface() { return ${JSON.stringify(marker)}; }
      plugin.addSurface("main", Surface);
      plugin.addSidebarItem({ id: "main", title: "Example", icon: "Blocks", surface: "main" });
      plugin.addWorkspacePanel({ id: "review", title: "Review", icon: "Blocks", context: "workspace", Component: Surface });
      plugin.addCommandCenterItem({ id: "open-review", title: "Open review", icon: "Blocks", context: "workspace", onSelect() {} });
      return function() { globalThis.__pluginCleanups = (globalThis.__pluginCleanups || 0) + 1; };
    };
    return module.exports;
  })`;
}

function timelineBundle(marker: string): string {
  return `(function() {
    return { default: function(plugin) {
      plugin.addTimelineTransformer({
        id: "report",
        query: { itemType: "tool_call" },
        transform() { return ${JSON.stringify(marker)} ? { items: [] } : undefined; },
      });
      return function() {};
    } };
  })`;
}

function installedPluginIds(): string[] {
  return pluginRegistry.getSnapshot().map(({ id }) => id);
}

afterEach(() => {
  pluginRegistry.removeHost("host-a");
  pluginRegistry.removeHost("host-b");
  pluginExecutionApprovals.clearHost("host-a");
  pluginExecutionApprovals.clearHost("host-b");
  Reflect.deleteProperty(globalThis, "__pluginCleanups");
  Reflect.deleteProperty(globalThis, "__disposalOrder");
});

describe("PluginRegistry", () => {
  it("publishes synchronous setup once after storing the installation", () => {
    const snapshots: string[][] = [];
    const unsubscribe = pluginRegistry.subscribe(() => {
      snapshots.push(installedPluginIds());
    });

    pluginRegistry.installCatalog("host-a", [{ id: "example", clientBundle: bundle("one") }]);
    unsubscribe();

    expect(snapshots).toEqual([["example"]]);
  });

  // The app keeps painting a stored plugin theme until the host's catalog reaches "ready", and
  // resets status when the host is removed.
  it("tracks host catalog status through ready and host removal", () => {
    expect(registry.getCatalogStatus("host-a")).toBe("loading");

    registry.setCatalogStatus("host-a", "ready");
    expect(registry.getCatalogStatus("host-a")).toBe("ready");

    registry.removeHost("host-a");
    expect(registry.getCatalogStatus("host-a")).toBe("loading");
  });

  it("reports timeline contribution changes", () => {
    const first = timelineBundle("one");
    expect(pluginRegistry.installCatalog("host-a", [{ id: "reports", clientBundle: first }])).toBe(
      true,
    );
    expect(pluginRegistry.installCatalog("host-a", [{ id: "reports", clientBundle: first }])).toBe(
      false,
    );
    expect(
      pluginRegistry.installCatalog("host-a", [
        { id: "reports", clientBundle: timelineBundle("two") },
      ]),
    ).toBe(true);
    expect(pluginRegistry.installCatalog("host-a", [])).toBe(true);
  });

  it("preserves a plugin query cache when the same bundle reconnects", () => {
    const clientBundle = bundle("one");
    pluginRegistry.installCatalog("host-a", [{ id: "example", clientBundle }]);
    const first = pluginRegistry.getSnapshot()[0];
    first?.queryClient.setQueryData(["counter"], 3);

    pluginRegistry.installCatalog("host-a", [{ id: "example", clientBundle }]);

    const second = pluginRegistry.getSnapshot()[0];
    expect(second).toBe(first);
    expect(second?.queryClient).toBe(first?.queryClient);
    expect(second?.queryClient.getQueryData(["counter"])).toBe(3);
  });

  it("keeps the snapshot when the same catalog is installed again", () => {
    const clientBundle = timelineBundle("one");
    pluginRegistry.installCatalog("host-a", [{ id: "reports", clientBundle }]);
    const snapshot = pluginRegistry.getSnapshot();
    const transformers = snapshot[0]?.timelineTransformers;
    const listener = vi.fn();
    const unsubscribe = pluginRegistry.subscribe(listener);

    pluginRegistry.installCatalog("host-a", [{ id: "reports", clientBundle }]);
    unsubscribe();

    expect(pluginRegistry.getSnapshot()).toBe(snapshot);
    expect(pluginRegistry.getSnapshot()[0]?.timelineTransformers).toBe(transformers);
    expect(listener).not.toHaveBeenCalled();
  });

  it("preserves an unchanged bundle and query cache when a host swaps DaemonClient", () => {
    const clientBundle = bundle("one");
    pluginRegistry.installCatalog("host-a", [{ id: "example", clientBundle }]);
    const first = pluginRegistry.getSnapshot()[0];
    first?.queryClient.setQueryData(["counter"], 9);

    pluginRegistry.installCatalog("host-a", [{ id: "example", clientBundle }], {
      client: {} as DaemonClient,
    });

    const second = pluginRegistry.getSnapshot()[0];
    expect(second).toBe(first);
    expect(first?.lifetime.signal.aborted).toBe(false);
    expect(second?.queryClient).toBe(first?.queryClient);
    expect(second?.queryClient.getQueryData(["counter"])).toBe(9);
    expect(Reflect.get(globalThis, "__pluginCleanups")).toBeUndefined();
  });

  it("replaces the query cache when the plugin bundle changes", () => {
    pluginRegistry.installCatalog("host-a", [{ id: "example", clientBundle: bundle("one") }]);
    const first = pluginRegistry.getSnapshot()[0];
    first?.queryClient.setQueryData(["counter"], 3);

    pluginRegistry.installCatalog("host-a", [{ id: "example", clientBundle: bundle("two") }]);

    const second = pluginRegistry.getSnapshot()[0];
    expect(second?.queryClient).not.toBe(first?.queryClient);
    expect(second?.queryClient.getQueryData(["counter"])).toBeUndefined();
    expect(first?.queryClient.getQueryData(["counter"])).toBeUndefined();
    expect(Reflect.get(globalThis, "__pluginCleanups")).toBe(1);
  });

  it("isolates query caches between hosts", () => {
    const clientBundle = bundle("same");
    pluginRegistry.installCatalog("host-a", [{ id: "example", clientBundle }]);
    pluginRegistry.installCatalog("host-b", [{ id: "example", clientBundle }]);
    const [hostA, hostB] = pluginRegistry.getSnapshot();
    hostA?.queryClient.setQueryData(["counter"], 3);

    expect(hostB?.queryClient.getQueryData(["counter"])).toBeUndefined();
  });

  it("cleans up the old installation before evaluating its replacement", () => {
    pluginRegistry.installCatalog("host-a", [{ id: "example", clientBundle: bundle("one") }]);
    const replacement = `(function() { return { default: function(plugin) {
      globalThis.__cleanupSeenByReplacement = globalThis.__pluginCleanups || 0;
      plugin.addSurface("main", function() { return null; });
      return function() {};
    } }; })`;

    pluginRegistry.installCatalog("host-a", [{ id: "example", clientBundle: replacement }]);

    expect(Reflect.get(globalThis, "__cleanupSeenByReplacement")).toBe(1);
    Reflect.deleteProperty(globalThis, "__cleanupSeenByReplacement");
  });

  it("replaces an unchanged bundle when explicit reload names the plugin", () => {
    const clientBundle = bundle("same");
    pluginRegistry.installCatalog("host-a", [{ id: "example", clientBundle }]);
    const first = pluginRegistry.getSnapshot()[0];
    first?.queryClient.setQueryData(["attachment-search"], "cached");

    pluginRegistry.installCatalog("host-a", [{ id: "example", clientBundle }], {
      replacePluginId: "example",
    });

    const second = pluginRegistry.getSnapshot()[0];
    expect(second).not.toBe(first);
    expect(second?.workspacePanels.map((panel) => panel.id)).toEqual(["review"]);
    expect(second?.commandCenterItems.map((item) => item.id)).toEqual(["open-review"]);
    expect(first?.queryClient.getQueryData(["attachment-search"])).toBeUndefined();
    expect(Reflect.get(globalThis, "__pluginCleanups")).toBe(1);
  });

  it.each(["disable", "remove"])("cleans a catalog entry exactly once on %s", () => {
    pluginRegistry.installCatalog("host-a", [{ id: "example", clientBundle: bundle("one") }]);

    pluginRegistry.installCatalog("host-a", []);
    pluginRegistry.installCatalog("host-a", []);

    expect(Reflect.get(globalThis, "__pluginCleanups")).toBe(1);
    expect(pluginRegistry.getSnapshot()).toEqual([]);
  });

  it("cancels an in-flight attachment query during teardown", async () => {
    pluginRegistry.installCatalog("host-a", [{ id: "example", clientBundle: bundle("one") }]);
    const plugin = pluginRegistry.getSnapshot()[0];
    if (!plugin) throw new Error("Expected installed plugin");
    let observeAbort: () => void = () => undefined;
    const aborted = new Promise<void>((resolve) => {
      observeAbort = resolve;
    });
    void plugin.queryClient
      .fetchQuery({
        queryKey: ["plugin-attachment-search", "example"],
        queryFn: ({ signal }) =>
          new Promise<never>((_resolve, reject) => {
            signal.addEventListener("abort", () => {
              observeAbort();
              reject(new Error("aborted"));
            });
          }),
      })
      .catch(() => undefined);

    pluginRegistry.installCatalog("host-a", []);

    await aborted;
    expect(plugin.queryClient.getQueryCache().getAll()).toEqual([]);
  });

  it("continues host teardown when cleanup throws", () => {
    const throwing = `(function() { return { default: function(plugin) {
      plugin.addSurface("main", function() { return null; });
      return function() { throw new Error("cleanup exploded"); };
    } }; })`;
    pluginRegistry.installCatalog("host-a", [{ id: "example", clientBundle: throwing }]);
    pluginRegistry.getSnapshot()[0]?.queryClient.setQueryData(["counter"], 3);

    expect(() => pluginRegistry.removeHost("host-a")).not.toThrow();
    expect(pluginRegistry.getSnapshot()).toEqual([]);
  });

  it("handles large multi-host catalogs, reconnects, and partial churn with exact sort and disposal order", () => {
    function trackedBundle(label: string): string {
      return `(function() {
        return { default: function(plugin) {
          plugin.addSurface("main", function() { return ${JSON.stringify(label)}; });
          return function() {
            globalThis.__disposalOrder = globalThis.__disposalOrder || [];
            globalThis.__disposalOrder.push(${JSON.stringify(label)});
          };
        } };
      })`;
    }

    const hostACatalog = Array.from({ length: 60 }, (_, index) => {
      let id: string;
      if (index % 3 === 0) {
        id = `Plugin-${String(60 - index).padStart(3, "0")}`;
      } else if (index % 3 === 1) {
        id = `plugin_${String(index).padStart(3, "0")}`;
      } else {
        id = `alpha-${String((index * 17) % 60).padStart(3, "0")}-${index}`;
      }
      return { id, clientBundle: trackedBundle(`a:${id}:v1`) };
    });
    const hostBCatalog = Array.from({ length: 40 }, (_, index) => {
      const id = `shared-${String(40 - index).padStart(3, "0")}`;
      return { id, clientBundle: trackedBundle(`b:${id}:v1`) };
    });

    pluginRegistry.installCatalog("host-a", hostACatalog);
    pluginRegistry.installCatalog("host-b", hostBCatalog);

    const initialSnapshot = pluginRegistry.getSnapshot();
    const expectedInitialKeys = [
      ...hostACatalog.map((entry) => `host-a/${entry.id}`),
      ...hostBCatalog.map((entry) => `host-b/${entry.id}`),
    ].sort((left, right) => left.localeCompare(right));
    expect(initialSnapshot.map((plugin) => `${plugin.serverId}/${plugin.id}`)).toEqual(
      expectedInitialKeys,
    );

    const initialByKey = new Map(
      initialSnapshot.map((plugin) => [`${plugin.serverId}/${plugin.id}`, plugin]),
    );

    // Reconnect with identical catalog keeps exact snapshot reference and disposes nothing.
    const listener = vi.fn();
    const unsubReconnect = pluginRegistry.subscribe(listener);
    expect(pluginRegistry.installCatalog("host-a", hostACatalog)).toBe(false);
    unsubReconnect();
    expect(pluginRegistry.getSnapshot()).toBe(initialSnapshot);
    expect(listener).not.toHaveBeenCalled();
    expect(Reflect.get(globalThis, "__disposalOrder")).toBeUndefined();

    // Partial churn on host-a: drop every 5th, update every 7th, force-replace index 2, add 5 new.
    const replaceTarget = hostACatalog[2]!.id;
    const expectedDisposedLabels: string[] = [];
    const nextHostACatalog: Array<{ id: string; clientBundle: string }> = [];
    for (let i = 0; i < hostACatalog.length; i += 1) {
      const entry = hostACatalog[i]!;
      if (i % 5 === 0) {
        expectedDisposedLabels.push(`a:${entry.id}:v1`);
        continue;
      }
      if (i % 7 === 0) {
        expectedDisposedLabels.push(`a:${entry.id}:v1`);
        nextHostACatalog.push({ id: entry.id, clientBundle: trackedBundle(`a:${entry.id}:v2`) });
        continue;
      }
      if (entry.id === replaceTarget) {
        expectedDisposedLabels.push(`a:${entry.id}:v1`);
      }
      nextHostACatalog.push(entry);
    }
    for (let i = 0; i < 5; i += 1) {
      const id = `zz-new-${i}`;
      nextHostACatalog.push({ id, clientBundle: trackedBundle(`a:${id}:v1`) });
    }

    const publishedCounts: number[] = [];
    const unsubChurn = pluginRegistry.subscribe(() => {
      publishedCounts.push(pluginRegistry.getSnapshot().length);
    });
    pluginRegistry.installCatalog("host-a", nextHostACatalog, { replacePluginId: replaceTarget });
    unsubChurn();

    // First publish removes disposed plugins; second publish installs updated/new plugins.
    expect(publishedCounts).toEqual([
      hostBCatalog.length + hostACatalog.length - expectedDisposedLabels.length,
      hostBCatalog.length + nextHostACatalog.length,
    ]);
    expect(Reflect.get(globalThis, "__disposalOrder")).toEqual(expectedDisposedLabels);

    const finalSnapshot = pluginRegistry.getSnapshot();
    const expectedFinalKeys = [
      ...nextHostACatalog.map((entry) => `host-a/${entry.id}`),
      ...hostBCatalog.map((entry) => `host-b/${entry.id}`),
    ].sort((left, right) => left.localeCompare(right));
    expect(finalSnapshot.map((plugin) => `${plugin.serverId}/${plugin.id}`)).toEqual(
      expectedFinalKeys,
    );

    // Unchanged plugins retain identical queryClient and active lifetime.
    for (const plugin of finalSnapshot) {
      if (plugin.serverId !== "host-a") continue;
      const key = `host-a/${plugin.id}`;
      const prev = initialByKey.get(key);
      const wasUpdatedOrReplaced =
        plugin.id === replaceTarget || !prev || prev.clientBundle !== plugin.clientBundle;
      if (wasUpdatedOrReplaced) {
        if (prev) {
          expect(plugin.queryClient).not.toBe(prev.queryClient);
          expect(prev.lifetime.signal.aborted).toBe(true);
        }
      } else {
        expect(plugin.queryClient).toBe(prev.queryClient);
        expect(plugin.lifetime.signal.aborted).toBe(false);
      }
    }
  });

  it("preserves exact first-match semantics for duplicate plugin IDs", () => {
    const trustedRegistry = new PluginRegistry({
      localeSource: { getLocale: () => "en", subscribe: () => () => undefined },
      version: appPackage.version,
      createRuntime: createPluginClientRuntime,
      admitCode: null,
    });
    const installCatalog = (entries: { id: string; clientBundle: string }[]) =>
      trustedRegistry.installCatalog(
        "host-a",
        entries.map((entry) =>
          catalogFixture({ ...entry, requirements: { paseo: `>=${appPackage.version}` } }),
        ),
        {
          client: daemonClient,
          audio,
        },
      );

    function trackedBundle(label: string): string {
      return `(function() {
        return { default: function(plugin) {
          plugin.addSurface("main", function() { return ${JSON.stringify(label)}; });
          return function() {
            globalThis.__disposalOrder = globalThis.__disposalOrder || [];
            globalThis.__disposalOrder.push(${JSON.stringify(label)});
          };
        } };
      })`;
    }

    const bundleA = trackedBundle("dup-a");
    const bundleB = trackedBundle("dup-b");
    const bundleC = trackedBundle("dup-c");

    // Duplicate IDs with different bundles: both preserved on reconnect.
    installCatalog([
      { id: "dup", clientBundle: bundleA },
      { id: "dup", clientBundle: bundleB },
    ]);
    const initial = trustedRegistry.getSnapshot();
    expect(initial).toHaveLength(2);
    const [firstA, firstB] = initial;

    installCatalog([
      { id: "dup", clientBundle: bundleA },
      { id: "dup", clientBundle: bundleB },
    ]);
    const afterReconnect = trustedRegistry.getSnapshot();
    expect(afterReconnect[0]?.queryClient).toBe(firstA?.queryClient);
    expect(afterReconnect[1]?.queryClient).toBe(firstB?.queryClient);
    expect(Reflect.get(globalThis, "__disposalOrder")).toBeUndefined();

    // Replace only the first bundle while keeping the second bundle: only dup-a is disposed.
    installCatalog([
      { id: "dup", clientBundle: bundleC },
      { id: "dup", clientBundle: bundleB },
    ]);
    const afterPartial = trustedRegistry.getSnapshot();
    expect(Reflect.get(globalThis, "__disposalOrder")).toEqual(["dup-a"]);
    expect(afterPartial[0]?.clientBundle).toBe(bundleC);
    expect(afterPartial[1]?.queryClient).toBe(firstB?.queryClient);

    // Duplicate IDs with identical bundles: matches first previous entry (.find semantics).
    Reflect.deleteProperty(globalThis, "__disposalOrder");
    installCatalog([
      { id: "same", clientBundle: bundleA },
      { id: "same", clientBundle: bundleA },
    ]);
    const [sameFirst, sameSecond] = trustedRegistry.getSnapshot();
    expect(sameFirst?.queryClient).not.toBe(sameSecond?.queryClient);

    installCatalog([
      { id: "same", clientBundle: bundleA },
      { id: "same", clientBundle: bundleA },
    ]);
    const afterSameReconnect = trustedRegistry.getSnapshot();
    expect(afterSameReconnect[0]?.queryClient).toBe(sameFirst?.queryClient);
    expect(afterSameReconnect[1]?.queryClient).toBe(sameFirst?.queryClient);
    expect(sameFirst?.lifetime.signal.aborted).toBe(false);
    expect(sameSecond?.lifetime.signal.aborted).toBe(true);
    trustedRegistry.removeHost("host-a");
  });

  it("matches baseline behavior for requirements changes, disallowed entries, and stale evaluation errors", () => {
    const validReq = { paseo: `>=${appPackage.version}` };
    const altValidReq = { paseo: `>=0.0.1` };
    const bundleV1 = bundle("v1");

    pluginExecutionApprovals.setDecision("host-a", "req-plugin", "approved");
    pluginExecutionApprovals.setDecision("host-a", "blocked-plugin", "declined");
    pluginExecutionApprovals.setDecision("host-a", "bad-plugin", "approved");

    registry.installCatalog(
      "host-a",
      [
        { id: "req-plugin", clientBundle: bundleV1, requirements: validReq },
        { id: "blocked-plugin", clientBundle: bundleV1, requirements: validReq },
        { id: "bad-plugin", clientBundle: "throw new Error('boom')", requirements: validReq },
        { id: "empty-plugin", clientBundle: "", requirements: validReq },
      ].map(catalogFixture),
      { client: daemonClient, audio },
    );

    const first = registry.getSnapshot();
    expect(first.map((plugin) => plugin.id)).toEqual(["req-plugin"]);
    expect(registry.getEvaluationError("host-a", "bad-plugin")).toBeDefined();
    expect(registry.getEvaluationError("host-a", "blocked-plugin")).toBeUndefined();

    // Changing requirements forces replacement even with identical clientBundle,
    // and removing bad-plugin clears its stale evaluation error.
    registry.installCatalog(
      "host-a",
      [catalogFixture({ id: "req-plugin", clientBundle: bundleV1, requirements: altValidReq })],
      { client: daemonClient, audio },
    );

    const second = registry.getSnapshot();
    expect(second).toHaveLength(1);
    expect(second[0]?.queryClient).not.toBe(first[0]?.queryClient);
    expect(first[0]?.lifetime.signal.aborted).toBe(true);
    expect(registry.getEvaluationError("host-a", "bad-plugin")).toBeUndefined();
  });
});
