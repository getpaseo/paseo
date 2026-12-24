//! A safe terminal engine over the official `libghostty-vt`.
//!
//! [`Terminal`] owns the VT state, and [`Terminal::frame`] turns it into rows
//! and cells to paint. [`KeyEncoder`], [`MouseEncoder`],
//! [`Terminal::encode_paste`] and [`Terminal::encode_focus`] turn input into the
//! bytes the program asked for.
//!
//! This is a view of a terminal whose pty lives elsewhere, so it never replies to
//! queries such as DA1, DSR or OSC 10: no reply channel is registered with
//! Ghostty and the API has none.

mod error;
mod ffi;
mod input;
mod logical_line;
mod render;
mod search;
mod selection;
mod selectors;
mod surface;
mod terminal;
mod working_directory;

#[cfg(test)]
mod abi_test;

pub use error::Error;
pub use input::{
    Key, KeyAction, KeyEncoder, KeyEvent, Mods, MouseAction, MouseButton, MouseEncoder, MouseEvent,
    WheelDirection,
};
pub use logical_line::{Hyperlink, LineCell, LogicalLine};
pub use render::{
    Cell, CellStyle, CellWidth, Cells, Colors, Cursor, CursorPosition, CursorStyle, Dirty, Frame,
    Row, RowId, Rows, Underline,
};
pub use search::{MatchSpan, Search, SearchResults};
pub use selection::{Autoscroll, Click, Selection, Shown};
pub use surface::{Pointer, SurfaceGeometry};
pub use terminal::{
    CharacterWidths, InputModes, MouseFormat, MouseTracking, Palette, Rgb, Scrollbar, Terminal,
    TerminalOptions, SCROLLBACK_BYTE_LIMIT,
};
pub use working_directory::WorkingDirectory;

/// The version of the linked `libghostty-vt`.
pub fn library_version() -> &'static str {
    // SAFETY: returns a static, NUL-terminated string.
    let version = unsafe { std::ffi::CStr::from_ptr(ffi::ghostty_version()) };
    version.to_str().expect("the version is ASCII")
}
