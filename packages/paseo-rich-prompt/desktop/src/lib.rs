//! Native GPUI host crate for Paseo's rich prompt composer (`PaseoPromptEditorView`)
//! and shared inline pill renderer (`pills`).

pub mod core;
mod editor;
pub mod file_icons;
mod init;
#[path = "../../../app/gpui/input_init.rs"]
mod input_init;
pub mod pills;
mod view;

#[cfg(test)]
mod tests;

use view::PromptEditorView;

rn_gpui_module::include_specs!();

/// Called by the app's autolinked entry point.
pub fn rn_gpui_register() {
    react_native_gpui::host_component::register_component(paseo_prompt_editor_view_component::<
        PromptEditorView,
    >());
}
