import { createRecordingCoreRegistries } from "@/core-actions/testing";
import { createKeyboardPipeline } from "./internal/pipeline";
import { overlays, type KeyboardInputEvent } from "./internal/overlays";
import { createHardwareKeyboardSource } from "./internal/sources/native";
import { createIosHardwareClaimBridge } from "./internal/sources/ios-claims";
import { focusSurfaces } from "./internal/focus-surfaces";
import type { HardwareKeyboardEvent } from "./internal/sources/hardware";

export interface HardwareKeyboardTestRig {
  /** Action IDs executed by the shared keybinding registry. */
  ranIds: () => string[];
  /** Overlay keys currently claimed on the iOS hardware keyboard bridge. */
  currentIosOverlayKeys: () => string[];
  /** Dispatches one hardware key-down event through the native source and keyboard pipeline. */
  press: (key: string, overrides?: Partial<HardwareKeyboardEvent>) => void;
  /**
   * Registers a higher focus-managing modal overlay in the shared registry.
   * Guaranteed to unregister on `cleanup()` even if a test throws before calling the returned remover.
   */
  registerModal: (input: {
    layer?: number;
    keys: readonly string[];
    onKeyDown: (event: KeyboardInputEvent) => boolean;
  }) => () => void;
  /** Releases all modals, subscriptions, focus surfaces, and pipeline state. */
  cleanup: () => void;
}

function buildHardwareKeyEvent(
  key: string,
  overrides: Partial<HardwareKeyboardEvent> = {},
): HardwareKeyboardEvent {
  return {
    key,
    code: key,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    phase: "down",
    ...overrides,
  };
}

/**
 * In-memory native hardware keyboard rig backed by the real overlay registry,
 * hardware source adapter, iOS claim bridge, and keybinding pipeline.
 */
export function createHardwareKeyboardTestRig(): HardwareKeyboardTestRig {
  const core = createRecordingCoreRegistries();
  const pipeline = createKeyboardPipeline({
    getContext: () => ({ isMac: true, usesDesktopBindings: true, commandCenterOpen: false }),
    keybindings: core.keybindings,
    isCapturing: () => false,
    overlays,
  });

  let currentIosOverlayKeys: string[] = [];
  const listeners = new Set<(event: HardwareKeyboardEvent) => void>();
  const modalCleanups = new Set<() => void>();

  const bridge = createIosHardwareClaimBridge({
    setOverlayKeys(keys) {
      currentIosOverlayKeys = [...keys];
    },
    setClaimedShortcuts() {},
  });

  const source = createHardwareKeyboardSource({
    claimPolicy: "typing-keys",
    subscribe(handler) {
      listeners.add(handler);
      return () => {
        listeners.delete(handler);
      };
    },
    setOverlayKeys: bridge.setOverlayKeys,
    setClaimedShortcuts: bridge.setClaimedShortcuts,
  });

  const releaseComposerFocus = focusSurfaces.declare("message-input");
  const detach = source.attach({
    keyDown: pipeline.keyDown,
    keyUp() {},
    blur() {},
    commandCenterOpen: () => false,
    subscribeCommandCenter: () => () => {},
    activeScopes: () => [],
    subscribeScopes: () => () => {},
  });

  return {
    ranIds: core.ranIds,
    currentIosOverlayKeys: () => currentIosOverlayKeys,
    press(key, overrides) {
      const event = buildHardwareKeyEvent(key, overrides);
      for (const listener of listeners) listener(event);
    },
    registerModal({ layer = 20, keys, onKeyDown }) {
      const remove = overlays.register({
        manageFocus: true,
        getLayer: () => layer,
        getKeys: () => keys,
        onKeyDown,
      });
      const release = () => {
        if (!modalCleanups.delete(release)) return;
        remove();
      };
      modalCleanups.add(release);
      return release;
    },
    cleanup() {
      for (const release of modalCleanups) release();
      detach();
      releaseComposerFocus();
      pipeline.dispose();
    },
  };
}
