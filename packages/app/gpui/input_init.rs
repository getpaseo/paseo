//! Shared one-time `"Input"` context initialization for GPUI-base editor surfaces.
//!
//! Both `paseo-code-editor` and `paseo-rich-prompt` include this file via `#[path]`
//! so common editing shortcuts and `gpui_base::GlobalState::init(cx)` have a single
//! per-app owner regardless of which view mounts first.

use gpui::{App, KeyBinding};
use gpui_base::actions::{SelectDown, SelectLeft, SelectRight, SelectUp};
#[cfg(target_os = "macos")]
use gpui_base::input::{DeleteToBeginningOfLine, DeleteToEndOfLine, ShowCharacterPalette};
use gpui_base::input::{
    Backspace, Copy, Cut, Delete, DeleteToNextWordEnd, DeleteToPreviousWordStart, Enter, Escape,
    MoveDown, MoveEnd, MoveHome, MoveLeft, MoveRight, MoveToEnd, MoveToNextWord,
    MoveToPreviousWord, MoveToStart, MoveUp, Paste, Redo, SelectAll, SelectToEnd,
    SelectToEndOfLine, SelectToNextWordEnd, SelectToPreviousWordStart, SelectToStart,
    SelectToStartOfLine, Undo,
};

pub const INPUT_CONTEXT: &str = "Input";

/// Initializes `gpui_base::GlobalState` and binds common `"Input"` editing shortcuts
/// once per `App`, guarded by `gpui_base::GlobalState` itself so separate crates share
/// the exact same per-app guard `TypeId`.
pub fn ensure_shared_input_initialized(cx: &mut App) {
    if cx.has_global::<gpui_base::GlobalState>() {
        return;
    }
    gpui_base::GlobalState::init(cx);
    bind_shared_input_keys(cx);
}

fn bind_shared_input_keys(cx: &mut App) {
    let ctx = Some(INPUT_CONTEXT);
    cx.bind_keys([
        KeyBinding::new("backspace", Backspace, ctx),
        KeyBinding::new("shift-backspace", Backspace, ctx),
        #[cfg(target_os = "macos")]
        KeyBinding::new("ctrl-backspace", Backspace, ctx),
        KeyBinding::new("delete", Delete, ctx),
        KeyBinding::new("shift-delete", Delete, ctx),
        #[cfg(target_os = "macos")]
        KeyBinding::new("cmd-backspace", DeleteToBeginningOfLine, ctx),
        #[cfg(target_os = "macos")]
        KeyBinding::new("cmd-delete", DeleteToEndOfLine, ctx),
        #[cfg(target_os = "macos")]
        KeyBinding::new("alt-backspace", DeleteToPreviousWordStart, ctx),
        #[cfg(not(target_os = "macos"))]
        KeyBinding::new("ctrl-backspace", DeleteToPreviousWordStart, ctx),
        #[cfg(target_os = "macos")]
        KeyBinding::new("alt-delete", DeleteToNextWordEnd, ctx),
        #[cfg(not(target_os = "macos"))]
        KeyBinding::new("ctrl-delete", DeleteToNextWordEnd, ctx),
        KeyBinding::new(
            "enter",
            Enter {
                secondary: false,
                shift: false,
            },
            ctx,
        ),
        KeyBinding::new(
            "shift-enter",
            Enter {
                secondary: false,
                shift: true,
            },
            ctx,
        ),
        KeyBinding::new(
            if cfg!(target_os = "macos") {
                "cmd-enter"
            } else {
                "ctrl-enter"
            },
            Enter {
                secondary: true,
                shift: false,
            },
            ctx,
        ),
        KeyBinding::new("escape", Escape, ctx),
        KeyBinding::new("up", MoveUp, ctx),
        KeyBinding::new("down", MoveDown, ctx),
        KeyBinding::new("left", MoveLeft, ctx),
        KeyBinding::new("right", MoveRight, ctx),
        KeyBinding::new("shift-left", SelectLeft, ctx),
        KeyBinding::new("shift-right", SelectRight, ctx),
        KeyBinding::new("shift-up", SelectUp, ctx),
        KeyBinding::new("shift-down", SelectDown, ctx),
        KeyBinding::new("home", MoveHome, ctx),
        KeyBinding::new("end", MoveEnd, ctx),
        #[cfg(not(target_os = "macos"))]
        KeyBinding::new("ctrl-home", MoveToStart, ctx),
        #[cfg(not(target_os = "macos"))]
        KeyBinding::new("ctrl-end", MoveToEnd, ctx),
        #[cfg(not(target_os = "macos"))]
        KeyBinding::new("ctrl-shift-home", SelectToStart, ctx),
        #[cfg(not(target_os = "macos"))]
        KeyBinding::new("ctrl-shift-end", SelectToEnd, ctx),
        KeyBinding::new("shift-home", SelectToStartOfLine, ctx),
        KeyBinding::new("shift-end", SelectToEndOfLine, ctx),
        #[cfg(target_os = "macos")]
        KeyBinding::new("ctrl-shift-a", SelectToStartOfLine, ctx),
        #[cfg(target_os = "macos")]
        KeyBinding::new("ctrl-shift-e", SelectToEndOfLine, ctx),
        #[cfg(target_os = "macos")]
        KeyBinding::new("shift-cmd-left", SelectToStartOfLine, ctx),
        #[cfg(target_os = "macos")]
        KeyBinding::new("shift-cmd-right", SelectToEndOfLine, ctx),
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        KeyBinding::new("alt-shift-left", SelectToPreviousWordStart, ctx),
        #[cfg(not(target_os = "macos"))]
        KeyBinding::new("ctrl-shift-left", SelectToPreviousWordStart, ctx),
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        KeyBinding::new("alt-shift-right", SelectToNextWordEnd, ctx),
        #[cfg(not(target_os = "macos"))]
        KeyBinding::new("ctrl-shift-right", SelectToNextWordEnd, ctx),
        #[cfg(target_os = "macos")]
        KeyBinding::new("ctrl-cmd-space", ShowCharacterPalette, ctx),
        #[cfg(target_os = "macos")]
        KeyBinding::new("cmd-a", SelectAll, ctx),
        #[cfg(not(target_os = "macos"))]
        KeyBinding::new("ctrl-a", SelectAll, ctx),
        #[cfg(target_os = "macos")]
        KeyBinding::new("cmd-c", Copy, ctx),
        #[cfg(not(target_os = "macos"))]
        KeyBinding::new("ctrl-c", Copy, ctx),
        #[cfg(target_os = "macos")]
        KeyBinding::new("cmd-x", Cut, ctx),
        #[cfg(not(target_os = "macos"))]
        KeyBinding::new("ctrl-x", Cut, ctx),
        #[cfg(target_os = "macos")]
        KeyBinding::new("cmd-v", Paste, ctx),
        #[cfg(not(target_os = "macos"))]
        KeyBinding::new("ctrl-v", Paste, ctx),
        #[cfg(target_os = "macos")]
        KeyBinding::new("ctrl-a", MoveHome, ctx),
        #[cfg(target_os = "macos")]
        KeyBinding::new("cmd-left", MoveHome, ctx),
        #[cfg(target_os = "macos")]
        KeyBinding::new("ctrl-e", MoveEnd, ctx),
        #[cfg(target_os = "macos")]
        KeyBinding::new("cmd-right", MoveEnd, ctx),
        #[cfg(target_os = "macos")]
        KeyBinding::new("cmd-z", Undo, ctx),
        #[cfg(target_os = "macos")]
        KeyBinding::new("cmd-shift-z", Redo, ctx),
        #[cfg(target_os = "macos")]
        KeyBinding::new("cmd-up", MoveToStart, ctx),
        #[cfg(target_os = "macos")]
        KeyBinding::new("cmd-down", MoveToEnd, ctx),
        #[cfg(target_os = "macos")]
        KeyBinding::new("alt-left", MoveToPreviousWord, ctx),
        #[cfg(target_os = "macos")]
        KeyBinding::new("alt-right", MoveToNextWord, ctx),
        #[cfg(not(target_os = "macos"))]
        KeyBinding::new("ctrl-left", MoveToPreviousWord, ctx),
        #[cfg(not(target_os = "macos"))]
        KeyBinding::new("ctrl-right", MoveToNextWord, ctx),
        #[cfg(target_os = "macos")]
        KeyBinding::new("cmd-shift-up", SelectToStart, ctx),
        #[cfg(target_os = "macos")]
        KeyBinding::new("cmd-shift-down", SelectToEnd, ctx),
        #[cfg(not(target_os = "macos"))]
        KeyBinding::new("ctrl-z", Undo, ctx),
        #[cfg(not(target_os = "macos"))]
        KeyBinding::new("ctrl-shift-z", Redo, ctx),
        #[cfg(not(target_os = "macos"))]
        KeyBinding::new("ctrl-y", Redo, ctx),
    ]);
}
