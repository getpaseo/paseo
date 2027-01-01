import { createContext, useCallback, useContext } from "react";

/** The draggable item's side of a hold. */
export interface TouchHold {
  /** The finger moved far enough to drag: close the menu if it opened, and refuse a later one. */
  startDrag: () => void;
  end: () => void;
}

/**
 * Arbitrates a finger resting on a draggable item. The item's long-press menu and its drag both
 * answer that touch: the menu opens while the finger is still, and a drag takes over once it moves.
 */
export interface TouchHolds {
  /** `onMenuOpen` runs if the menu opens during the hold, so the drag can ask for a longer move. */
  begin: (onMenuOpen: () => void) => TouchHold;
  /**
   * Asks to open a menu. False when the held item is already dragging. Outside a hold there is
   * nothing to arbitrate, so a right click or a long press on a fixed item always opens.
   */
  openMenu: (closeMenu: () => void) => boolean;
}

interface CurrentHold {
  onMenuOpen: () => void;
  closeMenu: (() => void) | null;
  dragging: boolean;
}

export function createTouchHolds(): TouchHolds {
  let current: CurrentHold | null = null;
  return {
    begin: (onMenuOpen) => {
      const hold: CurrentHold = { onMenuOpen, closeMenu: null, dragging: false };
      current = hold;
      return {
        startDrag: () => {
          hold.dragging = true;
          hold.closeMenu?.();
          hold.closeMenu = null;
        },
        end: () => {
          if (current === hold) current = null;
        },
      };
    },
    openMenu: (closeMenu) => {
      if (!current) return true;
      if (current.dragging) return false;
      current.closeMenu = closeMenu;
      current.onMenuOpen();
      return true;
    },
  };
}

export const TouchHoldContext = createContext<TouchHolds | null>(null);

/** See `TouchHolds.openMenu`. */
export function useOpenMenuFromHold(): TouchHolds["openMenu"] {
  const holds = useContext(TouchHoldContext);
  return useCallback((closeMenu) => holds?.openMenu(closeMenu) ?? true, [holds]);
}
