import { isWeb } from "@/constants/platform";
import { usesDesktopBindings } from "./internal/conventions";
import { createKeyboardPipeline } from "./internal/pipeline";
import { overlays } from "./internal/overlays";
import { heldModifiers } from "./internal/press-modifiers";
import { attachKeyboardSources, publishKeyboardPolicy } from "./internal/sources";
import type { KeyboardSourceInput } from "./internal/sources/contract";
import type { KeyboardInputEvent } from "./internal/overlays";
import { hasActiveOverlay } from "./internal/overlay-dispatch";
import type { KeybindingDispatchResult, RegistryChordState } from "./internal/keybinding-registry";
import { useKeybindingRegistry, useKeybindings } from "./internal/react";
import { useEffect, useMemo, useRef } from "react";
import { usePathname } from "expo-router";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { shouldPublishBrowserShortcutPolicy } from "@/keyboard/internal/sources/electron-browser";
import { getShortcutOs } from "@/utils/shortcut-platform";
import { useStableEvent } from "@/hooks/use-stable-event";
import { getWorkspaceIndexJumpModifierKey } from "@/core-actions";
import {
  cancelWorkspaceSwitcherIfPending,
  handleWorkspaceSwitcherBlur,
  handleWorkspaceSwitcherKeyUp,
} from "@/workspace-switcher";

const SIDEBAR_ACTION_PREFIX = "paseo/sidebar.";

/**
 * Feeds every key source into the keybinding registry, and keeps the native
 * and browser-pane key policies in step with the effective bindings.
 */
export function useKeyboardShortcuts({
  enabled,
  isMobile,
  isWorkspaceFocusModeEnabled,
  exitFocusMode,
}: {
  enabled: boolean;
  isMobile: boolean;
  isWorkspaceFocusModeEnabled: boolean;
  exitFocusMode: () => void;
}) {
  const keybindings = useKeybindingRegistry();
  const bindings = useKeybindings();
  const pathname = usePathname();
  const resetModifiers = useKeyboardShortcutsStore((s) => s.resetModifiers);
  const isMac = getShortcutOs() === "mac";
  const lastInputWasBrowserRef = useRef(false);

  useEffect(() => {
    const publish = (chordState?: RegistryChordState) =>
      publishKeyboardPolicy({ bindings, chordState, isMac, usesDesktopBindings, enabled });
    publish();
    let previous = keybindings.getChordState();
    return keybindings.subscribe(() => {
      const next = keybindings.getChordState();
      if (next === previous) return;
      const nativeChordChanged =
        !isWeb &&
        (previous.step !== next.step || previous.candidateIds.length !== next.candidateIds.length);
      const shouldPublish =
        nativeChordChanged ||
        shouldPublishBrowserShortcutPolicy({
          isBrowserInput: lastInputWasBrowserRef.current,
          previousChordState: previous,
          nextChordState: next,
        });
      previous = next;
      if (shouldPublish) publish(next);
    });
  }, [bindings, enabled, isMac, keybindings]);

  // Only the modifier that performs the workspace-index jump on this runtime
  // reveals the sidebar number badges. `null` when the user unassigned or
  // rebound the jump, so the badges never appear.
  const badgeModifierKey = getWorkspaceIndexJumpModifierKey(
    { isMac, usesDesktopBindings },
    bindings,
  );

  // A modifier held while the jump binding changes could never be released,
  // so clear the badges when it changes.
  useEffect(() => {
    resetModifiers();
  }, [badgeModifierKey, resetModifiers]);

  const setBadgeModifierDown = (down: boolean) => {
    const state = useKeyboardShortcutsStore.getState();
    if (usesDesktopBindings) {
      state.setCmdOrCtrlDown(down);
    } else {
      state.setAltDown(down);
    }
  };

  const getContext = useStableEvent(() => ({
    isMac,
    usesDesktopBindings,
    commandCenterOpen: useKeyboardShortcutsStore.getState().commandCenterOpen,
  }));
  const isCapturing = useStableEvent(() => useKeyboardShortcutsStore.getState().capturingShortcut);
  const beforeResolve = useStableEvent((input: KeyboardSourceInput) => {
    const event = input.event;
    const key = event.key ?? "";
    if (key === "Escape" && pathname.startsWith("/settings") && !isMobile && hasActiveOverlay()) {
      return false;
    }
    if (key === badgeModifierKey && !event.shiftKey) {
      setBadgeModifierDown(true);
    }
    if (key === "Shift") {
      const state = useKeyboardShortcutsStore.getState();
      if (state.altDown || state.cmdOrCtrlDown) {
        state.resetModifiers();
      }
    }
    return true;
  });
  const handled = useStableEvent((result: KeybindingDispatchResult) => {
    if (isWorkspaceFocusModeEnabled && result.binding?.actionId.startsWith(SIDEBAR_ACTION_PREFIX)) {
      exitFocusMode();
    }
  });

  const pipeline = useMemo(
    () =>
      createKeyboardPipeline({
        getContext,
        keybindings,
        isCapturing,
        overlays,
        beforeResolve,
        handled,
      }),
    [getContext, keybindings, isCapturing, beforeResolve, handled],
  );

  const handleKeyDown = useStableEvent((input: KeyboardSourceInput) => {
    heldModifiers.handleKeyDown(input.event);
    lastInputWasBrowserRef.current = "browserId" in input.event;
    if (
      (input.event.key === "Escape" || input.event.code === "Escape") &&
      cancelWorkspaceSwitcherIfPending()
    ) {
      input.event.preventDefault();
      input.event.stopPropagation();
      return true;
    }
    const commandCenterWasOpen = useKeyboardShortcutsStore.getState().commandCenterOpen;
    const handledKey = pipeline.keyDown(input);
    // Remember where focus was, so closing the command center returns it there.
    if (
      handledKey &&
      !commandCenterWasOpen &&
      useKeyboardShortcutsStore.getState().commandCenterOpen
    ) {
      input.captureFocusRestore();
    }
    return handledKey;
  });

  const handleKeyUp = useStableEvent((event: KeyboardInputEvent) => {
    heldModifiers.handleKeyUp(event);
    handleWorkspaceSwitcherKeyUp(event);
    const key = event.key ?? "";
    if (key === badgeModifierKey) {
      setBadgeModifierDown(false);
    }
  });

  const handleBlur = useStableEvent(() => {
    heldModifiers.reset();
    handleWorkspaceSwitcherBlur();
    resetModifiers();
  });

  useEffect(() => {
    if (!enabled) return;
    const detach = attachKeyboardSources({
      keyDown: handleKeyDown,
      keyUp: handleKeyUp,
      blur: handleBlur,
      commandCenterOpen: () => useKeyboardShortcutsStore.getState().commandCenterOpen,
      subscribeCommandCenter: (listener) =>
        useKeyboardShortcutsStore.subscribe((state, previous) => {
          if (state.commandCenterOpen !== previous.commandCenterOpen) listener();
        }),
    });
    return () => {
      detach();
      heldModifiers.reset();
      pipeline.dispose();
    };
  }, [enabled, pipeline, handleKeyDown, handleKeyUp, handleBlur]);
}
