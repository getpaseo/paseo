import { createContext, useCallback, useContext, useMemo, useRef, useState } from "react";
import { Platform, type View } from "react-native";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useDismissKeyboardOnOpen } from "@/components/ui/keyboard-dismiss";
import { hasSoftwareKeyboard } from "@/keyboard";
import {
  closeSubPage,
  goBack as goBackPath,
  MENU_ROOT_PATH,
  openSubPage,
  pruneMissingPages,
  type MenuPath,
} from "./menu-navigation";
import type { Rect } from "../anchor";
import { useDismissibleOverlay } from "../overlay-dismissal";

/**
 * How a menu draws itself once it is open.
 *
 * `popover` anchors a floating surface to the trigger and opens submenus as flyouts beside it.
 * `sheet` presents from the bottom edge and opens submenus by replacing the page in place.
 * The choice is made from form factor, not platform, so a tablet in a narrow split view sheets
 * the same way a phone does.
 */
export type MenuPresentation = "popover" | "sheet";

/** What a menu does on a compact screen. Wide screens are always a popover. */
export type MenuCompactMode = "popover" | "sheet";

/** How long UIKit is given to finish removing the menu surface before an action runs. */
export const IOS_TEARDOWN_GRACE_MS = 250;

export interface MenuContextValue {
  open: boolean;
  setOpen: (open: boolean) => void;
  /** Runs an item's action, closing the menu first when the item asks for it. */
  selectItem: (onSelect: (() => void) | undefined, closeOnSelect: boolean) => void;
  triggerRef: React.RefObject<View | null>;
  /** Point anchor for menus opened from a gesture rather than a trigger box. */
  anchorRect: Rect | null;
  setAnchorRect: (rect: Rect | null) => void;
  presentation: MenuPresentation;
  path: MenuPath;
  openSub: (sub: { id: string; depth: number }) => void;
  closeSub: (depth: number) => void;
  /** Pops the open page. False at the root, where Back is the surface's to answer. */
  goBack: () => boolean;
  /** Closes any open page that no longer has a definition, falling back to its parent. */
  prunePages: (hasPage: (id: string) => boolean) => void;
}

const MenuContext = createContext<MenuContextValue | null>(null);

export const MenuContextProvider = MenuContext.Provider;

export function useMenuContext(componentName: string): MenuContextValue {
  const ctx = useContext(MenuContext);
  if (!ctx) {
    throw new Error(`${componentName} must be used within a menu root`);
  }
  return ctx;
}

/**
 * How many submenu pages sit above the component reading it. A trigger on the root page is
 * depth 0. Each open submenu re-provides this one higher, which is what lets a submenu trigger
 * know whether it should nest below the current page or replace a sibling branch.
 */
const MenuDepthContext = createContext(0);

export const MenuDepthProvider = MenuDepthContext.Provider;

export function useMenuDepth(): number {
  return useContext(MenuDepthContext);
}

function useControllableOpenState({
  open,
  defaultOpen,
  onOpenChange,
}: {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
}): [boolean, (next: boolean) => void] {
  const [internalOpen, setInternalOpen] = useState(Boolean(defaultOpen));
  const isControlled = typeof open === "boolean";
  const value = isControlled ? open : internalOpen;
  const setValue = useCallback(
    (next: boolean) => {
      if (!isControlled) setInternalOpen(next);
      onOpenChange?.(next);
    },
    [isControlled, onOpenChange],
  );
  return [value, setValue];
}

/**
 * Everything one menu knows about itself. Both menu shapes build on this; they differ only in
 * what opens them, which is why the trigger is the wrapper's job and nothing here.
 */
export function useMenuState({
  open,
  defaultOpen,
  onOpenChange,
  compactMode = "popover",
  triggerRef: externalTriggerRef,
  anchorRect: controlledAnchorRect,
}: {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  compactMode?: MenuCompactMode;
  /** External trigger ref when the trigger stays mounted outside a lazy-mounted menu root. */
  triggerRef?: React.RefObject<View | null>;
  /** Point anchor supplied up front when a context menu mounts already open. */
  anchorRect?: Rect | null;
}): MenuContextValue {
  const internalTriggerRef = useRef<View>(null);
  const triggerRef = externalTriggerRef ?? internalTriggerRef;
  const [internalAnchorRect, setInternalAnchorRect] = useState<Rect | null>(null);
  const anchorRect = controlledAnchorRect !== undefined ? controlledAnchorRect : internalAnchorRect;
  const [path, setPath] = useState<MenuPath>(MENU_ROOT_PATH);
  const isCompact = useIsCompactFormFactor();
  const presentation: MenuPresentation = isCompact && compactMode === "sheet" ? "sheet" : "popover";

  const [isOpen, setOpen] = useControllableOpenState({ open, defaultOpen, onOpenChange });
  // A menu always reopens on its root page, against a freshly measured anchor. Clearing per-open
  // state whenever `isOpen` is false covers both uncontrolled closes and controlled target switches
  // in one place.
  if (!isOpen) {
    if (path.length > 0) setPath(MENU_ROOT_PATH);
    if (controlledAnchorRect === undefined && internalAnchorRect !== null) {
      setInternalAnchorRect(null);
    }
  }
  useDismissKeyboardOnOpen(isOpen, hasSoftwareKeyboard);
  useDismissibleOverlay(isOpen, () => setOpen(false));

  const selectItem = useCallback(
    (onSelect: (() => void) | undefined, closeOnSelect: boolean) => {
      if (!closeOnSelect) {
        onSelect?.();
        return;
      }

      setOpen(false);
      if (!onSelect) return;

      if (Platform.OS === "ios") {
        // Native presenters such as PHPicker can hang if launched while UIKit is still
        // tearing down the surface this menu was drawn in. The wait is timed rather than
        // driven by the surface's own dismissal callback: both surfaces unmount as soon as
        // the menu closes, so any such callback is racing its own removal and usually loses.
        setTimeout(onSelect, IOS_TEARDOWN_GRACE_MS);
        return;
      }

      onSelect();
    },
    [setOpen],
  );

  const openSub = useCallback((sub: { id: string; depth: number }) => {
    setPath((current) => openSubPage(current, sub));
  }, []);

  const closeSub = useCallback((depth: number) => {
    setPath((current) => closeSubPage(current, depth));
  }, []);

  const goBack = useCallback(() => {
    if (path.length === 0) return false;
    setPath((current) => goBackPath(current));
    return true;
  }, [path.length]);

  const prunePages = useCallback((hasPage: (id: string) => boolean) => {
    setPath((current) => pruneMissingPages(current, hasPage));
  }, []);

  return useMemo(
    () => ({
      open: isOpen,
      setOpen,
      selectItem,
      triggerRef,
      anchorRect,
      setAnchorRect: setInternalAnchorRect,
      presentation,
      path,
      openSub,
      closeSub,
      goBack,
      prunePages,
    }),
    [
      isOpen,
      setOpen,
      selectItem,
      triggerRef,
      anchorRect,
      presentation,
      path,
      openSub,
      closeSub,
      goBack,
      prunePages,
    ],
  );
}
