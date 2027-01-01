//! Minimal one-time initialization for `gpui_base::input::Editor`.
//!
//! Common `"Input"` bindings and `GlobalState::init(cx)` live in
//! `packages/app/gpui/input_init.rs` so they are registered once per app even
//! when both the code editor and prompt editor mount.

use std::rc::Rc;

use gpui::{App, Global, KeyBinding, SharedString};
use gpui_base::input::language_config::LanguageConfig;
use gpui_base::input::{
    Indent, IndentInline, LanguageProvider, MovePageDown, MovePageUp, Outdent, OutdentInline,
    ToggleCodeActions, set_language_provider,
};

use crate::highlight::canonical_language_name;
use crate::input_init::{INPUT_CONTEXT, ensure_shared_input_initialized};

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

/// Ensures shared `"Input"` keybindings, code-editor-only bindings, and the
/// language provider are installed once per `App`.
pub fn ensure_initialized(cx: &mut App) {
    ensure_shared_input_initialized(cx);
    if cx.has_global::<EditorInitialized>() {
        return;
    }
    cx.set_global(EditorInitialized);

    bind_code_editor_keys(cx);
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

fn bind_code_editor_keys(cx: &mut App) {
    let ctx = Some(INPUT_CONTEXT);
    cx.bind_keys([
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
        #[cfg(target_os = "macos")]
        KeyBinding::new("cmd-.", ToggleCodeActions, ctx),
        #[cfg(not(target_os = "macos"))]
        KeyBinding::new("ctrl-.", ToggleCodeActions, ctx),
    ]);
}
