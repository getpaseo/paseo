import { createContext, useContext, useSyncExternalStore } from "react";
import type { KeyboardInputEvent } from "@/keyboard";
import {
  findFirstEnabledItem,
  hasPointerMoved,
  resolveVerticalNavigationTarget,
  type PointerPoint,
  type VerticalNavigationKey,
} from "../list-navigation";

export const MENU_OVERLAY_ITEM_KEYS = [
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

/**
 * Keys owned by the menu overlay while focus sits on an embedded non-item control (such as a
 * segmented control, switch, or text field inside a menu). Leaving Enter, Space, Left, Right,
 * Home, and End unclaimed lets that focused control handle activation and editing natively.
 */
export const MENU_OVERLAY_NON_ITEM_KEYS = ["Escape", "ArrowDown", "ArrowUp"] as const;

export type MenuInteractionMode = "keyboard" | "pointer";

export interface MenuSubMenuBinding {
  id: string;
  isOpen: boolean;
  open: () => void;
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
  itemFocusOwned: boolean;
}

export interface MenuKeyboardControllerOptions {
  hasFocusedTextInput: () => boolean;
  getOpenPath: () => readonly string[];
  closeSub: (depth: number) => void;
  cancelHoverTimers: () => void;
  onActiveItemChanged?: (depth: number, item: MenuItemRegistration) => void;
  scheduleMicrotask?: (callback: () => void) => void;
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
  onPagePlaced: (depth: number, autoFocusEnabled: boolean, pageId?: string) => void;
  onPageUnmounted: (depth: number, pageId?: string) => void;
  onItemFocus: (depth: number, id: string) => void;
  onItemBlur: (depth: number, id: string) => void;
  onItemPointerMove: (depth: number, id: string, point: PointerPoint | null) => void;
  handleKeyDown: (event: KeyboardInputEvent) => boolean;
}

function defaultScheduleMicrotask(callback: () => void): void {
  queueMicrotask(callback);
}

export function createMenuKeyboardController(
  options: MenuKeyboardControllerOptions,
): MenuKeyboardController {
  const scheduleMicrotask = options.scheduleMicrotask ?? defaultScheduleMicrotask;
  const itemsByDepth = new Map<number, Map<string, StoredMenuItem>>();
  const placedPageByDepth = new Map<number, string>();
  const openerItemIdByDepth = new Map<number, string>();
  const listeners = new Set<() => void>();

  let nextOrder = 0;
  let activeItemId: string | null = null;
  let activeDepth = 0;
  let interactionMode: MenuInteractionMode = "keyboard";
  let itemFocusOwned = false;
  let pendingFocusItemId: string | null = null;
  let didInitialRootFocus = false;
  let pendingSubmenuFocus: { depth: number; pageId: string } | null = null;
  let pendingSubmenuFlushScheduled = false;
  let lastPointerPoint: PointerPoint | null = null;
  let snapshot: MenuKeyboardSnapshot = {
    activeItemId,
    activeDepth,
    interactionMode,
    itemFocusOwned,
  };

  function emitIfChanged(): void {
    if (
      snapshot.activeItemId === activeItemId &&
      snapshot.activeDepth === activeDepth &&
      snapshot.interactionMode === interactionMode &&
      snapshot.itemFocusOwned === itemFocusOwned
    ) {
      return;
    }
    snapshot = { activeItemId, activeDepth, interactionMode, itemFocusOwned };
    for (const listener of listeners) {
      listener();
    }
  }

  function getOrderedItems(depth: number): StoredMenuItem[] {
    const pageItems = itemsByDepth.get(depth);
    if (!pageItems || pageItems.size === 0) return [];
    return [...pageItems.values()].sort(compareMenuItems);
  }

  function getItem(depth: number, id: string | null): StoredMenuItem | null {
    if (id === null) return null;
    return itemsByDepth.get(depth)?.get(id) ?? null;
  }

  function selectAndFocusItem(item: StoredMenuItem, notifyScroll: boolean): void {
    activeDepth = item.depth;
    activeItemId = item.id;
    itemFocusOwned = true;
    pendingFocusItemId = item.id;
    if (item.depth === 0) {
      didInitialRootFocus = true;
    }
    if (pendingSubmenuFocus?.depth === item.depth) {
      pendingSubmenuFocus = null;
    }
    emitIfChanged();
    item.focus();
    if (notifyScroll) {
      options.onActiveItemChanged?.(item.depth, item);
    }
    scheduleMicrotask(() => {
      if (pendingFocusItemId === item.id) {
        pendingFocusItemId = null;
      }
    });
  }

  function focusFirstEnabledInDepth(depth: number): boolean {
    if (options.hasFocusedTextInput()) return false;
    const first = findFirstEnabledItem(getOrderedItems(depth));
    if (!first) return false;
    selectAndFocusItem(first, false);
    return true;
  }

  function schedulePendingSubmenuFocus(): void {
    if (pendingSubmenuFlushScheduled) return;
    pendingSubmenuFlushScheduled = true;
    scheduleMicrotask(() => {
      pendingSubmenuFlushScheduled = false;
      if (pendingSubmenuFocus === null) return;
      if (placedPageByDepth.get(pendingSubmenuFocus.depth) !== pendingSubmenuFocus.pageId) return;
      if (focusFirstEnabledInDepth(pendingSubmenuFocus.depth)) {
        pendingSubmenuFocus = null;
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
    if (
      openPath[item.depth] === item.subPageId &&
      findFirstEnabledItem(getOrderedItems(childDepth)) !== null
    ) {
      pendingSubmenuFocus = null;
      focusFirstEnabledInDepth(childDepth);
      return;
    }
    pendingSubmenuFocus = { depth: childDepth, pageId: item.subPageId };
    emitIfChanged();
    item.openSub();
  }

  function resolveParentTrigger(
    parentDepth: number,
    closedPageId: string | null,
  ): StoredMenuItem | null {
    const ordered = getOrderedItems(parentDepth);
    // Match the page actually being closed first so a stale remembered opener from an earlier
    // sibling cannot override a submenu opened via hover or click.
    if (closedPageId !== null) {
      const bySubPage = ordered.find((item) => !item.disabled && item.subPageId === closedPageId);
      if (bySubPage) return bySubPage;
    }

    const rememberedId = openerItemIdByDepth.get(parentDepth) ?? null;
    const remembered = getItem(parentDepth, rememberedId);
    if (remembered && !remembered.disabled) return remembered;

    return findFirstEnabledItem(ordered);
  }

  function consumeEvent(event: KeyboardInputEvent): true {
    event.preventDefault();
    event.stopPropagation();
    return true;
  }

  function handleVerticalNavigation(
    event: KeyboardInputEvent,
    key: VerticalNavigationKey,
  ): boolean {
    if (!itemFocusOwned && (key === "Home" || key === "End")) {
      return false;
    }
    const nextItem = resolveVerticalNavigationTarget(
      getOrderedItems(activeDepth),
      itemFocusOwned ? activeItemId : null,
      key,
    );
    if (!nextItem) return false;
    interactionMode = "keyboard";
    // Always cancel pending hover timers so a queued hover-open cannot fire after ArrowDown.
    options.cancelHoverTimers();
    if (pendingSubmenuFocus !== null && pendingSubmenuFocus.depth > activeDepth) {
      pendingSubmenuFocus = null;
    }
    if (options.getOpenPath().length > activeDepth && nextItem.id !== activeItemId) {
      options.closeSub(activeDepth);
    }
    selectAndFocusItem(nextItem, true);
    return consumeEvent(event);
  }

  function handleOpenSubmenuKey(event: KeyboardInputEvent): boolean {
    if (!itemFocusOwned) return false;
    const current = getItem(activeDepth, activeItemId);
    if (!current || current.disabled || !current.subPageId || !current.openSub) {
      return false;
    }
    openSubmenuFromKeyboard(current);
    return consumeEvent(event);
  }

  function handleCloseSubmenuKey(event: KeyboardInputEvent): boolean {
    if (!itemFocusOwned) return false;
    const openPath = options.getOpenPath();
    const targetDepth = Math.max(activeDepth, openPath.length);
    if (targetDepth === 0) return false;
    interactionMode = "keyboard";
    options.cancelHoverTimers();
    const parentDepth = targetDepth - 1;
    const closedPageId = openPath[parentDepth] ?? null;
    pendingSubmenuFocus = null;
    options.closeSub(parentDepth);

    const parentTrigger = resolveParentTrigger(parentDepth, closedPageId);
    openerItemIdByDepth.delete(parentDepth);
    if (parentTrigger) {
      selectAndFocusItem(parentTrigger, true);
    } else {
      activeDepth = parentDepth;
      activeItemId = null;
      itemFocusOwned = false;
      emitIfChanged();
    }
    return consumeEvent(event);
  }

  function handleActivateKey(event: KeyboardInputEvent): boolean {
    if (!itemFocusOwned) return false;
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
        pendingSubmenuFocus?.depth === stored.depth &&
        placedPageByDepth.get(stored.depth) === pendingSubmenuFocus.pageId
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
          itemFocusOwned = false;
          emitIfChanged();
        }
      };
    },

    onPagePlaced(depth, autoFocusEnabled, pageId = "") {
      placedPageByDepth.set(depth, pageId);
      if (!autoFocusEnabled) return;
      if (options.hasFocusedTextInput()) return;

      if (depth === 0) {
        if (didInitialRootFocus) return;
        didInitialRootFocus = true;
        if (activeItemId !== null) return;
        focusFirstEnabledInDepth(0);
        return;
      }

      if (pendingSubmenuFocus?.depth === depth && pendingSubmenuFocus.pageId === pageId) {
        if (focusFirstEnabledInDepth(depth)) {
          pendingSubmenuFocus = null;
        }
      }
    },

    onPageUnmounted(depth, pageId = "") {
      if (placedPageByDepth.get(depth) === pageId) {
        placedPageByDepth.delete(depth);
      }
      if (pendingSubmenuFocus?.depth === depth && pendingSubmenuFocus.pageId === pageId) {
        pendingSubmenuFocus = null;
      }
      if (
        depth > 0 &&
        activeDepth >= depth &&
        !placedPageByDepth.has(depth) &&
        pendingSubmenuFocus?.depth !== depth
      ) {
        activeDepth = depth - 1;
        emitIfChanged();
      }
    },

    onItemFocus(depth, id) {
      const item = getItem(depth, id);
      if (!item || item.disabled) return;
      activeDepth = depth;
      activeItemId = id;
      itemFocusOwned = true;
      if (pendingFocusItemId === id) {
        pendingFocusItemId = null;
      }
      if (depth === 0) {
        didInitialRootFocus = true;
      }
      if (pendingSubmenuFocus?.depth === depth) {
        pendingSubmenuFocus = null;
      }
      emitIfChanged();
    },

    onItemBlur(_depth, id) {
      // Programmatic focus move to another registered item: keep ownership intact.
      if (pendingFocusItemId !== null && pendingFocusItemId !== id) {
        return;
      }
      if (activeItemId === id) {
        activeItemId = null;
        itemFocusOwned = false;
        emitIfChanged();
      }
    },

    onItemPointerMove(depth, id, point) {
      const item = getItem(depth, id);
      if (!item || item.disabled) return;
      if (point !== null && !hasPointerMoved(lastPointerPoint, point)) {
        return;
      }
      if (point !== null) {
        lastPointerPoint = point;
      }
      interactionMode = "pointer";
      const changed = activeDepth !== depth || activeItemId !== id;
      if (changed && !options.hasFocusedTextInput()) {
        selectAndFocusItem(item, false);
        return;
      }
      activeDepth = depth;
      activeItemId = id;
      if (depth === 0) {
        didInitialRootFocus = true;
      }
      emitIfChanged();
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
    isActive: snapshot.itemFocusOwned && snapshot.activeItemId === itemId,
    suppressHover: snapshot.interactionMode === "keyboard",
  };
}

function subscribeNoop(): () => void {
  return () => {};
}

function getNullSnapshot(): MenuKeyboardSnapshot | null {
  return null;
}
