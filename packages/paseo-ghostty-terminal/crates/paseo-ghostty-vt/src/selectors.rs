//! The C getters and setters take a selector and an untyped pointer. Each
//! selector is bound here, once, to the type the headers document for it, so a
//! call site cannot pass storage of another type.

use std::marker::PhantomData;

use crate::ffi;

macro_rules! selectors {
    ($family:ident($raw:ty) { $($name:ident: $type:ty = $selector:ident,)* }) => {
        #[derive(Clone, Copy)]
        pub(crate) struct $family<T>($raw, PhantomData<T>);

        impl<T> $family<T> {
            pub(crate) fn raw(self) -> $raw {
                self.0
            }
        }

        impl $family<()> {
            $(pub(crate) const $name: $family<$type> = $family(ffi::$selector, PhantomData);)*
        }
    };
}

selectors!(TerminalOption(ffi::GhosttyTerminalOption) {
    SCROLLBACK_MAX_LINES: usize = GHOSTTY_TERMINAL_OPT_SCROLLBACK_MAX_LINES,
    SCROLLBACK_MAX_BYTES: usize = GHOSTTY_TERMINAL_OPT_SCROLLBACK_MAX_BYTES,
    KITTY_IMAGE_STORAGE_LIMIT: u64 = GHOSTTY_TERMINAL_OPT_KITTY_IMAGE_STORAGE_LIMIT,
    MODE_DEFAULT: ffi::GhosttyTerminalModeConfig = GHOSTTY_TERMINAL_OPT_MODE_DEFAULT,
    COLOR_PALETTE: [ffi::GhosttyColorRgb; 256] = GHOSTTY_TERMINAL_OPT_COLOR_PALETTE,
    COLOR_FOREGROUND: ffi::GhosttyColorRgb = GHOSTTY_TERMINAL_OPT_COLOR_FOREGROUND,
    COLOR_BACKGROUND: ffi::GhosttyColorRgb = GHOSTTY_TERMINAL_OPT_COLOR_BACKGROUND,
    COLOR_CURSOR: ffi::GhosttyColorRgb = GHOSTTY_TERMINAL_OPT_COLOR_CURSOR,
});

selectors!(TerminalData(ffi::GhosttyTerminalData) {
    COLS: u16 = GHOSTTY_TERMINAL_DATA_COLS,
    ROWS: u16 = GHOSTTY_TERMINAL_DATA_ROWS,
    MODE: ffi::GhosttyTerminalModeConfig = GHOSTTY_TERMINAL_DATA_MODE,
    ACTIVE_SCREEN: ffi::GhosttyTerminalScreen = GHOSTTY_TERMINAL_DATA_ACTIVE_SCREEN,
    KITTY_KEYBOARD_FLAGS: u8 = GHOSTTY_TERMINAL_DATA_KITTY_KEYBOARD_FLAGS,
    VIEWPORT_ACTIVE: bool = GHOSTTY_TERMINAL_DATA_VIEWPORT_ACTIVE,
    SCROLLBAR: ffi::GhosttyTerminalScrollbar = GHOSTTY_TERMINAL_DATA_SCROLLBAR,
    TITLE: ffi::GhosttyString = GHOSTTY_TERMINAL_DATA_TITLE,
    PWD: ffi::GhosttyString = GHOSTTY_TERMINAL_DATA_PWD,
});

selectors!(FrameData(ffi::GhosttyRenderStateData) {
    COLS: u16 = GHOSTTY_RENDER_STATE_DATA_COLS,
    DIRTY: ffi::GhosttyRenderStateDirty = GHOSTTY_RENDER_STATE_DATA_DIRTY,
    COLORS: ffi::GhosttyRenderStateColors = GHOSTTY_RENDER_STATE_DATA_COLORS,
    CURSOR: ffi::GhosttyRenderStateCursor = GHOSTTY_RENDER_STATE_DATA_CURSOR,
    ROW_ITERATOR: ffi::GhosttyRenderStateRowIterator = GHOSTTY_RENDER_STATE_DATA_ROW_ITERATOR,
});

selectors!(RowData(ffi::GhosttyRenderStateRowData) {
    DIRTY: bool = GHOSTTY_RENDER_STATE_ROW_DATA_DIRTY,
    ID: ffi::GhosttyRenderStateRowId = GHOSTTY_RENDER_STATE_ROW_DATA_ID,
    CELLS: ffi::GhosttyRenderStateRowCells = GHOSTTY_RENDER_STATE_ROW_DATA_CELLS,
});

selectors!(RowOption(ffi::GhosttyRenderStateRowOption) {
    DIRTY: bool = GHOSTTY_RENDER_STATE_ROW_OPT_DIRTY,
});

selectors!(CellData(ffi::GhosttyCellData) {
    WIDE: ffi::GhosttyCellWide = GHOSTTY_CELL_DATA_WIDE,
});

selectors!(CellsData(ffi::GhosttyRenderStateRowCellsData) {
    RAW: ffi::GhosttyCell = GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_RAW,
    STYLE: ffi::GhosttyStyle = GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_STYLE,
    HAS_STYLING: bool = GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_HAS_STYLING,
    FG_COLOR: ffi::GhosttyColorRgb = GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_FG_COLOR,
    BG_COLOR: ffi::GhosttyColorRgb = GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_BG_COLOR,
    GRAPHEMES_UTF8: ffi::GhosttyBuffer = GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_GRAPHEMES_UTF8,
});
