//! What to paint. Dirtiness has two levels: the frame says whether anything
//! changed, and each row says whether it did. Both stay set until the painter
//! clears them, so a frame it skips is not lost.

use std::marker::PhantomData;
use std::ptr;

use crate::error::{check, expect, present, Error};
use crate::ffi;
use crate::selectors::{CellData, CellsData, FrameData, RowData, RowOption};
use crate::terminal::Rgb;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Dirty {
    /// Nothing to repaint.
    Clean,
    /// Only the dirty rows changed.
    Partial,
    /// Repaint everything, for example after a resize or a scroll.
    Full,
}

#[derive(Clone, Debug)]
pub struct Colors {
    pub foreground: Rgb,
    pub background: Rgb,
    pub cursor: Option<Rgb>,
    pub palette: [Rgb; 256],
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CursorStyle {
    Bar,
    Block,
    Underline,
    HollowBlock,
}

impl CursorStyle {
    pub(crate) fn raw(self) -> ffi::GhosttyCursorStyle {
        match self {
            CursorStyle::Bar => ffi::GHOSTTY_CURSOR_STYLE_BAR,
            CursorStyle::Block => ffi::GHOSTTY_CURSOR_STYLE_BLOCK,
            CursorStyle::Underline => ffi::GHOSTTY_CURSOR_STYLE_UNDERLINE,
            CursorStyle::HollowBlock => ffi::GHOSTTY_CURSOR_STYLE_BLOCK_HOLLOW,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CursorPosition {
    pub column: u16,
    pub row: u16,
    /// The cursor is on the second cell of a wide character.
    pub on_wide_tail: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Cursor {
    /// `None` while the cursor is scrolled out of the viewport.
    pub position: Option<CursorPosition>,
    /// Chosen by the program with DECSCUSR.
    pub style: CursorStyle,
    pub visible: bool,
    pub blinking: bool,
    pub password_input: bool,
}

/// Identifies a row's content across scrolling, so layout can be cached.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct RowId([u64; 2]);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CellWidth {
    Narrow,
    Wide,
    /// The second cell of a wide character. Paint nothing.
    SpacerTail,
    /// Padding at a line end where a wide character did not fit.
    SpacerHead,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Underline {
    #[default]
    None,
    Single,
    Double,
    Curly,
    Dotted,
    Dashed,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct CellStyle {
    pub bold: bool,
    pub italic: bool,
    /// Also called dim.
    pub faint: bool,
    pub blink: bool,
    /// The painter swaps foreground and background.
    pub inverse: bool,
    pub invisible: bool,
    pub strikethrough: bool,
    pub overline: bool,
    pub underline: Underline,
    pub underline_color: Option<Rgb>,
}

/// The reusable paint data a terminal owns.
pub(crate) struct RenderState {
    raw: ffi::GhosttyRenderState,
    rows: ffi::GhosttyRenderStateRowIterator,
    cells: ffi::GhosttyRenderStateRowCells,
    colors: Colors,
}

impl RenderState {
    pub(crate) fn new() -> Result<RenderState, Error> {
        let mut state = RenderState {
            raw: ptr::null_mut(),
            rows: ptr::null_mut(),
            cells: ptr::null_mut(),
            colors: Colors {
                foreground: Rgb::default(),
                background: Rgb::default(),
                cursor: None,
                palette: [Rgb::default(); 256],
            },
        };
        // SAFETY: each handle is owned by `state`, whose drop accepts NULL.
        unsafe {
            check(ffi::ghostty_render_state_new(ptr::null(), &mut state.raw))?;
            check(ffi::ghostty_render_state_row_iterator_new(
                ptr::null(),
                &mut state.rows,
            ))?;
            check(ffi::ghostty_render_state_row_cells_new(
                ptr::null(),
                &mut state.cells,
            ))?;
        }
        Ok(state)
    }

    /// # Safety
    ///
    /// `terminal` must be live, and always the same one: updating consumes its
    /// change tracking.
    pub(crate) unsafe fn update(
        &mut self,
        terminal: ffi::GhosttyTerminal,
    ) -> Result<Frame<'_>, Error> {
        // SAFETY: the caller vouches for the terminal.
        check(unsafe { ffi::ghostty_render_state_update(self.raw, terminal) })?;
        Ok(self.captured())
    }

    /// The handle, for capturing from a callback.
    pub(crate) fn raw(&self) -> ffi::GhosttyRenderState {
        self.raw
    }

    /// The frame of the last update.
    pub(crate) fn captured(&mut self) -> Frame<'_> {
        let mut colors = ffi::GhosttyRenderStateColors {
            size: std::mem::size_of::<ffi::GhosttyRenderStateColors>(),
            ..Default::default()
        };
        self.read(FrameData::COLORS, &mut colors);
        self.colors = Colors {
            foreground: colors.foreground.into(),
            background: colors.background.into(),
            cursor: colors.cursor_has_value.then(|| colors.cursor.into()),
            palette: colors.palette.map(Rgb::from),
        };
        Frame { state: self }
    }

    fn read<T>(&self, data: FrameData<T>, out: &mut T) {
        let out = ptr::from_mut(out).cast();
        // SAFETY: the selector fixes `T`.
        expect(unsafe { ffi::ghostty_render_state_get(self.raw, data.raw(), out) });
    }
}

impl Drop for RenderState {
    fn drop(&mut self) {
        // SAFETY: the handles are owned here; freeing NULL is a no-op.
        unsafe {
            ffi::ghostty_render_state_row_cells_free(self.cells);
            ffi::ghostty_render_state_row_iterator_free(self.rows);
            ffi::ghostty_render_state_free(self.raw);
        }
    }
}

pub struct Frame<'a> {
    state: &'a mut RenderState,
}

impl Frame<'_> {
    pub fn dirty(&self) -> Dirty {
        let mut dirty: ffi::GhosttyRenderStateDirty = 0;
        self.state.read(FrameData::DIRTY, &mut dirty);
        match dirty {
            ffi::GHOSTTY_RENDER_STATE_DIRTY_FALSE => Dirty::Clean,
            ffi::GHOSTTY_RENDER_STATE_DIRTY_PARTIAL => Dirty::Partial,
            _ => Dirty::Full,
        }
    }

    /// Clears the frame's and every row's dirty flag, after painting them all.
    pub fn mark_clean(&mut self) {
        // SAFETY: the handle is live.
        expect(unsafe { ffi::ghostty_render_state_clean(self.state.raw) });
    }

    pub fn cols(&self) -> u16 {
        let mut cols = 0u16;
        self.state.read(FrameData::COLS, &mut cols);
        cols
    }

    pub fn colors(&self) -> &Colors {
        &self.state.colors
    }

    pub fn cursor(&self) -> Cursor {
        let mut cursor = ffi::GhosttyRenderStateCursor {
            size: std::mem::size_of::<ffi::GhosttyRenderStateCursor>(),
            ..Default::default()
        };
        self.state.read(FrameData::CURSOR, &mut cursor);
        Cursor {
            position: cursor.viewport_has_value.then_some(CursorPosition {
                column: cursor.viewport_x,
                row: cursor.viewport_y,
                on_wide_tail: cursor.wide_tail,
            }),
            style: match cursor.visual_style {
                ffi::GHOSTTY_CURSOR_STYLE_BAR => CursorStyle::Bar,
                ffi::GHOSTTY_CURSOR_STYLE_UNDERLINE => CursorStyle::Underline,
                ffi::GHOSTTY_CURSOR_STYLE_BLOCK_HOLLOW => CursorStyle::HollowBlock,
                _ => CursorStyle::Block,
            },
            visible: cursor.visible,
            blinking: cursor.blinking,
            password_input: cursor.password_input,
        }
    }

    /// The viewport's rows, top to bottom.
    pub fn rows(&mut self) -> Rows<'_> {
        let mut iterator = self.state.rows;
        self.state.read(FrameData::ROW_ITERATOR, &mut iterator);
        Rows {
            state: self.state,
            next: 0,
        }
    }
}

pub struct Rows<'a> {
    state: &'a mut RenderState,
    next: u16,
}

impl Rows<'_> {
    /// A lending iterator: each row is valid until the next call.
    #[allow(clippy::should_implement_trait)]
    pub fn next(&mut self) -> Option<Row<'_>> {
        // SAFETY: the iterator was filled from this state, which is borrowed.
        if !unsafe { ffi::ghostty_render_state_row_iterator_next(self.state.rows) } {
            return None;
        }
        let index = self.next;
        self.next += 1;
        Some(Row {
            state: self.state,
            index,
        })
    }
}

pub struct Row<'a> {
    state: &'a mut RenderState,
    index: u16,
}

impl Row<'_> {
    /// The row's position in the viewport.
    pub fn index(&self) -> u16 {
        self.index
    }

    pub fn is_dirty(&self) -> bool {
        let mut dirty = false;
        self.read(RowData::DIRTY, &mut dirty);
        dirty
    }

    pub fn clear_dirty(&mut self) {
        self.set(RowOption::DIRTY, &false);
    }

    pub fn id(&self) -> RowId {
        let mut id = ffi::GhosttyRenderStateRowId::default();
        self.read(RowData::ID, &mut id);
        RowId(id.bits)
    }

    /// The first and last selected columns, both included. A cell is selected when
    /// its first column is in the range: a wide character may end it on either of
    /// its columns.
    pub fn selection(&self) -> Option<(u16, u16)> {
        let mut selection = ffi::GhosttyRenderStateRowSelection {
            size: std::mem::size_of::<ffi::GhosttyRenderStateRowSelection>(),
            ..Default::default()
        };
        present(self.get(RowData::SELECTION, &mut selection))
            .then_some((selection.start_x, selection.end_x))
    }

    /// The row's cells, left to right.
    pub fn cells(&mut self) -> Cells<'_> {
        let mut cells = self.state.cells;
        self.read(RowData::CELLS, &mut cells);
        Cells {
            cells,
            colors: &self.state.colors,
            row: PhantomData,
        }
    }

    fn set<T>(&mut self, option: RowOption<T>, value: &T) {
        let value = ptr::from_ref(value).cast();
        // SAFETY: the selector fixes `T`.
        expect(unsafe { ffi::ghostty_render_state_row_set(self.state.rows, option.raw(), value) });
    }

    fn read<T>(&self, data: RowData<T>, out: &mut T) {
        expect(self.get(data, out));
    }

    fn get<T>(&self, data: RowData<T>, out: &mut T) -> ffi::GhosttyResult {
        let out = ptr::from_mut(out).cast();
        // SAFETY: the selector fixes `T`.
        unsafe { ffi::ghostty_render_state_row_get(self.state.rows, data.raw(), out) }
    }
}

pub struct Cells<'a> {
    cells: ffi::GhosttyRenderStateRowCells,
    colors: &'a Colors,
    row: PhantomData<&'a mut RenderState>,
}

impl Cells<'_> {
    /// A lending iterator: each cell is valid until the next call.
    #[allow(clippy::should_implement_trait)]
    pub fn next(&mut self) -> Option<Cell<'_>> {
        // SAFETY: the cells were filled from the row that is borrowed.
        if !unsafe { ffi::ghostty_render_state_row_cells_next(self.cells) } {
            return None;
        }
        Some(Cell {
            cells: self.cells,
            colors: self.colors,
        })
    }
}

pub struct Cell<'a> {
    cells: ffi::GhosttyRenderStateRowCells,
    colors: &'a Colors,
}

impl Cell<'_> {
    /// Appends the cell's grapheme cluster. A blank cell appends nothing.
    pub fn text(&self, text: &mut String) {
        // Painting reads every cell, so only an unusually long cluster allocates.
        let mut short = [0; 32];
        match self.graphemes(&mut short) {
            Ok(length) => text.push_str(&String::from_utf8_lossy(&short[..length])),
            Err(needed) => {
                let mut long = vec![0; needed];
                let length = self
                    .graphemes(&mut long)
                    .expect("the cluster fits the size it reported");
                text.push_str(&String::from_utf8_lossy(&long[..length]));
            }
        }
    }

    /// Writes the cluster to `out` and returns its length, or `Err` with the
    /// length it needs.
    fn graphemes(&self, out: &mut [u8]) -> Result<usize, usize> {
        let mut buffer = ffi::GhosttyBuffer {
            ptr: out.as_mut_ptr(),
            cap: out.len(),
            len: 0,
        };
        // The library writes at most `cap` bytes into `out`.
        let result = self.get(CellsData::GRAPHEMES_UTF8, &mut buffer);
        if result == ffi::GHOSTTY_OUT_OF_SPACE {
            return Err(buffer.len);
        }
        expect(result);
        Ok(buffer.len)
    }

    pub fn width(&self) -> CellWidth {
        let mut cell: ffi::GhosttyCell = 0;
        self.read(CellsData::RAW, &mut cell);
        let mut wide: ffi::GhosttyCellWide = 0;
        read_cell(cell, CellData::WIDE, &mut wide);
        match wide {
            ffi::GHOSTTY_CELL_WIDE_WIDE => CellWidth::Wide,
            ffi::GHOSTTY_CELL_WIDE_SPACER_TAIL => CellWidth::SpacerTail,
            ffi::GHOSTTY_CELL_WIDE_SPACER_HEAD => CellWidth::SpacerHead,
            _ => CellWidth::Narrow,
        }
    }

    /// The text color, before bold, faint or inverse are applied.
    pub fn foreground(&self) -> Rgb {
        self.color(CellsData::FG_COLOR)
            .unwrap_or(self.colors.foreground)
    }

    /// `None` when the cell has the terminal's own background.
    pub fn background(&self) -> Option<Rgb> {
        self.color(CellsData::BG_COLOR)
    }

    pub fn style(&self) -> CellStyle {
        let mut styled = false;
        self.read(CellsData::HAS_STYLING, &mut styled);
        if !styled {
            return CellStyle::default();
        }
        let mut style = ffi::GhosttyStyle::default();
        self.read(CellsData::STYLE, &mut style);
        let has = |flag| style.flags & flag != 0;
        let underline = (style.flags >> ffi::GHOSTTY_STYLE_UNDERLINE_SHIFT) & 0x7;
        CellStyle {
            bold: has(ffi::GHOSTTY_STYLE_FLAG_BOLD),
            italic: has(ffi::GHOSTTY_STYLE_FLAG_ITALIC),
            faint: has(ffi::GHOSTTY_STYLE_FLAG_FAINT),
            blink: has(ffi::GHOSTTY_STYLE_FLAG_BLINK),
            inverse: has(ffi::GHOSTTY_STYLE_FLAG_INVERSE),
            invisible: has(ffi::GHOSTTY_STYLE_FLAG_INVISIBLE),
            strikethrough: has(ffi::GHOSTTY_STYLE_FLAG_STRIKETHROUGH),
            overline: has(ffi::GHOSTTY_STYLE_FLAG_OVERLINE),
            underline: match u32::from(underline) {
                ffi::GHOSTTY_SGR_UNDERLINE_SINGLE => Underline::Single,
                ffi::GHOSTTY_SGR_UNDERLINE_DOUBLE => Underline::Double,
                ffi::GHOSTTY_SGR_UNDERLINE_CURLY => Underline::Curly,
                ffi::GHOSTTY_SGR_UNDERLINE_DOTTED => Underline::Dotted,
                ffi::GHOSTTY_SGR_UNDERLINE_DASHED => Underline::Dashed,
                _ => Underline::None,
            },
            underline_color: self.style_color(style.underline_color),
        }
    }

    fn style_color(&self, color: ffi::GhosttyStyleColor) -> Option<Rgb> {
        // SAFETY: the tag says which union member the library wrote.
        unsafe {
            match ffi::GhosttyStyleColorTag::from(color.tag) {
                ffi::GHOSTTY_STYLE_COLOR_PALETTE => {
                    Some(self.colors.palette[usize::from(color.value.palette)])
                }
                ffi::GHOSTTY_STYLE_COLOR_RGB => Some(color.value.rgb.into()),
                _ => None,
            }
        }
    }

    fn color(&self, data: CellsData<ffi::GhosttyColorRgb>) -> Option<Rgb> {
        let mut color = ffi::GhosttyColorRgb::default();
        let result = self.get(data, &mut color);
        present(result).then(|| color.into())
    }

    fn read<T>(&self, data: CellsData<T>, out: &mut T) {
        expect(self.get(data, out));
    }

    fn get<T>(&self, data: CellsData<T>, out: &mut T) -> ffi::GhosttyResult {
        let out = ptr::from_mut(out).cast();
        // SAFETY: the selector fixes `T`.
        unsafe { ffi::ghostty_render_state_row_cells_get(self.cells, data.raw(), out) }
    }
}

fn read_cell<T>(cell: ffi::GhosttyCell, data: CellData<T>, out: &mut T) {
    let out = ptr::from_mut(out).cast();
    // SAFETY: the selector fixes `T`.
    expect(unsafe { ffi::ghostty_cell_get(cell, data.raw(), out) });
}
