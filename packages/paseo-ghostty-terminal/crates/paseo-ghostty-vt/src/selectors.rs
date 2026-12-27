//! The C getters and setters take a selector and an untyped pointer. Each
//! selector is bound here, once, to the type the headers document for it, so a
//! call site cannot pass storage of another type.

use std::marker::PhantomData;
use std::ptr;

use crate::error::expect;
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
    MODE: ffi::GhosttyTerminalModeConfig = GHOSTTY_TERMINAL_OPT_MODE,
    MODE_DEFAULT: ffi::GhosttyTerminalModeConfig = GHOSTTY_TERMINAL_OPT_MODE_DEFAULT,
    COLOR_PALETTE: [ffi::GhosttyColorRgb; 256] = GHOSTTY_TERMINAL_OPT_COLOR_PALETTE,
    COLOR_FOREGROUND: ffi::GhosttyColorRgb = GHOSTTY_TERMINAL_OPT_COLOR_FOREGROUND,
    COLOR_BACKGROUND: ffi::GhosttyColorRgb = GHOSTTY_TERMINAL_OPT_COLOR_BACKGROUND,
    COLOR_CURSOR: ffi::GhosttyColorRgb = GHOSTTY_TERMINAL_OPT_COLOR_CURSOR,
    SELECTION: ffi::GhosttySelection = GHOSTTY_TERMINAL_OPT_SELECTION,
    DEFAULT_CURSOR_STYLE: ffi::GhosttyCursorStyle = GHOSTTY_TERMINAL_OPT_DEFAULT_CURSOR_STYLE,
    DEFAULT_CURSOR_BLINK: bool = GHOSTTY_TERMINAL_OPT_DEFAULT_CURSOR_BLINK,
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
    SELECTION: ffi::GhosttySelection = GHOSTTY_TERMINAL_DATA_SELECTION,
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
    SELECTION: ffi::GhosttyRenderStateRowSelection = GHOSTTY_RENDER_STATE_ROW_DATA_SELECTION,
});

selectors!(RowOption(ffi::GhosttyRenderStateRowOption) {
    DIRTY: bool = GHOSTTY_RENDER_STATE_ROW_OPT_DIRTY,
});

selectors!(CellData(ffi::GhosttyCellData) {
    WIDE: ffi::GhosttyCellWide = GHOSTTY_CELL_DATA_WIDE,
    HAS_HYPERLINK: bool = GHOSTTY_CELL_DATA_HAS_HYPERLINK,
});

/// Reads what `data` selects from a cell.
pub(crate) fn read_cell<T>(cell: ffi::GhosttyCell, data: CellData<T>, out: &mut T) {
    let out = ptr::from_mut(out).cast();
    // SAFETY: the selector fixes `T`.
    expect(unsafe { ffi::ghostty_cell_get(cell, data.raw(), out) });
}

selectors!(GridRowData(ffi::GhosttyRowData) {
    WRAPS: bool = GHOSTTY_ROW_DATA_WRAP,
    CONTINUES: bool = GHOSTTY_ROW_DATA_WRAP_CONTINUATION,
});

selectors!(CellsData(ffi::GhosttyRenderStateRowCellsData) {
    RAW: ffi::GhosttyCell = GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_RAW,
    STYLE: ffi::GhosttyStyle = GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_STYLE,
    HAS_STYLING: bool = GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_HAS_STYLING,
    FG_COLOR: ffi::GhosttyColorRgb = GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_FG_COLOR,
    BG_COLOR: ffi::GhosttyColorRgb = GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_BG_COLOR,
    GRAPHEMES_UTF8: ffi::GhosttyBuffer = GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_GRAPHEMES_UTF8,
});

selectors!(KeyEncoderOption(ffi::GhosttyKeyEncoderOption) {
    MACOS_OPTION_AS_ALT: ffi::GhosttyOptionAsAlt = GHOSTTY_KEY_ENCODER_OPT_MACOS_OPTION_AS_ALT,
});

selectors!(MouseEncoderOption(ffi::GhosttyMouseEncoderOption) {
    SIZE: ffi::GhosttyMouseEncoderSize = GHOSTTY_MOUSE_ENCODER_OPT_SIZE,
    ANY_BUTTON_PRESSED: bool = GHOSTTY_MOUSE_ENCODER_OPT_ANY_BUTTON_PRESSED,
    TRACK_LAST_CELL: bool = GHOSTTY_MOUSE_ENCODER_OPT_TRACK_LAST_CELL,
});

selectors!(SearchOption(ffi::GhosttySearchOption) {
    NEEDLE: ffi::GhosttyString = GHOSTTY_SEARCH_OPT_NEEDLE,
});

selectors!(SearchData(ffi::GhosttySearchData) {
    STATUS: ffi::GhosttySearchStatus = GHOSTTY_SEARCH_DATA_STATUS,
    NEEDLE: ffi::GhosttyString = GHOSTTY_SEARCH_DATA_NEEDLE,
    TOTAL_MATCHES: usize = GHOSTTY_SEARCH_DATA_TOTAL_MATCHES,
    SELECTED_INDEX: usize = GHOSTTY_SEARCH_DATA_SELECTED_INDEX,
    SELECTED_MATCH: ffi::GhosttySelection = GHOSTTY_SEARCH_DATA_SELECTED_MATCH,
    VIEWPORT_MATCHES: ffi::GhosttySelectionBuffer = GHOSTTY_SEARCH_DATA_VIEWPORT_MATCHES,
});

selectors!(GestureData(ffi::GhosttySelectionGestureData) {
    AUTOSCROLL: ffi::GhosttySelectionGestureAutoscroll = GHOSTTY_SELECTION_GESTURE_DATA_AUTOSCROLL,
    ANCHOR: ffi::GhosttyGridRef = GHOSTTY_SELECTION_GESTURE_DATA_ANCHOR,
});

selectors!(GestureOption(ffi::GhosttySelectionGestureEventOption) {
    REF: ffi::GhosttyGridRef = GHOSTTY_SELECTION_GESTURE_EVENT_OPT_REF,
    POSITION: ffi::GhosttySurfacePosition = GHOSTTY_SELECTION_GESTURE_EVENT_OPT_POSITION,
    BEHAVIORS: ffi::GhosttySelectionGestureBehaviors = GHOSTTY_SELECTION_GESTURE_EVENT_OPT_BEHAVIORS,
    RECTANGLE: bool = GHOSTTY_SELECTION_GESTURE_EVENT_OPT_RECTANGLE,
    GEOMETRY: ffi::GhosttySelectionGestureGeometry = GHOSTTY_SELECTION_GESTURE_EVENT_OPT_GEOMETRY,
    VIEWPORT: ffi::GhosttyPointCoordinate = GHOSTTY_SELECTION_GESTURE_EVENT_OPT_VIEWPORT,
});

selectors!(FormatterOption(ffi::GhosttyFormatterOption) {
    UNWRAP: bool = GHOSTTY_FORMATTER_OPT_UNWRAP,
    SELECTION: ffi::GhosttySelection = GHOSTTY_FORMATTER_OPT_SELECTION,
});
