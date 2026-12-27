import { describe, expect, it, vi } from "vitest";
import { runPluginClientBundle, type PluginClientRuntime } from "../evaluate";
import {
  createPluginSidebarViewController,
  createSidebarViewSelectionStore,
  type SidebarViewStorage,
} from "./selection";

function memoryStorage(initial: string | null = null): {
  storage: SidebarViewStorage;
  writes: string[];
} {
  let stored = initial;
  const writes: string[] = [];
  return {
    writes,
    storage: {
      async getItem() {
        return stored;
      },
      async setItem(_key, value) {
        stored = value;
        writes.push(value);
      },
    },
  };
}

function bundle(body: string): string {
  return `(function() {
    const module = { exports: {} };
    module.exports.default = function(plugin) { ${body}; return function() {}; };
    return module.exports;
  })`;
}

describe("scoped plugin sidebarView controller", () => {
  it("switches between two hosts that register the same plugin view", async () => {
    const { storage, writes } = memoryStorage();
    const store = createSidebarViewSelectionStore(storage);
    await store.load();
    function controller(serverId: string) {
      return createPluginSidebarViewController({
        serverId,
        pluginId: "alpha",
        isOwnedViewId: (id) => id === "alpha-view",
        isStopped: () => false,
        store,
      });
    }
    const hostA = controller("host-a");
    const hostB = controller("host-b");
    const activeA: boolean[] = [];
    const activeB: boolean[] = [];
    hostA.subscribe(() => activeA.push(hostA.isActive("alpha-view")));
    hostB.subscribe(() => activeB.push(hostB.isActive("alpha-view")));

    await hostA.select("alpha-view");
    expect(hostA.isActive("alpha-view")).toBe(true);
    expect(hostB.isActive("alpha-view")).toBe(false);

    await hostB.toggle("alpha-view");
    expect(hostA.isActive("alpha-view")).toBe(false);
    expect(hostB.isActive("alpha-view")).toBe(true);
    expect(writes).toEqual(["host-a/alpha/alpha-view", "host-b/alpha/alpha-view"]);
    expect(activeA).toEqual([true, false]);
    expect(activeB).toEqual([false, true]);
  });

  it("keeps registering a view non-activating and supports select, toggle, selectDefault, and subscribe", async () => {
    const { storage, writes } = memoryStorage(null);
    const store = createSidebarViewSelectionStore(storage);
    await store.load();

    const runtime = {
      paseo: {},
      async rpc() {},
      openSettings() {},
      openScreen() {},
      openSurface() {},
      openPanel() {},
      addHeaderButton() {
        return { update() {}, remove() {} };
      },
      addComposerPill() {
        return { update() {}, remove() {} };
      },
      sidebarViewStore: store,
    } as unknown as PluginClientRuntime;

    const events: Array<{ workspaces: boolean; def: boolean }> = [];
    const plugin = runPluginClientBundle(
      { serverId: "srv-a", pluginId: "alpha" },
      bundle(`
        const unsubscribe = plugin.sidebarView.subscribe(function() {
          globalThis.__events.push({
            workspaces: plugin.sidebarView.isActive("workspaces"),
            def: plugin.sidebarView.isActive("default"),
          });
        });
        plugin.addSidebarView({ id: "workspaces", title: "Workspaces", Component() { return null; } });
        globalThis.__ctrl = plugin.sidebarView;
        globalThis.__unsubscribe = unsubscribe;
      `),
      runtime,
    );

    Reflect.set(globalThis, "__events", events);
    // Re-run cleanly with __events set before evaluation:
    await plugin.cleanup();

    const events2: Array<{ workspaces: boolean; def: boolean }> = [];
    Reflect.set(globalThis, "__events", events2);
    const plugin2 = runPluginClientBundle(
      { serverId: "srv-a", pluginId: "alpha" },
      bundle(`
        globalThis.__unsubscribe = plugin.sidebarView.subscribe(function() {
          globalThis.__events.push({
            workspaces: plugin.sidebarView.isActive("workspaces"),
            def: plugin.sidebarView.isActive("default"),
          });
        });
        globalThis.__removeView = plugin.addSidebarView({
          id: "workspaces",
          title: "Workspaces",
          Component() { return null; },
        });
        globalThis.__ctrl = plugin.sidebarView;
      `),
      runtime,
    );
    try {
      const ctrl = Reflect.get(globalThis, "__ctrl") as {
        isActive(id: string): boolean;
        select(id: string): Promise<void>;
        selectDefault(): Promise<void>;
        toggle(id: string): Promise<void>;
      };
      const unsubscribe = Reflect.get(globalThis, "__unsubscribe") as () => void;

      // Registering a view never auto-switches.
      expect(ctrl.isActive("workspaces")).toBe(false);
      expect(ctrl.isActive("default")).toBe(true);
      expect(writes).toEqual([]);
      expect(events2).toEqual([]);

      await ctrl.select("workspaces");
      expect(ctrl.isActive("workspaces")).toBe(true);
      expect(ctrl.isActive("default")).toBe(false);
      expect(writes).toEqual(["srv-a/alpha/workspaces"]);
      expect(events2).toEqual([{ workspaces: true, def: false }]);

      // Same-selection select does not fire spurious notifications.
      await ctrl.select("workspaces");
      expect(events2).toHaveLength(1);

      // toggle when active switches back to default.
      await ctrl.toggle("workspaces");
      expect(ctrl.isActive("workspaces")).toBe(false);
      expect(ctrl.isActive("default")).toBe(true);
      expect(writes).toEqual(["srv-a/alpha/workspaces", "default"]);

      // toggle when inactive selects the view.
      await ctrl.toggle("workspaces");
      expect(ctrl.isActive("workspaces")).toBe(true);
      expect(writes).toEqual(["srv-a/alpha/workspaces", "default", "srv-a/alpha/workspaces"]);

      // selectDefault restores default.
      await ctrl.selectDefault();
      expect(ctrl.isActive("workspaces")).toBe(false);
      expect(ctrl.isActive("default")).toBe(true);

      // select("default") also selects default.
      await ctrl.select("workspaces");
      await ctrl.select("default");
      expect(ctrl.isActive("default")).toBe(true);

      // Unsubscribing stops further notifications.
      const countBeforeUnsub = events2.length;
      unsubscribe();
      await ctrl.select("workspaces");
      expect(events2).toHaveLength(countBeforeUnsub);
    } finally {
      Reflect.deleteProperty(globalThis, "__events");
      Reflect.deleteProperty(globalThis, "__ctrl");
      Reflect.deleteProperty(globalThis, "__unsubscribe");
      Reflect.deleteProperty(globalThis, "__removeView");
      await plugin2.cleanup();
    }
  });

  it("scopes ownership strictly to (serverId, pluginId) registered views plus default", async () => {
    const { storage, writes } = memoryStorage(null);
    const store = createSidebarViewSelectionStore(storage);
    await store.load();

    const makeRuntime = (signal: AbortSignal) =>
      ({
        paseo: {},
        async rpc() {},
        openSettings() {},
        openScreen() {},
        openSurface() {},
        openPanel() {},
        addHeaderButton() {
          return { update() {}, remove() {} };
        },
        addComposerPill() {
          return { update() {}, remove() {} };
        },
        sidebarViewStore: store,
        lifetimeSignal: signal,
      }) as unknown as PluginClientRuntime;

    const acA = new AbortController();
    const acB = new AbortController();
    const acHost2 = new AbortController();

    const ownedA = new Set(["alpha-view"]);
    const ownedB = new Set(["beta-view"]);
    const ownedHost2 = new Set<string>();

    const ctrlA = createPluginSidebarViewController({
      serverId: "host-a",
      pluginId: "alpha",
      isOwnedViewId: (id) => ownedA.has(id),
      isStopped: () => acA.signal.aborted,
      signal: acA.signal,
      store,
    });
    const ctrlB = createPluginSidebarViewController({
      serverId: "host-a",
      pluginId: "beta",
      isOwnedViewId: (id) => ownedB.has(id),
      isStopped: () => acB.signal.aborted,
      signal: acB.signal,
      store,
    });
    const ctrlAlphaOtherHost = createPluginSidebarViewController({
      serverId: "host-b",
      pluginId: "alpha",
      isOwnedViewId: (id) => ownedHost2.has(id),
      isStopped: () => acHost2.signal.aborted,
      signal: acHost2.signal,
      store,
    });

    await ctrlB.select("beta-view");
    expect(ctrlB.isActive("beta-view")).toBe(true);
    // Alpha cannot see or hijack Beta's view.
    expect(ctrlA.isActive("beta-view")).toBe(false);
    expect(ctrlA.isActive("beta/beta-view")).toBe(false);
    await expect(ctrlA.select("beta-view")).rejects.toThrow(/not registered/i);
    await expect(ctrlA.toggle("beta-view")).rejects.toThrow(/not registered/i);
    await expect(ctrlA.select("beta/beta-view")).rejects.toThrow(/not registered/i);

    // Same pluginId on another host without the registered view cannot control it.
    expect(ctrlAlphaOtherHost.isActive("alpha-view")).toBe(false);
    await expect(ctrlAlphaOtherHost.select("alpha-view")).rejects.toThrow(/not registered/i);

    // Unregistering removes ownership.
    ownedA.delete("alpha-view");
    await expect(ctrlA.select("alpha-view")).rejects.toThrow(/not registered/i);
    expect(ctrlA.isActive("alpha-view")).toBe(false);
    expect(writes).toEqual(["host-a/beta/beta-view"]);

    // Lifetime abort cleans up subscriptions automatically.
    const listener = vi.fn();
    ctrlB.subscribe(listener);
    await ctrlB.selectDefault();
    expect(listener).toHaveBeenCalledTimes(1);

    acB.abort();
    await store.setSelection("host-a/beta/beta-view");
    expect(listener).toHaveBeenCalledTimes(1);
    expect(ctrlB.isActive("beta-view")).toBe(false);
    await expect(ctrlB.select("beta-view")).rejects.toThrow(/stopped/i);
    await expect(ctrlB.selectDefault()).rejects.toThrow(/stopped/i);
    await expect(ctrlB.toggle("beta-view")).rejects.toThrow(/stopped/i);
    void makeRuntime;
  });

  it("serializes concurrent toggle calls atomically through the store write queue", async () => {
    let stored: string | null = null;
    const writes: string[] = [];
    const store = createSidebarViewSelectionStore({
      async getItem() {
        return stored;
      },
      async setItem(_key, value) {
        await Promise.resolve();
        stored = value;
        writes.push(value);
      },
    });
    const owned = new Set(["agents"]);
    const ctrl = createPluginSidebarViewController({
      serverId: "host-a",
      pluginId: "alpha",
      isOwnedViewId: (id) => owned.has(id),
      isStopped: () => false,
      store,
    });

    await Promise.all([ctrl.toggle("agents"), ctrl.toggle("agents")]);

    expect(writes).toEqual(["host-a/alpha/agents", "default"]);
    expect(ctrl.isActive("default")).toBe(true);
    expect(ctrl.isActive("agents")).toBe(false);
  });
});
