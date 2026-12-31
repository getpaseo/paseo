//! Native GPUI host crate for Paseo's rich prompt composer (`PaseoPromptEditorView`),
//! lean read-only prompt display (`PaseoPromptTextView`), and shared inline pill renderer (`pills`).

pub mod core;
mod editor;
pub mod file_icons;
mod init;
#[path = "../../../app/gpui/input_init.rs"]
mod input_init;
pub mod pills;
mod prompt_text;
pub mod text_core;
mod view;

#[cfg(test)]
mod prompt_text_tests;
#[cfg(test)]
mod tests;

use view::PromptEditorView;

rn_gpui_module::include_specs!();

/// Called by the app's autolinked entry point.
pub fn rn_gpui_register() {
    react_native_gpui::host_component::register_component(paseo_prompt_editor_view_component::<
        PromptEditorView,
    >());
    prompt_text::register();
}
