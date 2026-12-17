import { describe, expect, it } from "vitest";
import { createOwnedWindowRegistry } from "./owned-window-registry.js";

interface FakeWindow {
  webContentsId: number;
  destroyed: boolean;
}

function createRegistry() {
  return createOwnedWindowRegistry<FakeWindow>({
    webContentsId: (window) => window.webContentsId,
    isDestroyed: (window) => window.destroyed,
  });
}

function fakeWindow(webContentsId: number): FakeWindow {
  return { webContentsId, destroyed: false };
}

describe("owned window registry", () => {
  it("returns only registered owned windows", () => {
    const registry = createRegistry();
    const primary = fakeWindow(1);
    const additional = fakeWindow(2);
    const popup = fakeWindow(99);

    registry.add(primary);
    registry.add(additional);

    expect(registry.windows()).toEqual([primary, additional]);
    expect(registry.windows()).not.toContain(popup);
  });

  it("returns the registered window from focused and rejects unregistered windows", () => {
    const registry = createRegistry();
    const owned = fakeWindow(1);
    const popup = fakeWindow(99);
    registry.add(owned);

    expect(registry.focused(owned)).toBe(owned);
    expect(registry.focused(popup)).toBeNull();
    expect(registry.focused(null)).toBeNull();
  });

  it("removes a window by webContentsId", () => {
    const registry = createRegistry();
    const first = fakeWindow(1);
    const second = fakeWindow(2);
    registry.add(first);
    registry.add(second);

    registry.remove(first.webContentsId);

    expect(registry.windows()).toEqual([second]);
    expect(registry.focused(first)).toBeNull();
  });

  it("filters destroyed windows and drops their registry entries", () => {
    const registry = createRegistry();
    const alive = fakeWindow(1);
    const destroyed = fakeWindow(2);
    registry.add(alive);
    registry.add(destroyed);

    destroyed.destroyed = true;
    expect(registry.windows()).toEqual([alive]);
    expect(registry.focused(destroyed)).toBeNull();

    destroyed.destroyed = false;
    expect(registry.windows()).toEqual([alive]);
  });

  it("never includes or focuses a popup that was never registered", () => {
    const registry = createRegistry();
    const owned = fakeWindow(1);
    const popup = fakeWindow(99);
    registry.add(owned);

    expect(registry.windows()).toEqual([owned]);
    expect(registry.focused(popup)).toBeNull();
    expect(registry.focused(owned)).toBe(owned);
  });
});
