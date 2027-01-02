import { useEffect, useRef } from "react";
import { useOverlayRegistration } from "@/keyboard";

const TAKES_TYPING = 'input, textarea, select, [contenteditable="true"]';
const ACTIVATES_ON_ENTER =
  'button, a[href], [role="button"], [role="link"], [role="tab"], [role="combobox"], [role="menuitem"]';

/**
 * Enter on the archived workspace screen. It sits at the bottom of the overlay layers, so any
 * dialog, menu or the command center above it receives the key first. A held key does not count,
 * so the press that opened the screen cannot also unarchive.
 *
 * Whatever opened the screen, such as a sidebar row, usually still has focus, and Enter is not
 * meant for it. A focused control takes Enter once the user has tabbed on this screen.
 * `:focus-visible` cannot tell these apart: the key press itself turns it on.
 */
export const showsEnterToUnarchiveHint = true;

export function useEnterToUnarchive(input: { active: boolean; onUnarchive: () => void }): void {
  const tabbed = useRef(false);
  useEffect(() => {
    tabbed.current = false;
  }, [input.active]);

  useOverlayRegistration({
    active: input.active,
    layer: 0,
    keys: ["Enter"],
    manageFocus: false,
    onKeyDown: (event) => {
      if (event.key === "Tab") tabbed.current = true;
      if (event.key !== "Enter" || event.repeat) return false;
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false;
      const focused = document.activeElement;
      if (focused?.matches(TAKES_TYPING)) return false;
      if (tabbed.current && focused?.matches(ACTIVATES_ON_ENTER)) return false;
      event.preventDefault();
      input.onUnarchive();
      return true;
    },
  });
}
