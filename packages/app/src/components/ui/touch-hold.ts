import { createContext, useContext, useState } from "react";

/** The draggable item's side of a hold. */
export interface TouchHold {
  /** The finger moved far enough to drag: close the menu if it opened, and refuse a later one. */
  startDrag: () => void;
  end: () => void;
}

/**
 * Arbitrates a finger resting on one draggable item. The item's long-press menu and its drag both
 * answer that touch: the menu opens while the finger is still, and a drag takes over once it moves.
 * Each item has its own, so a held item never affects another item's menu or a right click there.
 */
export interface TouchHolds {
  /** `onMenuOpen` runs if the menu opens during the hold, so the drag can ask for a longer move. */
  begin: (onMenuOpen: () => void) => TouchHold;
  /**
   * Asks to open the item's menu. False when the item is already dragging. Outside a hold there is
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

/**
 * The arbiter a menu trigger and a draggable share when one is inside the other. A tab wraps its
 * trigger in the draggable and a file row does the reverse, so the outer one provides the arbiter
 * through `TouchHoldContext` and the inner one joins it.
 */
export function useTouchHolds(): TouchHolds {
  const outer = useContext(TouchHoldContext);
  const [own] = useState(createTouchHolds);
  return outer ?? own;
}
