import { useCallback } from "react";
import type { GestureResponderEvent } from "react-native";
import { readPressModifiers } from "@/keyboard";
import { useSidebarSelectionStore } from "./selection-store";

interface WorkspaceSelectionPressInput {
  workspaceKey: string;
  /** The row's normal press: open the workspace. */
  onNavigate: () => void;
  /**
   * The row's press-in when it opens on press-down. It runs for the same presses that navigate on
   * release and decides itself whether this one opens the row now.
   */
  onNavigatePressIn?: (event: GestureResponderEvent) => void;
  /** The row's normal press-in: start the long-press drag gesture. */
  onPressIn?: (event: GestureResponderEvent) => void;
}

/**
 * Routes a sidebar workspace row press between navigation and select mode:
 * - Outside select mode, Shift+click (without Cmd/Ctrl) enters select mode on the clicked row
 *   alone; plain clicks and Cmd/Ctrl+clicks navigate normally so shortcut rollover and Cmd-held
 *   badge peeks never trigger bulk selection.
 * - Inside select mode, Shift+click selects a Finder-style range from the anchor, and plain clicks
 *   or Cmd/Ctrl+clicks toggle one row without navigating.
 *
 * - A plain press-in outside select mode offers the row's `onNavigatePressIn` first, so a docked
 *   sidebar can open the row on mouse-down. Shift and select-mode presses never reach it.
 *
 * Selecting presses never consult the row's long-press flag. They never arm the long-press
 * gesture, a native long press already cancels the press, and react-native-web gives Ctrl+click
 * no press-in, so a flag left by an earlier scroll or swipe would swallow the click.
 */
export function useWorkspaceSelectionPress({
  workspaceKey,
  onNavigate,
  onNavigatePressIn,
  onPressIn,
}: WorkspaceSelectionPressInput) {
  const handlePress = useCallback(
    (event: GestureResponderEvent) => {
      const modifiers = readPressModifiers(event);
      const store = useSidebarSelectionStore.getState();
      if (!store.active && (!modifiers.shift || modifiers.mod)) {
        onNavigate();
        return;
      }
      event.preventDefault?.();
      store.pressWorkspace(workspaceKey, { range: modifiers.shift });
    },
    [onNavigate, workspaceKey],
  );

  const handlePressIn = useCallback(
    (event: GestureResponderEvent) => {
      const modifiers = readPressModifiers(event);
      const isSelectionMode = useSidebarSelectionStore.getState().active;
      const entersSelection = !isSelectionMode && modifiers.shift && !modifiers.mod;
      if (entersSelection || (isSelectionMode && (modifiers.shift || modifiers.mod))) {
        // Keep the browser from extending a text selection or starting a drag on modifier clicks.
        event.preventDefault?.();
        return;
      }
      if (!isSelectionMode) {
        onNavigatePressIn?.(event);
        onPressIn?.(event);
      }
    },
    [onNavigatePressIn, onPressIn],
  );

  return { onPress: handlePress, onPressIn: handlePressIn };
}
