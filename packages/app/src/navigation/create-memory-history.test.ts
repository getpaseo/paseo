import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface MemoryHistoryEntry {
  path: string;
  state: unknown;
  id: string;
}

interface MemoryHistory {
  readonly index: number;
  get(index: number): MemoryHistoryEntry | undefined;
  backIndex(target: { path: string }): number;
  push(entry: { path: string; state: unknown }): void;
  replace(entry: { path: string; state: unknown }): void;
  go(n: number): Promise<void> | undefined;
  listen(listener: () => void): () => void;
}

const require = createRequire(import.meta.url);
const forkModule = require("expo-router/build/fork/createMemoryHistory") as {
  createMemoryHistory: () => MemoryHistory;
};

interface BrowserEntry {
  state: unknown;
  path: string;
}

function installFakeHistoryWindow(options?: { goDelayMs?: number; skipGoPopState?: boolean }) {
  const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const originalLocationDescriptor = Object.getOwnPropertyDescriptor(globalThis, "location");

  let entries: BrowserEntry[] = [{ state: null, path: "/" }];
  let cursor = 0;
  let goDelayMs = options?.goDelayMs ?? 0;
  let skipGoPopState = options?.skipGoPopState ?? false;
  const listeners: Array<(event: PopStateEvent) => void> = [];

  const current = () => entries[cursor] ?? { state: null, path: "/" };

  const dispatchPopState = (state: unknown) => {
    const event = { type: "popstate", state } as unknown as PopStateEvent;
    for (const listener of listeners.slice()) {
      listener(event);
    }
  };

  const moveBy = (delta: number) => {
    const next = cursor + delta;
    if (next < 0 || next >= entries.length || next === cursor) {
      return;
    }
    cursor = next;
    dispatchPopState(current().state);
  };

  const locationObj = {
    get pathname() {
      return current().path.split("?")[0]?.split("#")[0] ?? "/";
    },
    get search() {
      const q = current().path.indexOf("?");
      if (q < 0) return "";
      const h = current().path.indexOf("#", q);
      return h >= 0 ? current().path.slice(q, h) : current().path.slice(q);
    },
    get hash() {
      const h = current().path.indexOf("#");
      return h >= 0 ? current().path.slice(h) : "";
    },
  };

  const fakeWindow = {
    location: locationObj,
    document: { title: "Paseo" },
    history: {
      get state() {
        return current().state;
      },
      pushState(state: unknown, _title: string, url?: string | URL | null) {
        const path = typeof url === "string" ? url : String(url ?? "/");
        entries = entries.slice(0, cursor + 1);
        entries.push({ state, path });
        cursor = entries.length - 1;
      },
      replaceState(state: unknown, _title: string, url?: string | URL | null) {
        const path = typeof url === "string" ? url : String(url ?? current().path);
        entries[cursor] = { state, path };
      },
      go(delta = 0) {
        if (skipGoPopState || delta === 0) {
          return;
        }
        if (goDelayMs > 0) {
          const delay = goDelayMs;
          setTimeout(() => moveBy(delta), delay);
        } else {
          queueMicrotask(() => moveBy(delta));
        }
      },
    },
    addEventListener(type: string, listener: (event: PopStateEvent) => void) {
      if (type === "popstate") {
        listeners.push(listener);
      }
    },
    removeEventListener(type: string, listener: (event: PopStateEvent) => void) {
      if (type !== "popstate") return;
      const idx = listeners.indexOf(listener);
      if (idx >= 0) {
        listeners.splice(idx, 1);
      }
    },
  };

  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: fakeWindow,
  });
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    writable: true,
    value: locationObj,
  });

  return {
    setGoDelayMs(ms: number) {
      goDelayMs = ms;
    },
    setSkipGoPopState(skip: boolean) {
      skipGoPopState = skip;
    },
    userNavigate(delta: number) {
      moveBy(delta);
    },
    dispatchPopStateAt(index: number) {
      cursor = index;
      dispatchPopState(current().state);
    },
    getEntries: () => entries.slice(),
    getCursor: () => cursor,
    getPath: () => current().path,
    getState: () => current().state as { id?: string } | null,
    getListenerCount: () => listeners.length,
    restore() {
      if (originalWindowDescriptor) {
        Object.defineProperty(globalThis, "window", originalWindowDescriptor);
      } else {
        Reflect.deleteProperty(globalThis, "window");
      }
      if (originalLocationDescriptor) {
        Object.defineProperty(globalThis, "location", originalLocationDescriptor);
      } else {
        Reflect.deleteProperty(globalThis, "location");
      }
    },
  };
}

describe("fork/createMemoryHistory", () => {
  let env: ReturnType<typeof installFakeHistoryWindow>;

  beforeEach(() => {
    vi.useFakeTimers();
    env = installFakeHistoryWindow();
  });

  afterEach(() => {
    env.restore();
    vi.useRealTimers();
  });

  it("settles programmatic go(-1) without firing external listener when popstate arrives after 250ms", async () => {
    env.setGoDelayMs(250);
    const history = forkModule.createMemoryHistory();
    const externalListener = vi.fn();
    const unsubscribe = history.listen(externalListener);

    history.replace({ path: "/h/srv/workspace/ws-a", state: { key: "a" } });
    history.push({ path: "/new", state: { key: "new" } });

    let settled = false;
    const goPromise = (async () => {
      await history.go(-1);
      settled = true;
    })();

    await vi.advanceTimersByTimeAsync(150);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(150);
    await goPromise;

    expect(settled).toBe(true);
    expect(externalListener).not.toHaveBeenCalled();
    expect(history.index).toBe(0);
    expect(env.getCursor()).toBe(0);

    history.replace({ path: "/h/srv/workspace/ws-b", state: { key: "b" } });
    expect(env.getPath()).toBe("/h/srv/workspace/ws-b");
    expect(history.get(0)?.path).toBe("/h/srv/workspace/ws-b");
    expect(history.index).toBe(0);

    unsubscribe();
  });

  it("handles a popstate arriving after the 1000ms wait (e.g. 1500ms) and writes replacement route on arrival", async () => {
    env.setGoDelayMs(1500);
    const history = forkModule.createMemoryHistory();
    const externalListener = vi.fn();
    const unsubscribe = history.listen(externalListener);

    history.replace({ path: "/h/srv/workspace/ws-a", state: { key: "a" } });
    history.push({ path: "/new", state: { key: "new" } });

    let settled = false;
    const goPromise = (async () => {
      await history.go(-1);
      settled = true;
    })();

    // Resolves at the 1000ms wait before popstate arrives at 1500ms.
    await vi.advanceTimersByTimeAsync(1000);
    await goPromise;
    expect(settled).toBe(true);

    // Replace runs immediately as useLinking does after await history.go(-1).
    history.replace({ path: "/h/srv/workspace/ws-b", state: { key: "b" } });

    // At 1500ms the browser's delayed popstate finally lands on entry 0 (ws-a).
    await vi.advanceTimersByTimeAsync(500);

    expect(externalListener).not.toHaveBeenCalled();
    expect(history.index).toBe(0);
    expect(env.getCursor()).toBe(0);
    expect(env.getPath()).toBe("/h/srv/workspace/ws-b");
    expect(history.get(0)?.path).toBe("/h/srv/workspace/ws-b");

    // Subsequent genuine Back/Forward still works cleanly.
    env.userNavigate(1);
    expect(externalListener).toHaveBeenCalledTimes(1);
    expect(history.index).toBe(1);

    env.userNavigate(-1);
    expect(externalListener).toHaveBeenCalledTimes(2);
    expect(history.index).toBe(0);
    expect(env.getPath()).toBe("/h/srv/workspace/ws-b");

    unsubscribe();
  });

  it("still delivers genuine user Back and Forward navigation including rapid clicks", async () => {
    const history = forkModule.createMemoryHistory();
    const seenIndices: number[] = [];
    const unsubscribe = history.listen(() => {
      seenIndices.push(history.index);
    });

    history.replace({ path: "/h/srv/workspace/ws-a", state: { key: "a" } });
    history.push({ path: "/h/srv/workspace/ws-b", state: { key: "b" } });
    history.push({ path: "/h/srv/workspace/ws-c", state: { key: "c" } });

    env.userNavigate(-1);
    env.userNavigate(-1);
    env.userNavigate(1);
    env.userNavigate(1);

    expect(seenIndices).toEqual([1, 0, 1, 2]);
    expect(env.getPath()).toBe("/h/srv/workspace/ws-c");

    unsubscribe();
  });

  it("delivers user Back when user presses Back while programmatic go is still pending", async () => {
    env.setGoDelayMs(250);
    const history = forkModule.createMemoryHistory();
    const seenPaths: string[] = [];
    const unsubscribe = history.listen(() => {
      seenPaths.push(env.getPath());
    });

    history.replace({ path: "/h/srv/workspace/ws-a", state: { key: "a" } });
    history.push({ path: "/h/srv/workspace/ws-b", state: { key: "b" } });
    history.push({ path: "/new", state: { key: "new" } });

    const goPromise = history.go(-1);
    await vi.advanceTimersByTimeAsync(250);
    await goPromise;
    expect(seenPaths).toEqual([]);

    // User jumps past ws-b to ws-a while go(-1) to ws-b is still pending.
    history.push({ path: "/settings", state: { key: "settings" } });
    const pendingGo = history.go(-1);
    const handledRejection = pendingGo?.catch((err: unknown) => err);

    env.dispatchPopStateAt(0);
    const err = await handledRejection;

    expect(err).toBeInstanceOf(Error);
    expect(seenPaths).toEqual(["/h/srv/workspace/ws-a"]);
    expect(history.index).toBe(0);

    unsubscribe();
  });

  it("never deadlocks or leaks stale pending targets across sequential go / push / replace calls", async () => {
    env.setGoDelayMs(250);
    const history = forkModule.createMemoryHistory();
    const externalListener = vi.fn();
    const unsubscribe = history.listen(externalListener);

    history.replace({ path: "/h/srv/workspace/ws-a", state: { key: "a" } });
    history.push({ path: "/h/srv/workspace/ws-b", state: { key: "b" } });
    history.push({ path: "/h/srv/workspace/ws-c", state: { key: "c" } });

    const firstGo = history.go(-1);
    await vi.advanceTimersByTimeAsync(250);
    await firstGo;
    const secondGo = history.go(-1);
    await vi.advanceTimersByTimeAsync(250);
    await secondGo;
    expect(externalListener).not.toHaveBeenCalled();
    expect(history.index).toBe(0);

    // Push interrupts an in-flight go and must not swallow a later genuine Back press.
    history.push({ path: "/h/srv/workspace/ws-d", state: { key: "d" } });
    const interruptedByPush = history.go(-1)?.catch((err: unknown) => err);
    history.push({ path: "/h/srv/workspace/ws-e", state: { key: "e" } });

    await vi.advanceTimersByTimeAsync(1100);
    expect(await interruptedByPush).toBeInstanceOf(Error);
    externalListener.mockClear();

    expect(env.getCursor()).toBeGreaterThan(0);
    env.userNavigate(-1);
    expect(externalListener).toHaveBeenCalledTimes(1);

    unsubscribe();
    expect(env.getListenerCount()).toBe(0);
  });

  it("handles a go() whose popstate never fires followed by replace, push, and another go()", async () => {
    const history = forkModule.createMemoryHistory();
    const externalListener = vi.fn();
    const unsubscribe = history.listen(externalListener);

    history.replace({ path: "/h/srv/workspace/ws-a", state: { key: "a" } });
    history.push({ path: "/schedules", state: { key: "schedules-1" } });

    env.setSkipGoPopState(true);
    const stalledGo = history.go(-1);
    expect(stalledGo).toBeDefined();
    await vi.advanceTimersByTimeAsync(1100);
    await stalledGo;

    history.replace({ path: "/h/srv/workspace/ws-b", state: { key: "b" } });
    history.push({ path: "/schedules", state: { key: "schedules-2" } });

    env.setSkipGoPopState(false);
    env.setGoDelayMs(0);
    await history.go(-1);

    expect(externalListener).not.toHaveBeenCalled();
    expect(env.getPath()).toBe("/h/srv/workspace/ws-b");

    unsubscribe();
  });
});
