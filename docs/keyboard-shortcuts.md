# Keyboard Shortcuts

Actions live in `@/actions`; keybindings live in `@/keyboard` (importing `@/actions`).

## Registration Rules

- Never give a surface-owned core action a declining `run`: any action with `run` counts as available and reserves chord first steps.
- Never rename shipped binding ids (user overrides key off them, even when default combos change).
- Never register Backspace (breaks text deletion).
- Changes to the native keyboard module require a native rebuild, not an OTA JS update.
- Bindings sharing editing keys (for example Cmd/Ctrl+Z) declare `when: { editable: false }`.
- Retain the sidebar's filtered workspace model while keyboard navigation is active, even when the panel is hidden, or number shortcuts have no targets.

Back and Forward record focused workspace tabs and full-page plugin screens. Tab selection lives
in the workspace layout, so router history alone cannot restore it. Plugin screen URLs include the
host and screen parameters. Record visits after the destination commits. From a detour such as
Settings, Back returns to the current history entry before moving deeper into the stack.

## iOS Hardware Keys & Pre-Typing Claims

The iOS press stream reaches JS after the focused text control types. Only keys a text control would type are pre-claimed with `UIKeyCommand` (composer Return, top overlay Enter/arrows, active Shift/Option shortcuts). Never claim Cmd or Ctrl combos on iOS.

Register composer Return on every iOS device (only physical keys trigger `UIKeyCommand`; ignore idiom and `GCKeyboard`).

## Hardware QA Traps

- **iOS Simulator:** reserves Cmd+K (HID 184), Cmd+1–4, Cmd+Shift+A, and Cmd+comma. Keep `Send Keyboard Input to Device` off. Simulator exposes virtual `GCKeyboard` even when off (test absence on a physical iPhone). Use AppleScript key codes for digits (for example `25` for `9`).
- **Xcode 27.2 Device Hub:** focus the device view with a real `CGEvent` click; send both steps of a chord in one AppleScript `tell` block (chords expire after 1.5 s).
- **Android debug builds:** Expo dev menu reads unmodified R, P, and I on key-up. Set `keyCommandsEnabled` to `false` in `expo.modules.devmenu.sharedpreferences` before QA.

## Android Modals & Terminals

- Android modals have separate windows; observe them via `ExtraWindowEventListener` and deduplicate nested forwarding without retaining recycled `KeyEvent`s.
- Consume overlay-owned key-downs through key-up so closing a modal on Escape does not close a second layer.
- Terminal arrows stay claimed while the terminal input (`nativeID`) has focus to stop DPAD focus search while preserving IME composition spans.

## Overlay Layers & GPUI

- Capture a global overlay's layer in state for its opening lifetime. React Compiler can discard memo caches, letting an open modal rise above its own children and create competing focus traps.
- GPUI uses the `every-shortcut` claim policy so native views that read all keys (terminals) leave bound shortcuts unclaimed.
