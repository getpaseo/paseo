export {
  useOverlayKeyHandler,
  useOverlayRegistration,
  type OverlayHandle,
  type OverlayKeyRegistration,
} from "./internal/overlay";
export { isRestoringOverlayFocus } from "./internal/overlay-registration";
export type { KeyboardInputEvent } from "./internal/overlays";
export {
  dispatchTopOverlayKeyDown,
  hasActiveOverlay,
  hasFocusManagingOverlay,
  getTopOverlayKeys,
  getTopOverlayLayer,
  subscribeOverlays,
} from "./internal/overlay-dispatch";
export { getFocusedEditor } from "./focus-scope";
export { hasFocusedTextInput, registerFocusedTextInput } from "./internal/focused-text-input";
export { useKeyboardFocusSurface } from "./internal/use-focus-surface";
export { KeyboardRoot } from "./internal/keyboard-root";
export {
  subscribeHardwareKeyboard,
  subscribeHardwareKeyboardClaimedShortcuts,
  subscribeHardwareTerminalKeys,
} from "./internal/sources/hardware";
export type {
  ClaimedShortcut,
  HardwareKeyboardEvent,
  HardwareTerminalKey,
} from "./internal/sources/hardware";
export {
  hasSoftwareKeyboard,
  usesDesktopBindings,
  supportsConfigurableComposerSendKeys,
} from "./internal/conventions";
export type { BrowserKeyboardPolicy } from "./internal/sources/electron-browser";
export {
  HardwareKeyboardPresenceProvider,
  useHardwareKeyboardPresent,
  type HardwareKeyboardPresenceSource,
} from "./availability";
export { isMousePress, readPressModifiers } from "./internal/press-modifiers";
export type { PressModifiers } from "./internal/press-modifiers";
export {
  createKeybindingRegistry,
  displayKeysFor,
  DuplicateKeybindingError,
  visibleBindingsFor,
} from "./internal/keybinding-registry";
export type {
  CaptureCheck,
  DisplayPlatform,
  EffectiveKeybinding,
  KeybindingConflict,
  KeybindingDispatchResult,
  KeybindingInput,
  KeybindingRegistry,
  KeybindingRegistryOptions,
} from "./internal/keybinding-registry";
export { whenMatchesPlatform } from "./internal/when";
export type { When, WhenClause } from "./internal/when";
export type { KeyboardFocusScope } from "./internal/key-event";
export {
  getDisplayPlatform,
  KeybindingRegistryProvider,
  useKeybindingRegistry,
  useKeybindings,
  useShortcutKeys,
} from "./internal/react";
export { isCaptureComplete, normalizeCapturedCombo } from "./internal/capture";
export { createChordMatcher } from "./internal/chord-matcher";
export type { ChordMatch, ChordMatcher } from "./internal/chord-matcher";
export type { KeyboardShortcutContext, KeyboardShortcutInput } from "./internal/key-event";
