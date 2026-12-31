//! Delegates shared `"Input"` initialization to `packages/app/gpui/input_init.rs`
//! so common shortcuts and `gpui_base::GlobalState` are registered once per `App`.

use gpui::App;

pub fn ensure_initialized(cx: &mut App) {
    crate::input_init::ensure_shared_input_initialized(cx);
}
