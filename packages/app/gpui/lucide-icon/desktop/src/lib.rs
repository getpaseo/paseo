//! Single-node native GPUI host component for Lucide icons (`PaseoLucideIconView`).
//!
//! Renders any Lucide icon from a compressed built-in lookup table via
//! `gpui::Window::paint_svg`, sharing GPUI's `A8Unorm` monochrome glyph atlas
//! across colors, hover states, and themes.

pub mod icons;
pub mod svg;
mod view;

#[cfg(test)]
mod tests;

use view::LucideIconView;

rn_gpui_module::include_specs!();

/// Called by the app's autolinked entry point.
pub fn rn_gpui_register() {
    react_native_gpui::host_component::register_component(paseo_lucide_icon_view_component::<
        LucideIconView,
    >());
}
