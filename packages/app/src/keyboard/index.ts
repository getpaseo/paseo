export { useOverlayRegistration } from "./internal/overlay-registration";
export type { KeyboardInputEvent } from "./internal/overlays";
export {
  dispatchTopOverlayKeyDown,
  hasActiveOverlay,
  getTopOverlayKeys,
  getTopOverlayLayer,
  subscribeOverlays,
} from "./internal/overlay-dispatch";
export { hasFocusedTextInput, registerFocusedTextInput } from "./internal/focused-text-input";
export { useKeyboardFocusSurface } from "./internal/use-focus-surface";
export { subscribeHardwareKeyboard } from "./internal/sources/hardware";
export type { HardwareKeyboardEvent } from "./internal/sources/hardware";
export {
  hasSoftwareKeyboard,
  usesDesktopBindings,
  supportsConfigurableComposerSendKeys,
} from "./internal/conventions";
export type { BrowserKeyboardPolicy } from "./internal/sources/electron-browser";
export { useHardwareKeyboardPresent } from "./availability";
export { readPressModifiers } from "./internal/press-modifiers";
export type { PressModifiers } from "./internal/press-modifiers";
export { createKeybindingRegistry, DuplicateKeybindingError } from "./internal/keybinding-registry";
export type {
  DisplayPlatform,
  EffectiveKeybinding,
  KeybindingConflict,
  KeybindingDispatchResult,
  KeybindingInput,
  KeybindingRegistry,
  KeybindingRegistryOptions,
} from "./internal/keybinding-registry";
export type { When, WhenClause } from "./internal/when";
