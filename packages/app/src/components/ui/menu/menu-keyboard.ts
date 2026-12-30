import { createContext, useContext, useSyncExternalStore } from "react";
import type { KeyboardInputEvent } from "@/keyboard";

export const MENU_OVERLAY_KEYS = [
  "Escape",
  "ArrowDown",
  "ArrowUp",
  "ArrowRight",
  "ArrowLeft",
  "Home",
  "End",
  "Enter",
  "Space",
  " ",
] as const;

export type MenuInteractionMode = "keyboard" | "pointer";

export interface MenuPointerPoint {
  x: number;
  y: number;
}

export interface MenuItemRegistration {
  id: string;
  optionId: string;
  depth: number;
  disabled: boolean;
  subPageId: string | null;
  activate: () => void;
  openSub?: () => void;
  focus: () => void;
  getNode: () => unknown;
}

export interface MenuKeyboardSnapshot {
  activeItemId: string | null;
  activeDepth: number;
  interactionMode: MenuInteractionMode;
}

export interface MenuKeyboardControllerOptions {
  hasFocusedTextInput: () => boolean;
  getOpenPath: () => readonly string[];
  closeSub: (depth: number) => void;
  cancelHoverTimers: () => void;
  onActiveItemChanged?: (depth: number, item: MenuItemRegistration) => void;
}

interface StoredMenuItem extends MenuItemRegistration {
  order: number;
}

interface DocumentComparableNode {
  compareDocumentPosition(other: unknown): number;
}

interface MeasurableMenuNode {
  measureInWindow(callback: (x: number, y: number, width: number, height: number) => void): void;
}

const DOCUMENT_POSITION_PRECEDING = 2;
const DOCUMENT_POSITION_FOLLOWING = 4;

function isDocumentComparable(value: unknown): value is DocumentComparableNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Partial<DocumentComparableNode>).compareDocumentPosition === "function"
  );
}

function isMeasurable(value: unknown): value is MeasurableMenuNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Partial<MeasurableMenuNode>).measureInWindow === "function"
  );
}

function measureSync(
  node: MeasurableMenuNode,
): { x: number; y: number; width: number; height: number } | null {
  let measured: { x: number; y: number; width: number; height: number } | null = null;
  node.measureInWindow((x, y, width, height) => {
    measured = { x, y, width, height };
  });
  return measured;
}

/**
 * Orders menu items within a page by actual tree/visual position across platforms without
 * scraping the DOM:
 * 1. DOM document order when nodes expose `compareDocumentPosition` (web / Electron / jsdom).
 * 2. Window layout coordinates when nodes expose synchronous `measureInWindow` (GPUI native).
 * 3. Registration sequence order as a deterministic fallback before layout settles.
 */
export function compareMenuItems(a: StoredMenuItem, b: StoredMenuItem): number {
  const nodeA = a.getNode();
  const nodeB = b.getNode();

  if (isDocumentComparable(nodeA) && isDocumentComparable(nodeB) && nodeA !== nodeB) {
    const position = nodeA.compareDocumentPosition(nodeB);
    if ((position & DOCUMENT_POSITION_FOLLOWING) !== 0) return -1;
    if ((position & DOCUMENT_POSITION_PRECEDING) !== 0) return 1;
  }

  if (isMeasurable(nodeA) && isMeasurable(nodeB) && nodeA !== nodeB) {
    const rectA = measureSync(nodeA);
    const rectB = measureSync(nodeB);
    if (
      rectA &&
      rectB &&
      (rectA.width > 0 || rectA.height > 0) &&
      (rectB.width > 0 || rectB.height > 0)
    ) {
      if (Math.abs(rectA.y - rectB.y) > 1) {
        return rectA.y - rectB.y;
      }
      if (Math.abs(rectA.x - rectB.x) > 1) {
        return rectA.x - rectB.x;
      }
    }
  }

  return a.order - b.order;
}

export interface MenuKeyboardController {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => MenuKeyboardSnapshot;
  registerItem: (item: MenuItemRegistration) => () => void;
  onPagePlaced: (depth: number, autoFocusEnabled: boolean) => void;
  onPageUnmounted: (depth: number) => void;
  onItemFocus: (depth: number, id: string) => void;
  onItemPointerMove: (depth: number, id: string, point: MenuPointerPoint | null) => void;
  handleKeyDown: (event: KeyboardInputEvent) => boolean;
}

export function createMenuKeyboardController(
  options: MenuKeyboardControllerOptions,
): MenuKeyboardController {
  const itemsByDepth = new Map<number, Map<string, StoredMenuItem>>();
  const placedDepths = new Set<number>();
  const openerItemIdByDepth = new Map<number, string>();
  const listeners = new Set<() => void>();

  let nextOrder = 0;
  let activeItemId: string | null = null;
  let activeDepth = 0;
  let interactionMode: MenuInteractionMode = "keyboard";
  let didInitialRootFocus = false;
  let pendingSubmenuFocusDepth: number | null = null;
  let pendingSubmenuFlushScheduled = false;
  let lastPointerPoint: MenuPointerPoint | null = null;
  let snapshot: MenuKeyboardSnapshot = {
    activeItemId,
    activeDepth,
    interactionMode,
  };

  function emitIfChanged(): void {
    if (
      snapshot.activeItemId === activeItemId &&
      snapshot.activeDepth === activeDepth &&
      snapshot.interactionMode === interactionMode
    ) {
      return;
    }
    snapshot = { activeItemId, activeDepth, interactionMode };
    for (const listener of listeners) {
      listener();
    }
  }

  function getEnabledItems(depth: number): StoredMenuItem[] {
    const pageItems = itemsByDepth.get(depth);
    if (!pageItems || pageItems.size === 0) return [];
    const enabled: StoredMenuItem[] = [];
    for (const item of pageItems.values()) {
      if (!item.disabled) enabled.push(item);
    }
    enabled.sort(compareMenuItems);
    return enabled;
  }

  function getItem(depth: number, id: string | null): StoredMenuItem | null {
    if (id === null) return null;
    return itemsByDepth.get(depth)?.get(id) ?? null;
  }

  function selectAndFocusItem(item: StoredMenuItem, notifyScroll: boolean): void {
    activeDepth = item.depth;
    activeItemId = item.id;
    if (item.depth === 0) {
      didInitialRootFocus = true;
    }
    if (pendingSubmenuFocusDepth === item.depth) {
      pendingSubmenuFocusDepth = null;
    }
    emitIfChanged();
    item.focus();
    if (notifyScroll) {
      options.onActiveItemChanged?.(item.depth, item);
    }
  }

  function focusFirstEnabledInDepth(depth: number): boolean {
    if (options.hasFocusedTextInput()) return false;
    const first = getEnabledItems(depth)[0];
    if (!first) return false;
    selectAndFocusItem(first, false);
    return true;
  }

  function schedulePendingSubmenuFocus(): void {
    if (pendingSubmenuFlushScheduled) return;
    pendingSubmenuFlushScheduled = true;
    queueMicrotask(() => {
      pendingSubmenuFlushScheduled = false;
      if (pendingSubmenuFocusDepth === null) return;
      if (!placedDepths.has(pendingSubmenuFocusDepth)) return;
      if (focusFirstEnabledInDepth(pendingSubmenuFocusDepth)) {
        pendingSubmenuFocusDepth = null;
      }
    });
  }

  function openSubmenuFromKeyboard(item: StoredMenuItem): void {
    if (!item.subPageId || !item.openSub) return;
    interactionMode = "keyboard";
    options.cancelHoverTimers();
    openerItemIdByDepth.set(item.depth, item.id);
    const childDepth = item.depth + 1;
    const openPath = options.getOpenPath();
    if (openPath[item.depth] === item.subPageId && getEnabledItems(childDepth).length > 0) {
      pendingSubmenuFocusDepth = null;
      focusFirstEnabledInDepth(childDepth);
      return;
    }
    pendingSubmenuFocusDepth = childDepth;
    emitIfChanged();
    item.openSub();
  }

  function resolveParentTrigger(
    parentDepth: number,
    closedPageId: string | null,
  ): StoredMenuItem | null {
    const rememberedId = openerItemIdByDepth.get(parentDepth) ?? null;
    const remembered = getItem(parentDepth, rememberedId);
    if (remembered && !remembered.disabled) return remembered;

    const enabled = getEnabledItems(parentDepth);
    if (closedPageId !== null) {
      const bySubPage = enabled.find((item) => item.subPageId === closedPageId);
      if (bySubPage) return bySubPage;
    }
    return enabled[0] ?? null;
  }

  function consumeEvent(event: KeyboardInputEvent): true {
    event.preventDefault();
    event.stopPropagation();
    return true;
  }

  function resolveVerticalTarget(
    enabled: readonly StoredMenuItem[],
    key: "ArrowDown" | "ArrowUp" | "Home" | "End",
  ): StoredMenuItem | null {
    if (enabled.length === 0) return null;
    if (key === "Home") return enabled[0] ?? null;
    if (key === "End") return enabled[enabled.length - 1] ?? null;
    const currentIndex =
      activeItemId === null ? -1 : enabled.findIndex((item) => item.id === activeItemId);
    let nextIndex: number;
    if (key === "ArrowDown") {
      nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % enabled.length;
    } else {
      nextIndex =
        currentIndex < 0
          ? enabled.length - 1
          : (currentIndex - 1 + enabled.length) % enabled.length;
    }
    return enabled[nextIndex] ?? null;
  }

  function handleVerticalNavigation(
    event: KeyboardInputEvent,
    key: "ArrowDown" | "ArrowUp" | "Home" | "End",
  ): boolean {
    const nextItem = resolveVerticalTarget(getEnabledItems(activeDepth), key);
    if (!nextItem) return false;
    interactionMode = "keyboard";
    if (options.getOpenPath().length > activeDepth && nextItem.id !== activeItemId) {
      options.cancelHoverTimers();
      options.closeSub(activeDepth);
    }
    selectAndFocusItem(nextItem, true);
    return consumeEvent(event);
  }

  function handleOpenSubmenuKey(event: KeyboardInputEvent): boolean {
    const current = getItem(activeDepth, activeItemId);
    if (!current || current.disabled || !current.subPageId || !current.openSub) {
      return false;
    }
    openSubmenuFromKeyboard(current);
    return consumeEvent(event);
  }

  function handleCloseSubmenuKey(event: KeyboardInputEvent): boolean {
    if (activeDepth === 0) return false;
    interactionMode = "keyboard";
    options.cancelHoverTimers();
    const parentDepth = activeDepth - 1;
    const closedPageId = options.getOpenPath()[parentDepth] ?? null;
    pendingSubmenuFocusDepth = null;
    options.closeSub(parentDepth);

    const parentTrigger = resolveParentTrigger(parentDepth, closedPageId);
    if (parentTrigger) {
      selectAndFocusItem(parentTrigger, true);
    } else {
      activeDepth = parentDepth;
      activeItemId = null;
      emitIfChanged();
    }
    return consumeEvent(event);
  }

  function handleActivateKey(event: KeyboardInputEvent): boolean {
    if (event.repeat) return consumeEvent(event);
    const current = getItem(activeDepth, activeItemId);
    if (!current || current.disabled) return false;
    if (current.subPageId && current.openSub) {
      openSubmenuFromKeyboard(current);
    } else {
      current.activate();
    }
    return consumeEvent(event);
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    getSnapshot() {
      return snapshot;
    },

    registerItem(input) {
      let pageItems = itemsByDepth.get(input.depth);
      if (!pageItems) {
        pageItems = new Map();
        itemsByDepth.set(input.depth, pageItems);
      }
      const existing = pageItems.get(input.id);
      const stored: StoredMenuItem = {
        ...input,
        order: existing ? existing.order : nextOrder++,
      };
      pageItems.set(input.id, stored);

      if (
        !stored.disabled &&
        pendingSubmenuFocusDepth === stored.depth &&
        placedDepths.has(stored.depth)
      ) {
        schedulePendingSubmenuFocus();
      }

      return () => {
        const currentPage = itemsByDepth.get(input.depth);
        if (currentPage?.get(input.id) === stored) {
          currentPage.delete(input.id);
          if (currentPage.size === 0) {
            itemsByDepth.delete(input.depth);
          }
        }
        if (activeItemId === input.id) {
          activeItemId = null;
          emitIfChanged();
        }
      };
    },

    onPagePlaced(depth, autoFocusEnabled) {
      placedDepths.add(depth);
      if (!autoFocusEnabled) return;
      if (options.hasFocusedTextInput()) return;

      if (depth === 0) {
        if (didInitialRootFocus) return;
        didInitialRootFocus = true;
        if (activeItemId !== null) return;
        focusFirstEnabledInDepth(0);
        return;
      }

      if (pendingSubmenuFocusDepth === depth) {
        if (focusFirstEnabledInDepth(depth)) {
          pendingSubmenuFocusDepth = null;
        }
      }
    },

    onPageUnmounted(depth) {
      placedDepths.delete(depth);
      if (pendingSubmenuFocusDepth === depth) {
        pendingSubmenuFocusDepth = null;
      }
      if (depth > 0 && activeDepth >= depth) {
        activeDepth = depth - 1;
        emitIfChanged();
      }
    },

    onItemFocus(depth, id) {
      const item = getItem(depth, id);
      if (!item || item.disabled) return;
      activeDepth = depth;
      activeItemId = id;
      if (depth === 0) {
        didInitialRootFocus = true;
      }
      if (pendingSubmenuFocusDepth === depth) {
        pendingSubmenuFocusDepth = null;
      }
      emitIfChanged();
    },

    onItemPointerMove(depth, id, point) {
      const item = getItem(depth, id);
      if (!item || item.disabled) return;
      if (
        point !== null &&
        lastPointerPoint !== null &&
        point.x === lastPointerPoint.x &&
        point.y === lastPointerPoint.y
      ) {
        return;
      }
      if (point !== null) {
        lastPointerPoint = point;
      }
      interactionMode = "pointer";
      const changed = activeDepth !== depth || activeItemId !== id;
      activeDepth = depth;
      activeItemId = id;
      if (depth === 0) {
        didInitialRootFocus = true;
      }
      emitIfChanged();
      if (changed && !options.hasFocusedTextInput()) {
        item.focus();
      }
    },

    handleKeyDown(event) {
      if (event.metaKey || event.ctrlKey || event.altKey) return false;
      if (options.hasFocusedTextInput()) return false;

      switch (event.key) {
        case "ArrowDown":
        case "ArrowUp":
        case "Home":
        case "End":
          return handleVerticalNavigation(event, event.key);
        case "ArrowRight":
          return handleOpenSubmenuKey(event);
        case "ArrowLeft":
          return handleCloseSubmenuKey(event);
        case "Enter":
        case " ":
        case "Spacebar":
          return handleActivateKey(event);
        default:
          return false;
      }
    },
  };
}

const MenuKeyboardContext = createContext<MenuKeyboardController | null>(null);

export const MenuKeyboardProvider = MenuKeyboardContext.Provider;

export function useOptionalMenuKeyboard(): MenuKeyboardController | null {
  return useContext(MenuKeyboardContext);
}

const IDLE_ITEM_STATE = { isActive: false, suppressHover: false } as const;

export function useMenuItemKeyboardState(
  controller: MenuKeyboardController | null,
  itemId: string,
): { isActive: boolean; suppressHover: boolean } {
  const snapshot = useSyncExternalStore(
    controller ? controller.subscribe : subscribeNoop,
    controller ? controller.getSnapshot : getNullSnapshot,
    getNullSnapshot,
  );
  if (!snapshot) return IDLE_ITEM_STATE;
  return {
    isActive: snapshot.activeItemId === itemId,
    suppressHover: snapshot.interactionMode === "keyboard",
  };
}

function subscribeNoop(): () => void {
  return () => {};
}

function getNullSnapshot(): MenuKeyboardSnapshot | null {
  return null;
}

export interface MenuSubItemContextValue {
  subPageId: string;
  openSub: () => void;
}

const MenuSubItemContext = createContext<MenuSubItemContextValue | null>(null);

export const MenuSubItemProvider = MenuSubItemContext.Provider;

export function useOptionalMenuSubItem(): MenuSubItemContextValue | null {
  return useContext(MenuSubItemContext);
}
