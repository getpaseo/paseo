import { useActionScopeStore } from "@/actions";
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
import { useGetCurrentRouteLocation } from "@/navigation/route-location";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { shouldPublishBrowserShortcutPolicy } from "@/keyboard/internal/sources/electron-browser";
import { getShortcutOs } from "@/utils/shortcut-platform";
import { useStableEvent } from "@/hooks/use-stable-event";

export interface KeyboardShortcutsOptions {
  enabled: boolean;
  isMobile: boolean;
  /**
   * The `KeyboardEvent.key` whose hold reveals the sidebar's workspace number
   * badges, or `null` when no badges should appear.
   */
  badgeModifierKey: string | null;
  /** Sees each key down before the bindings do. `true` consumes the key. */
  claimKeyDown: (event: KeyboardInputEvent) => boolean;
  keyUp: (event: KeyboardInputEvent) => void;
  /** The window lost focus, so no key is held anymore. */
  blur: () => void;
  /** A binding ran for the key. */
  handled: (result: KeybindingDispatchResult) => void;
}

/**
 * Feeds every key source into the keybinding registry, and keeps the native
 * and browser-pane key policies in step with the effective bindings.
 */
export function useKeyboardShortcuts(options: KeyboardShortcutsOptions) {
  const { enabled, isMobile, badgeModifierKey } = options;
  const keybindings = useKeybindingRegistry();
  const scopes = useActionScopeStore();
  const bindings = useKeybindings();
  const getRouteLocation = useGetCurrentRouteLocation();
  const resetModifiers = useKeyboardShortcutsStore((s) => s.resetModifiers);
  const isMac = getShortcutOs() === "mac";
  const lastInputWasBrowserRef = useRef(false);

  useEffect(() => {
    const publish = (chordState?: RegistryChordState) =>
      publishKeyboardPolicy({ bindings, chordState, isMac, usesDesktopBindings, enabled });
    let previous = keybindings.getChordState();
    publish(previous);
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
    if (key === "Escape" && getRouteLocation().isSettingsRoute && !isMobile && hasActiveOverlay()) {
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
  const handled = useStableEvent((result: KeybindingDispatchResult) => options.handled(result));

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
    if (options.claimKeyDown(input.event)) {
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
    options.keyUp(event);
    const key = event.key ?? "";
    if (key === badgeModifierKey) {
      setBadgeModifierDown(false);
    }
  });

  const handleBlur = useStableEvent(() => {
    heldModifiers.reset();
    options.blur();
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
      activeScopes: () => scopes.getActiveScopes(),
      subscribeScopes: (listener) => scopes.subscribe(listener),
    });
    return () => {
      detach();
      heldModifiers.reset();
      pipeline.dispose();
    };
  }, [enabled, pipeline, handleKeyDown, handleKeyUp, handleBlur, scopes]);
}
