import type { KeyboardShortcutContext } from "./key-event";
import type { KeybindingDispatchResult, KeybindingRegistry } from "./keybinding-registry";
import type { KeyboardSourceInput } from "./sources/contract";
import type { createOverlayRegistry } from "./overlays";

interface KeyboardPipelineOptions {
  getContext(): Omit<KeyboardShortcutContext, "focusScope">;
  keybindings: KeybindingRegistry;
  isCapturing(): boolean;
  overlays: ReturnType<typeof createOverlayRegistry>;
  beforeResolve?(input: KeyboardSourceInput): boolean;
  /** Runs after a binding's action took the key. */
  handled?(result: KeybindingDispatchResult, input: KeyboardSourceInput): void;
}

/** The order a key press is offered in: overlays, then bindings. */
export function createKeyboardPipeline(options: KeyboardPipelineOptions) {
  return {
    dispose() {
      options.keybindings.resetChord();
    },
    keyDown(input: KeyboardSourceInput): boolean {
      const event = input.event;
      if (options.overlays.dispatch(event)) return true;
      if (event.isComposing || event.key === "Process" || options.isCapturing()) return false;
      if (options.beforeResolve && !options.beforeResolve(input)) return false;
      const result = options.keybindings.dispatchKeyDown(event, {
        ...options.getContext(),
        focusScope: input.focusScope,
      });
      if (result.preventDefault) event.preventDefault();
      if (result.stopPropagation) event.stopPropagation();
      if (!result.handled) return false;
      options.handled?.(result, input);
      return true;
    },
  };
}
