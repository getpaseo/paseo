import { describe, expect, it, vi } from "vitest";
import type { KeyboardInputEvent } from "@/keyboard";
import { createMenuKeyboardController, type MenuItemRegistration } from "./menu-keyboard";

function keyEvent(
  key: string,
  overrides: Partial<KeyboardInputEvent> = {},
): KeyboardInputEvent & { prevented: boolean; stopped: boolean } {
  const event = {
    key,
    code: key,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    prevented: false,
    stopped: false,
    preventDefault() {
      event.prevented = true;
    },
    stopPropagation() {
      event.stopped = true;
    },
    ...overrides,
  };
  return event;
}

function makeItem(
  overrides: Partial<MenuItemRegistration> & { id: string; depth?: number },
): MenuItemRegistration & { focusCount: number; activateCount: number; openSubCount: number } {
  const item = {
    id: overrides.id,
    optionId: overrides.optionId ?? `opt-${overrides.id}`,
    depth: overrides.depth ?? 0,
    disabled: overrides.disabled ?? false,
    subPageId: overrides.subPageId ?? null,
    focusCount: 0,
    activateCount: 0,
    openSubCount: 0,
    activate() {
      item.activateCount += 1;
      overrides.activate?.();
    },
    openSub: overrides.subPageId
      ? () => {
          item.openSubCount += 1;
          overrides.openSub?.();
        }
      : overrides.openSub,
    focus() {
      item.focusCount += 1;
      overrides.focus?.();
    },
    getNode: overrides.getNode ?? (() => null),
  };
  return item;
}

describe("createMenuKeyboardController", () => {
  it("auto-selects first enabled item on root place, skips disabled items, wraps, and supports Home/End", () => {
    let openPath: string[] = [];
    const controller = createMenuKeyboardController({
      hasFocusedTextInput: () => false,
      getOpenPath: () => openPath,
      closeSub: (depth) => {
        openPath = openPath.slice(0, depth);
      },
      cancelHoverTimers: () => {},
    });

    const disabled0 = makeItem({ id: "d0", disabled: true });
    const a = makeItem({ id: "a" });
    const disabledMid = makeItem({ id: "dm", disabled: true });
    const b = makeItem({ id: "b" });
    const c = makeItem({ id: "c" });

    controller.registerItem(disabled0);
    controller.registerItem(a);
    controller.registerItem(disabledMid);
    controller.registerItem(b);
    controller.registerItem(c);

    controller.onPagePlaced(0, true);
    expect(controller.getSnapshot().activeItemId).toBe("a");
    expect(a.focusCount).toBe(1);

    // ArrowDown skips disabledMid -> b -> c -> wraps to a.
    expect(controller.handleKeyDown(keyEvent("ArrowDown"))).toBe(true);
    expect(controller.getSnapshot().activeItemId).toBe("b");
    expect(controller.handleKeyDown(keyEvent("ArrowDown"))).toBe(true);
    expect(controller.getSnapshot().activeItemId).toBe("c");
    expect(controller.handleKeyDown(keyEvent("ArrowDown"))).toBe(true);
    expect(controller.getSnapshot().activeItemId).toBe("a");

    // ArrowUp wraps to c.
    expect(controller.handleKeyDown(keyEvent("ArrowUp"))).toBe(true);
    expect(controller.getSnapshot().activeItemId).toBe("c");

    // Home -> a, End -> c.
    expect(controller.handleKeyDown(keyEvent("Home"))).toBe(true);
    expect(controller.getSnapshot().activeItemId).toBe("a");
    expect(controller.handleKeyDown(keyEvent("End"))).toBe(true);
    expect(controller.getSnapshot().activeItemId).toBe("c");

    // Enter and Space activate active item once and ignore repeat.
    expect(controller.handleKeyDown(keyEvent("Enter"))).toBe(true);
    expect(c.activateCount).toBe(1);
    expect(controller.handleKeyDown(keyEvent(" "))).toBe(true);
    expect(c.activateCount).toBe(2);
    expect(controller.handleKeyDown(keyEvent("Enter", { repeat: true }))).toBe(true);
    expect(c.activateCount).toBe(2);
  });

  it("orders dynamically inserted items using synchronous measureInWindow coordinates (GPUI path)", () => {
    const controller = createMenuKeyboardController({
      hasFocusedTextInput: () => false,
      getOpenPath: () => [],
      closeSub: () => {},
      cancelHoverTimers: () => {},
    });

    const nodeAt = (y: number) => ({
      measureInWindow(cb: (x: number, y: number, w: number, h: number) => void) {
        cb(0, y, 200, 32);
      },
    });

    const first = makeItem({ id: "first", getNode: () => nodeAt(100) });
    const third = makeItem({ id: "third", getNode: () => nodeAt(164) });
    controller.registerItem(first);
    controller.registerItem(third);
    controller.onPagePlaced(0, true);
    expect(controller.getSnapshot().activeItemId).toBe("first");

    // Mount a middle item later with y between first and third.
    const second = makeItem({ id: "second", getNode: () => nodeAt(132) });
    controller.registerItem(second);

    controller.handleKeyDown(keyEvent("ArrowDown"));
    expect(controller.getSnapshot().activeItemId).toBe("second");
    controller.handleKeyDown(keyEvent("ArrowDown"));
    expect(controller.getSnapshot().activeItemId).toBe("third");
  });

  it("opens submenus on ArrowRight/Enter, focuses first enabled submenu item, and closes on ArrowLeft restoring parent trigger", () => {
    let openPath: string[] = [];
    const closeSub = vi.fn((depth: number) => {
      openPath = openPath.slice(0, depth);
    });
    const cancelHoverTimers = vi.fn();

    const controller = createMenuKeyboardController({
      hasFocusedTextInput: () => false,
      getOpenPath: () => openPath,
      closeSub,
      cancelHoverTimers,
    });

    const rootItem = makeItem({ id: "root-0", depth: 0 });
    const subTrigger = makeItem({
      id: "sub-trigger",
      depth: 0,
      subPageId: "sub1",
      openSub: () => {
        openPath = ["sub1"];
      },
    });
    const subDisabled = makeItem({ id: "sub-disabled", depth: 1, disabled: true });
    const subFirst = makeItem({ id: "sub-first", depth: 1 });
    const subSecond = makeItem({ id: "sub-second", depth: 1 });

    controller.registerItem(rootItem);
    controller.registerItem(subTrigger);
    controller.onPagePlaced(0, true);

    controller.handleKeyDown(keyEvent("ArrowDown"));
    expect(controller.getSnapshot().activeItemId).toBe("sub-trigger");

    // ArrowRight opens submenu and queues initial focus for depth 1.
    expect(controller.handleKeyDown(keyEvent("ArrowRight"))).toBe(true);
    expect(subTrigger.openSubCount).toBe(1);
    expect(openPath).toEqual(["sub1"]);

    // Submenu items mount and surface places -> focuses first enabled submenu item.
    const unregSubDisabled = controller.registerItem(subDisabled);
    const unregSubFirst = controller.registerItem(subFirst);
    const unregSubSecond = controller.registerItem(subSecond);
    controller.onPagePlaced(1, true, "sub1");
    expect(controller.getSnapshot().activeDepth).toBe(1);
    expect(controller.getSnapshot().activeItemId).toBe("sub-first");
    expect(subFirst.focusCount).toBe(1);

    controller.handleKeyDown(keyEvent("ArrowDown"));
    expect(controller.getSnapshot().activeItemId).toBe("sub-second");

    // ArrowLeft closes depth 0 submenu and restores focus to sub-trigger.
    expect(controller.handleKeyDown(keyEvent("ArrowLeft"))).toBe(true);
    expect(closeSub).toHaveBeenCalledWith(0);
    unregSubDisabled();
    unregSubFirst();
    unregSubSecond();
    controller.onPageUnmounted(1, "sub1");

    expect(controller.getSnapshot().activeDepth).toBe(0);
    expect(controller.getSnapshot().activeItemId).toBe("sub-trigger");
    expect(subTrigger.focusCount).toBe(2);
  });

  it("defers keyboard navigation and initial focus when a text input inside the menu holds focus", () => {
    let textFocused = true;
    const controller = createMenuKeyboardController({
      hasFocusedTextInput: () => textFocused,
      getOpenPath: () => [],
      closeSub: () => {},
      cancelHoverTimers: () => {},
    });

    const item = makeItem({ id: "submit" });
    controller.registerItem(item);
    controller.onPagePlaced(0, true);

    expect(controller.getSnapshot().activeItemId).toBeNull();
    expect(item.focusCount).toBe(0);
    expect(controller.handleKeyDown(keyEvent(" "))).toBe(false);
    expect(controller.handleKeyDown(keyEvent("Enter"))).toBe(false);
    expect(controller.handleKeyDown(keyEvent("ArrowDown"))).toBe(false);

    // Once text input blurs, keyboard nav works normally.
    textFocused = false;
    expect(controller.handleKeyDown(keyEvent("ArrowDown"))).toBe(true);
    expect(controller.getSnapshot().activeItemId).toBe("submit");
  });

  it("coordinates pointer hover and keyboard navigation without stale stationary hover fights", () => {
    let openPath = ["sub1"];
    const closeSub = vi.fn((depth: number) => {
      openPath = openPath.slice(0, depth);
    });
    const controller = createMenuKeyboardController({
      hasFocusedTextInput: () => false,
      getOpenPath: () => openPath,
      closeSub,
      cancelHoverTimers: () => {},
    });

    const a = makeItem({ id: "a", subPageId: "sub1", openSub: () => {} });
    const b = makeItem({ id: "b" });
    controller.registerItem(a);
    controller.registerItem(b);
    controller.onPagePlaced(0, true);

    // Pointer move to b updates active item and switches to pointer mode.
    controller.onItemPointerMove(0, "b", { x: 20, y: 40 });
    expect(controller.getSnapshot()).toEqual({
      activeItemId: "b",
      activeDepth: 0,
      interactionMode: "pointer",
      itemFocusOwned: true,
    });

    // Stationary pointer at exact same coordinates does not overwrite keyboard move.
    controller.handleKeyDown(keyEvent("ArrowUp"));
    expect(controller.getSnapshot()).toEqual({
      activeItemId: "a",
      activeDepth: 0,
      interactionMode: "keyboard",
      itemFocusOwned: true,
    });
    expect(closeSub).toHaveBeenCalledWith(0);

    controller.onItemPointerMove(0, "b", { x: 20, y: 40 });
    expect(controller.getSnapshot().activeItemId).toBe("a");
    expect(controller.getSnapshot().interactionMode).toBe("keyboard");

    // Moving pointer to new coordinates re-engages pointer mode.
    controller.onItemPointerMove(0, "b", { x: 21, y: 40 });
    expect(controller.getSnapshot().activeItemId).toBe("b");
    expect(controller.getSnapshot().interactionMode).toBe("pointer");
  });

  it("cancels pending hover timers on ArrowDown even when no submenu is open yet", () => {
    const cancelHoverTimers = vi.fn();
    const controller = createMenuKeyboardController({
      hasFocusedTextInput: () => false,
      getOpenPath: () => [],
      closeSub: () => {},
      cancelHoverTimers,
      scheduleMicrotask: (cb) => cb(),
    });

    controller.registerItem(makeItem({ id: "sub", subPageId: "sub1", openSub: () => {} }));
    controller.registerItem(makeItem({ id: "next" }));
    controller.onPagePlaced(0, true);
    cancelHoverTimers.mockClear();

    expect(controller.handleKeyDown(keyEvent("ArrowDown"))).toBe(true);
    expect(cancelHoverTimers).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().activeItemId).toBe("next");
  });

  it("releases item focus ownership when focus blurs to a non-item control so Enter does not activate a menu item", () => {
    const controller = createMenuKeyboardController({
      hasFocusedTextInput: () => false,
      getOpenPath: () => [],
      closeSub: () => {},
      cancelHoverTimers: () => {},
      scheduleMicrotask: (cb) => cb(),
    });

    const subTrigger = makeItem({ id: "sources", subPageId: "sources-page", openSub: () => {} });
    controller.registerItem(subTrigger);
    controller.onPagePlaced(0, true);
    expect(controller.getSnapshot().itemFocusOwned).toBe(true);

    // User Tabs away from the menu item onto an embedded control (e.g. a segmented button).
    controller.onItemBlur(0, "sources");
    expect(controller.getSnapshot().itemFocusOwned).toBe(false);
    expect(controller.getSnapshot().activeItemId).toBeNull();
    expect(controller.handleKeyDown(keyEvent("Enter"))).toBe(false);
    expect(controller.handleKeyDown(keyEvent(" "))).toBe(false);
    expect(controller.handleKeyDown(keyEvent("ArrowRight"))).toBe(false);
    expect(subTrigger.openSubCount).toBe(0);
    expect(subTrigger.activateCount).toBe(0);
  });

  it("ArrowLeft restores focus to the hovered sibling trigger rather than an earlier keyboard-opened sibling", () => {
    let openPath: string[] = [];
    const controller = createMenuKeyboardController({
      hasFocusedTextInput: () => false,
      getOpenPath: () => openPath,
      closeSub: (depth) => {
        openPath = openPath.slice(0, depth);
      },
      cancelHoverTimers: () => {},
      scheduleMicrotask: (cb) => cb(),
    });

    const hostTrigger = makeItem({
      id: "host",
      depth: 0,
      subPageId: "host-page",
      openSub: () => {
        openPath = ["host-page"];
      },
    });
    const sourcesTrigger = makeItem({
      id: "sources",
      depth: 0,
      subPageId: "sources-page",
      openSub: () => {
        openPath = ["sources-page"];
      },
    });
    controller.registerItem(hostTrigger);
    controller.registerItem(sourcesTrigger);
    controller.onPagePlaced(0, true);

    // Open Host via keyboard, then close via ArrowLeft.
    controller.handleKeyDown(keyEvent("ArrowRight"));
    const unregHostChild = controller.registerItem(makeItem({ id: "host-child", depth: 1 }));
    controller.onPagePlaced(1, true, "host-page");
    controller.handleKeyDown(keyEvent("ArrowLeft"));
    unregHostChild();
    controller.onPageUnmounted(1, "host-page");
    expect(controller.getSnapshot().activeItemId).toBe("host");

    // Hover Sources to open it, move pointer onto a child inside Sources, then press ArrowLeft.
    openPath = ["sources-page"];
    const sourcesChild = makeItem({ id: "sources-child", depth: 1 });
    controller.registerItem(sourcesChild);
    controller.onPagePlaced(1, true, "sources-page");
    controller.onItemPointerMove(1, "sources-child", { x: 250, y: 120 });
    expect(controller.getSnapshot().activeItemId).toBe("sources-child");

    expect(controller.handleKeyDown(keyEvent("ArrowLeft"))).toBe(true);
    expect(controller.getSnapshot().activeDepth).toBe(0);
    expect(controller.getSnapshot().activeItemId).toBe("sources");
  });

  it("preserves pending keyboard focus when switching directly from one sibling flyout to another at the same depth", () => {
    let openPath: string[] = [];
    const controller = createMenuKeyboardController({
      hasFocusedTextInput: () => false,
      getOpenPath: () => openPath,
      closeSub: (depth) => {
        openPath = openPath.slice(0, depth);
      },
      cancelHoverTimers: () => {},
      scheduleMicrotask: (cb) => cb(),
    });

    const hostTrigger = makeItem({
      id: "host",
      depth: 0,
      subPageId: "host-page",
      openSub: () => {
        openPath = ["host-page"];
      },
    });
    const sourcesTrigger = makeItem({
      id: "sources",
      depth: 0,
      subPageId: "sources-page",
      openSub: () => {
        openPath = ["sources-page"];
      },
    });
    controller.registerItem(hostTrigger);
    controller.registerItem(sourcesTrigger);
    controller.onPagePlaced(0, true);

    // Hover opens Host at depth 1 while focus stays on depth 0.
    openPath = ["host-page"];
    const unregHostChild = controller.registerItem(makeItem({ id: "host-child", depth: 1 }));
    controller.onPagePlaced(1, true, "host-page");

    // Pointer moves onto sibling Sources and user immediately presses ArrowRight.
    controller.onItemPointerMove(0, "sources", { x: 40, y: 80 });
    expect(controller.handleKeyDown(keyEvent("ArrowRight"))).toBe(true);
    expect(openPath).toEqual(["sources-page"]);

    // React swaps flyouts at depth 1: Sources registers items in layout effect, Host unmounts in
    // passive effect, then Sources finishes placement.
    unregHostChild();
    const sourcesChild = makeItem({ id: "sources-child", depth: 1 });
    controller.registerItem(sourcesChild);
    controller.onPageUnmounted(1, "host-page");
    controller.onPagePlaced(1, true, "sources-page");

    expect(controller.getSnapshot().activeDepth).toBe(1);
    expect(controller.getSnapshot().activeItemId).toBe("sources-child");
    expect(sourcesChild.focusCount).toBe(1);
  });

  it("closes an empty submenu on ArrowLeft even when focus stayed on the parent trigger", () => {
    let openPath: string[] = [];
    const closeSub = vi.fn((depth: number) => {
      openPath = openPath.slice(0, depth);
    });
    const controller = createMenuKeyboardController({
      hasFocusedTextInput: () => false,
      getOpenPath: () => openPath,
      closeSub,
      cancelHoverTimers: () => {},
      scheduleMicrotask: (cb) => cb(),
    });

    const archivedTrigger = makeItem({
      id: "archived",
      depth: 0,
      subPageId: "archived-page",
      openSub: () => {
        openPath = ["archived-page"];
      },
    });
    controller.registerItem(archivedTrigger);
    controller.onPagePlaced(0, true);
    expect(controller.getSnapshot().activeItemId).toBe("archived");

    // ArrowRight opens the empty submenu (only a non-focusable hint renders, no registered items).
    expect(controller.handleKeyDown(keyEvent("ArrowRight"))).toBe(true);
    expect(openPath).toEqual(["archived-page"]);
    controller.onPagePlaced(1, true, "archived-page");
    expect(controller.getSnapshot().activeDepth).toBe(0);
    expect(controller.getSnapshot().activeItemId).toBe("archived");

    // ArrowLeft closes the open empty submenu and keeps focus on the parent trigger.
    expect(controller.handleKeyDown(keyEvent("ArrowLeft"))).toBe(true);
    expect(closeSub).toHaveBeenCalledWith(0);
    expect(openPath).toEqual([]);
    expect(controller.getSnapshot().activeDepth).toBe(0);
    expect(controller.getSnapshot().activeItemId).toBe("archived");
  });

  it("keeps two menu controller instances completely isolated", () => {
    const first = createMenuKeyboardController({
      hasFocusedTextInput: () => false,
      getOpenPath: () => [],
      closeSub: () => {},
      cancelHoverTimers: () => {},
    });
    const second = createMenuKeyboardController({
      hasFocusedTextInput: () => false,
      getOpenPath: () => [],
      closeSub: () => {},
      cancelHoverTimers: () => {},
    });

    first.registerItem(makeItem({ id: "same-id" }));
    second.registerItem(makeItem({ id: "same-id" }));
    first.onPagePlaced(0, true);

    expect(first.getSnapshot().activeItemId).toBe("same-id");
    expect(second.getSnapshot().activeItemId).toBeNull();
  });
});
