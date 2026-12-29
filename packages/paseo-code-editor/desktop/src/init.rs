//! Minimal one-time initialization for `gpui_base::input::Editor`.
//!
//! Deliberately avoids `gpui_component::init(cx)` (which enables the debug
//! inspector and binds global `cmd-alt-i`/`ctrl-shift-i`) and avoids binding
//! any keys outside the `"Input"` context. Also leaves `Search`/`Replace`
//! unbound so Paseo's `PaneFind` owns `Cmd/Ctrl+F`.

use std::rc::Rc;

use gpui::{App, Global, KeyBinding, SharedString};
use gpui_base::actions::{SelectDown, SelectLeft, SelectRight, SelectUp};
use gpui_base::input::language_config::LanguageConfig;
#[cfg(target_os = "macos")]
use gpui_base::input::{DeleteToBeginningOfLine, DeleteToEndOfLine, ShowCharacterPalette};
use gpui_base::input::{
    Backspace, Copy, Cut, Delete, DeleteToNextWordEnd, DeleteToPreviousWordStart, Enter, Escape,
    Indent, IndentInline, LanguageProvider, MoveDown, MoveEnd, MoveHome, MoveLeft, MovePageDown,
    MovePageUp, MoveRight, MoveToEnd, MoveToNextWord, MoveToPreviousWord, MoveToStart, MoveUp,
    Outdent, OutdentInline, Paste, Redo, SelectAll, SelectToEnd, SelectToEndOfLine,
    SelectToNextWordEnd, SelectToPreviousWordStart, SelectToStart, SelectToStartOfLine,
    ToggleCodeActions, Undo, set_language_provider,
};

use crate::highlight::{canonical_language_name, ensure_extra_grammars_registered};

const INPUT_CONTEXT: &str = "Input";

struct EditorInitialized;
impl Global for EditorInitialized {}

struct CodeEditorLanguages {
    plain_config: Rc<LanguageConfig>,
    default_config: Rc<LanguageConfig>,
}

impl LanguageProvider for CodeEditorLanguages {
    fn language_name(&self, name: &str) -> SharedString {
        let canonical = canonical_language_name(name);
        if canonical.is_empty() {
            "text".into()
        } else {
            canonical.into()
        }
    }

    fn config(&self, name: &str) -> Rc<LanguageConfig> {
        if name == "text" || name.is_empty() {
            self.plain_config.clone()
        } else {
            self.default_config.clone()
        }
    }
}

/// Ensures `"Input"` keybindings and the language provider are installed once
/// per `App`. Safe to call repeatedly across multiple views and tests.
pub fn ensure_initialized(cx: &mut App) {
    if cx.has_global::<EditorInitialized>() {
        return;
    }
    cx.set_global(EditorInitialized);

    gpui_base::GlobalState::init(cx);
    ensure_extra_grammars_registered();
    bind_input_keys(cx);
    set_language_provider(
        Rc::new(CodeEditorLanguages {
            plain_config: Rc::new(
                LanguageConfig::default()
                    .brackets([])
                    .auto_closing_pairs([]),
            ),
            default_config: Rc::new(LanguageConfig::default()),
        }),
        cx,
    );
}

fn bind_input_keys(cx: &mut App) {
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
        KeyBinding::new("pageup", MovePageUp, ctx),
        KeyBinding::new("pagedown", MovePageDown, ctx),
        KeyBinding::new("tab", IndentInline, ctx),
        KeyBinding::new("shift-tab", OutdentInline, ctx),
        #[cfg(target_os = "macos")]
        KeyBinding::new("cmd-]", Indent, ctx),
        #[cfg(not(target_os = "macos"))]
        KeyBinding::new("ctrl-]", Indent, ctx),
        #[cfg(target_os = "macos")]
        KeyBinding::new("cmd-[", Outdent, ctx),
        #[cfg(not(target_os = "macos"))]
        KeyBinding::new("ctrl-[", Outdent, ctx),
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
        #[cfg(target_os = "macos")]
        KeyBinding::new("cmd-.", ToggleCodeActions, ctx),
        #[cfg(not(target_os = "macos"))]
        KeyBinding::new("ctrl-.", ToggleCodeActions, ctx),
    ]);
}
