import { describe, expect, it } from "vitest";
import { createOverlayRegistry } from "./overlays";

function keyEvent(key: string) {
  return {
    key,
    code: key,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    preventDefault() {},
    stopPropagation() {},
  };
}

describe("overlay keyboard ownership", () => {
  it("reports only focus-managing overlays above a layer", () => {
    const registry = createOverlayRegistry();
    const entry = (layer: number, manageFocus: boolean) => ({
      manageFocus,
      getLayer: () => layer,
      getKeys: () => [],
      onKeyDown: () => false,
    });
    registry.register(entry(20, true));
    registry.register(entry(30, false));
    expect(registry.hasFocusManagingOverlayAbove(0)).toBe(true);
    expect(registry.hasFocusManagingOverlayAbove(20)).toBe(false);
    registry.register(entry(40, true));
    expect(registry.hasFocusManagingOverlayAbove(20)).toBe(true);
  });

  it("offers a key only to the highest layer and consumes it once without DOM focus", () => {
    const registry = createOverlayRegistry();
    const calls: string[] = [];
    const remove = registry.register({
      manageFocus: true,
      getLayer: () => 20,
      getKeys: () => ["Escape"],
      onKeyDown: (event) => {
        calls.push(`modal:${event.key}`);
        return true;
      },
    });
    const removeMenu = registry.register({
      manageFocus: true,
      getLayer: () => 30,
      getKeys: () => ["Enter"],
      onKeyDown: (event) => {
        calls.push(`menu:${event.key}`);
        return event.key === "Enter";
      },
    });
    expect(registry.dispatch(keyEvent("Escape"))).toBe(false);
    expect(calls).toEqual(["menu:Escape"]);
    expect(registry.getKeys()).toEqual(["Enter"]);
    removeMenu();
    expect(registry.dispatch(keyEvent("Escape"))).toBe(true);
    expect(calls).toEqual(["menu:Escape", "modal:Escape"]);
    remove();
    expect(registry.dispatch(keyEvent("Escape"))).toBe(false);
  });

  it("falls through unhandled keys from non-focus-managing overlays while stopping at focus-managing barriers", () => {
    const registry = createOverlayRegistry();
    const calls: string[] = [];
    const newTabEntry = {
      manageFocus: false,
      getLayer: () => 0,
      getKeys: () => ["ArrowDown", "Enter"],
      onKeyDown: (event: ReturnType<typeof keyEvent>) => {
        calls.push(`newTab:${event.key}`);
        return event.key === "ArrowDown" || event.key === "Enter";
      },
    };
    const removeNewTab = registry.register(newTabEntry);
    const removeHoverCard = registry.register({
      manageFocus: false,
      getLayer: () => 1000,
      getKeys: () => ["Escape"],
      onKeyDown: (event) => {
        calls.push(`hoverCard:${event.key}`);
        return event.key === "Escape";
      },
    });

    // HoverCard handles Escape first, while ArrowDown/Enter fall through to NewTabPanel.
    expect(registry.getKeys()).toEqual(["Escape", "ArrowDown", "Enter"]);
    expect(registry.dispatch(keyEvent("ArrowDown"))).toBe(true);
    expect(calls).toEqual(["hoverCard:ArrowDown", "newTab:ArrowDown"]);
    expect(registry.dispatch(keyEvent("Escape"))).toBe(true);
    expect(calls).toEqual(["hoverCard:ArrowDown", "newTab:ArrowDown", "hoverCard:Escape"]);

    // Subscribers also hear key updates from active non-blocked lower overlays.
    const observed: string[][] = [];
    const unsubscribe = registry.subscribe(() => observed.push([...registry.getKeys()]));
    registry.notifyKeysChanged(newTabEntry);
    expect(observed).toEqual([["Escape", "ArrowDown", "Enter"]]);

    // A focus-managing overlay (Menu) sits between HoverCard and NewTabPanel and acts as a barrier.
    const removeMenu = registry.register({
      manageFocus: true,
      getLayer: () => 500,
      getKeys: () => ["Space"],
      onKeyDown: (event) => {
        calls.push(`menu:${event.key}`);
        return event.key === "Space";
      },
    });
    expect(registry.getKeys()).toEqual(["Escape", "Space"]);
    calls.length = 0;
    expect(registry.dispatch(keyEvent("ArrowDown"))).toBe(false);
    expect(calls).toEqual(["hoverCard:ArrowDown", "menu:ArrowDown"]);

    observed.length = 0;
    registry.notifyKeysChanged(newTabEntry);
    expect(observed).toEqual([]);

    unsubscribe();
    removeMenu();
    removeHoverCard();
    removeNewTab();
  });
});

describe("overlay registration lifecycle", () => {
  it("uses the newest registration at equal layers and ignores composition", () => {
    const registry = createOverlayRegistry();
    const calls: string[] = [];
    const firstEntry = {
      manageFocus: true,
      getLayer: () => 20,
      getKeys: () => ["Escape"],
      onKeyDown: () => {
        calls.push("first");
        return true;
      },
    };
    const secondEntry = {
      manageFocus: true,
      getLayer: () => 20,
      getKeys: () => ["Enter"],
      onKeyDown: () => {
        calls.push("second");
        return true;
      },
    };
    const first = registry.register(firstEntry);
    const second = registry.register(secondEntry);
    expect(registry.getTop()).toBe(secondEntry);
    expect(registry.dispatch({ ...keyEvent("Enter"), isComposing: true })).toBe(false);
    expect(calls).toEqual([]);
    expect(registry.dispatch(keyEvent("Enter"))).toBe(true);
    expect(calls).toEqual(["second"]);
    second();
    expect(registry.getTop()).toBe(firstEntry);
    expect(registry.dispatch(keyEvent("Escape"))).toBe(true);
    expect(calls).toEqual(["second", "first"]);
    first();
  });

  it("notifies subscribers when top key ownership changes", () => {
    const registry = createOverlayRegistry();
    const observed: string[][] = [];
    const unsubscribe = registry.subscribe(() => observed.push([...registry.getKeys()]));
    const release = registry.register({
      manageFocus: true,
      getLayer: () => 20,
      getKeys: () => ["Enter"],
      onKeyDown: () => false,
    });
    release();
    release();
    unsubscribe();
    expect(observed).toEqual([["Enter"], []]);
  });
});
