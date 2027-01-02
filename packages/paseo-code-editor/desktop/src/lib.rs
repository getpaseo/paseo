//! The GPUI host for Paseo's native code editor, backed by GPUI Kit 0.10.0
//! (`gpui_base::input::Editor`) and all 35 Kit Tree-sitter grammars.

mod editor;
mod highlight;
mod init;
#[path = "../../../app/gpui/input_init.rs"]
mod input_init;
mod line_ending;
#[path = "../../../app/gpui/app_shortcut.rs"]
mod shortcuts;
mod theme;
mod view;
mod vim;

#[cfg(test)]
mod tests;

use view::CodeEditorView;

rn_gpui_module::include_specs!();

/// Called by the app's autolinked entry point.
pub fn rn_gpui_register() {
    react_native_gpui::host_component::register_component(paseo_code_editor_view_component::<
        CodeEditorView,
    >());
}
