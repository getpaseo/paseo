import type { ActiveScopes } from "@/actions";
import type { KeyboardFocusScope } from "../key-event";
import type { KeyboardInputEvent } from "../overlays";
export interface KeyboardSourceInput {
  event: KeyboardInputEvent;
  focusScope: KeyboardFocusScope;
  captureFocusRestore(): void;
}
export interface KeyboardSourceHandlers {
  keyDown(input: KeyboardSourceInput): void;
  keyUp(event: KeyboardInputEvent): void;
  blur(): void;
  commandCenterOpen(): boolean;
  subscribeCommandCenter(listener: () => void): () => void;
  /** The named action scopes no overlay hides, which a binding's `when` can require. */
  activeScopes(): ActiveScopes;
  subscribeScopes(listener: () => void): () => void;
}
export function nativeKeyboardInput(
  event: KeyboardInputEvent,
  focusScope: KeyboardFocusScope,
): KeyboardSourceInput {
  return { event, focusScope, captureFocusRestore() {} };
}

import type { EffectiveKeybinding, RegistryChordState } from "../keybinding-registry";
export interface KeyboardPolicyInput {
  bindings: readonly EffectiveKeybinding[];
  chordState?: RegistryChordState;
  isMac: boolean;
  usesDesktopBindings: boolean;
  enabled: boolean;
}
