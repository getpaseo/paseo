import { describe, expect, it } from "vitest";
import type { PluginOverlayProps } from "@getpaseo/plugin/client";
import { createPluginOverlayStore } from "./store";

const Box = (_p: PluginOverlayProps) => null;
const Menu = (_p: PluginOverlayProps) => null;

function setup() {
  const pending = new Set<() => void>();
  const store = createPluginOverlayStore((run) => {
    pending.add(run);
    return () => pending.delete(run);
  });
  const flush = () => {
    const runs = [...pending];
    pending.clear();
    for (const run of runs) run();
  };
  const mounted = () =>
    store
      .getSnapshot()
      .map(({ serverId, pluginId, Component }) => ({ serverId, pluginId, Component }));
  return { store, flush, mounted };
}

describe("plugin overlay store", () => {
  it("defers mount, stacks newest last, closes idempotently, cancels pre-mount, notifies, and validates", () => {
    const { store, flush, mounted } = setup();
    const snapshots: unknown[] = [];
    const unsub = store.subscribe(() => snapshots.push(store.getSnapshot()));

    const first = store.open({ serverId: "host", pluginId: "todo", Component: Box });
    expect(mounted()).toEqual([]);
    flush();
    store.open({ serverId: "host", pluginId: "todo", Component: Menu });
    flush();
    expect(mounted()).toEqual([
      { serverId: "host", pluginId: "todo", Component: Box },
      { serverId: "host", pluginId: "todo", Component: Menu },
    ]);

    first.close();
    first.close();
    expect(mounted()).toEqual([{ serverId: "host", pluginId: "todo", Component: Menu }]);
    store.getSnapshot()[0]?.close();
    expect(mounted()).toEqual([]);

    store.open({ serverId: "host", pluginId: "todo", Component: Box }).close();
    flush();
    expect(mounted()).toEqual([]);

    unsub();
    expect(snapshots).toHaveLength(4);
    expect(snapshots[0]).not.toBe(snapshots[1]);

    expect(() =>
      store.open({ serverId: "host", pluginId: "todo", Component: "Box" as unknown as typeof Box }),
    ).toThrow("Plugin overlay needs a component");
  });
});
