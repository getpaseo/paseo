//! The GPUI host for `paseo-ghostty-vt`: the `NativeGhosttyTerminal` TurboModule
//! feeds terminals off the JS thread, and `PaseoGhosttyTerminalView` shows one.
//!
//! The two meet only at a session id, in either order: a view can mount before
//! its session is created and stays attached across a destroy and create.

mod controller;
mod input;
mod menu;
mod module;
mod painter;
mod screen;
mod session;
mod surface;
mod view;

use std::sync::{Arc, LazyLock};

use menu::TerminalMenu;
use module::GhosttyTerminalModule;
use session::SessionRegistry;
use view::TerminalView;

rn_gpui_module::include_specs!();

/// The sessions that the registered module and views share. JS is the only way
/// to change them, so that it hears about every input mode change.
fn shared_registry() -> &'static Arc<SessionRegistry> {
    static REGISTRY: LazyLock<Arc<SessionRegistry>> = LazyLock::new(Arc::default);
    &REGISTRY
}

/// Called by the app's autolinked entry point.
pub fn rn_gpui_register() {
    rn_gpui_module::register(native_ghostty_terminal_module::<GhosttyTerminalModule>());
    react_native_gpui::host_component::register_component(paseo_ghostty_terminal_view_component::<
        TerminalView,
    >());
    react_native_gpui::extensions::register_component_renderer(
        "PaseoGhosttyTerminalView",
        Arc::new(TerminalMenu),
    );
}
