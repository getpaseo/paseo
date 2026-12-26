import { describe, expect, test } from "vitest";
import {
  bindNetworkChangeSources,
  browserConnectionSource,
  browserOnlineSource,
  createNetworkTransitionFilter,
} from "./model";

class FakeEventTarget {
  private listeners = new Map<string, Set<() => void>>();
  type?: string;
  effectiveType?: string;

  addEventListener(type: string, listener: () => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) listener();
  }

  listenerCount(): number {
    let count = 0;
    for (const set of this.listeners.values()) count += set.size;
    return count;
  }
}

describe("createNetworkTransitionFilter", () => {
  test("reports coming back online and switching networks, not going offline", () => {
    let changes = 0;
    const kinds: Array<string | undefined> = [];
    const onState = createNetworkTransitionFilter((kind) => {
      changes += 1;
      kinds.push(kind);
    });

    onState({ isConnected: true, type: "WIFI" }); // baseline
    expect(changes).toBe(0);
    onState({ isConnected: true, type: "WIFI" }); // same network
    expect(changes).toBe(0);
    onState({ isConnected: false, type: "NONE" }); // lost the network
    expect(changes).toBe(0);
    onState({ isConnected: true, type: "CELLULAR" }); // back online
    expect(changes).toBe(1);
    onState({ isConnected: true, type: "WIFI" }); // switched while online
    expect(changes).toBe(2);
    expect(kinds).toEqual(["switch", "switch"]);
  });

  test("an unknown connectivity state is never a change", () => {
    let changes = 0;
    const onState = createNetworkTransitionFilter(() => (changes += 1));
    onState({ isConnected: null, type: null });
    onState({ isConnected: null, type: "WIFI" });
    expect(changes).toBe(0);
  });
});

describe("browser sources", () => {
  test("the window's online event is a change", () => {
    const win = new FakeEventTarget();
    let changes = 0;
    const kinds: Array<string | undefined> = [];
    const unbind = bindNetworkChangeSources([browserOnlineSource(win)], (kind) => {
      changes += 1;
      kinds.push(kind);
    });
    win.emit("online");
    expect(changes).toBe(1);
    expect(kinds).toEqual(["switch"]);
    unbind();
    win.emit("online");
    expect(changes).toBe(1);
    expect(win.listenerCount()).toBe(0);
  });

  test("a connection change counts only when the network type or estimate moved", () => {
    const connection = new FakeEventTarget();
    connection.type = "wifi";
    connection.effectiveType = "4g";
    const kinds: Array<string | undefined> = [];
    const unbind = bindNetworkChangeSources([browserConnectionSource(connection)], (kind) =>
      kinds.push(kind),
    );
    connection.emit("change"); // nothing moved
    expect(kinds).toEqual([]);
    connection.type = "cellular";
    connection.emit("change");
    // A bandwidth estimate change alone never gets the short network-switch windows.
    connection.effectiveType = "3g";
    connection.emit("change");
    expect(kinds).toEqual(["switch", "check"]);
    unbind();
    expect(connection.listenerCount()).toBe(0);
  });

  test("missing browser APIs bind nothing", () => {
    const unbind = bindNetworkChangeSources(
      [browserOnlineSource(undefined), browserConnectionSource(undefined)],
      () => {
        throw new Error("no events expected");
      },
    );
    unbind();
  });
});
