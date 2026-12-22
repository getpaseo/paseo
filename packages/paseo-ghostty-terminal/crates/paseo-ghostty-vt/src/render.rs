//! What to paint. Dirtiness has two levels: the frame says whether anything
//! changed, and each row says whether it did. Both stay set until the painter
//! clears them, so a frame it skips is not lost.

use std::marker::PhantomData;
use std::ptr;

use crate::error::{check, expect, present, Error};
use crate::ffi;
use crate::terminal::{Rgb, Terminal};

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

/// Reusable paint data for one [`Terminal`]. Updating consumes the terminal's
/// change tracking, so keep one `RenderState` per terminal.
pub struct RenderState {
    raw: ffi::GhosttyRenderState,
    rows: ffi::GhosttyRenderStateRowIterator,
    cells: ffi::GhosttyRenderStateRowCells,
    colors: Colors,
}

impl RenderState {
    pub fn new() -> Result<RenderState, Error> {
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

    /// Takes a snapshot of the viewport. The terminal is free again on return.
    pub fn update(&mut self, terminal: &mut Terminal) -> Result<Frame<'_>, Error> {
        // SAFETY: both handles are live and exclusively borrowed.
        check(unsafe { ffi::ghostty_render_state_update(self.raw, terminal.raw) })?;
        let mut colors = ffi::GhosttyRenderStateColors {
            size: std::mem::size_of::<ffi::GhosttyRenderStateColors>(),
            ..Default::default()
        };
        self.read(ffi::GHOSTTY_RENDER_STATE_DATA_COLORS, &mut colors);
        self.colors = Colors {
            foreground: colors.foreground.into(),
            background: colors.background.into(),
            cursor: colors.cursor_has_value.then(|| colors.cursor.into()),
            palette: colors.palette.map(Rgb::from),
        };
        Ok(Frame { state: self })
    }

    fn read<T>(&self, data: ffi::GhosttyRenderStateData, out: &mut T) {
        // SAFETY: callers pass the output type the data kind documents.
        expect(unsafe { ffi::ghostty_render_state_get(self.raw, data, ptr::from_mut(out).cast()) });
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
        self.state
            .read(ffi::GHOSTTY_RENDER_STATE_DATA_DIRTY, &mut dirty);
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
        self.state
            .read(ffi::GHOSTTY_RENDER_STATE_DATA_COLS, &mut cols);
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
        self.state
            .read(ffi::GHOSTTY_RENDER_STATE_DATA_CURSOR, &mut cursor);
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
        self.state
            .read(ffi::GHOSTTY_RENDER_STATE_DATA_ROW_ITERATOR, &mut iterator);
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
        self.read(ffi::GHOSTTY_RENDER_STATE_ROW_DATA_DIRTY, &mut dirty);
        dirty
    }

    pub fn clear_dirty(&mut self) {
        let dirty = false;
        // SAFETY: the option takes a bool.
        expect(unsafe {
            ffi::ghostty_render_state_row_set(
                self.state.rows,
                ffi::GHOSTTY_RENDER_STATE_ROW_OPT_DIRTY,
                ptr::from_ref(&dirty).cast(),
            )
        });
    }

    pub fn id(&self) -> RowId {
        let mut id = ffi::GhosttyRenderStateRowId::default();
        self.read(ffi::GHOSTTY_RENDER_STATE_ROW_DATA_ID, &mut id);
        RowId(id.bits)
    }

    /// The row's cells, left to right.
    pub fn cells(&mut self) -> Cells<'_> {
        let mut cells = self.state.cells;
        self.read(ffi::GHOSTTY_RENDER_STATE_ROW_DATA_CELLS, &mut cells);
        Cells {
            cells,
            colors: &self.state.colors,
            row: PhantomData,
        }
    }

    fn read<T>(&self, data: ffi::GhosttyRenderStateRowData, out: &mut T) {
        // SAFETY: callers pass the output type the data kind documents.
        expect(unsafe {
            ffi::ghostty_render_state_row_get(self.state.rows, data, ptr::from_mut(out).cast())
        });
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
        let bytes = crate::error::encode(|ptr, cap, written| {
            let mut buffer = ffi::GhosttyBuffer { ptr, cap, len: 0 };
            // SAFETY: the data kind takes a GhosttyBuffer of `cap` bytes.
            let result = unsafe {
                ffi::ghostty_render_state_row_cells_get(
                    self.cells,
                    ffi::GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_GRAPHEMES_UTF8,
                    ptr::from_mut(&mut buffer).cast(),
                )
            };
            // SAFETY: `written` comes from the encode helper.
            unsafe { *written = buffer.len };
            result
        })
        .expect("reading a cell's text");
        text.push_str(&String::from_utf8_lossy(&bytes));
    }

    pub fn width(&self) -> CellWidth {
        let mut cell: ffi::GhosttyCell = 0;
        self.read(ffi::GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_RAW, &mut cell);
        let mut wide: ffi::GhosttyCellWide = 0;
        // SAFETY: the data kind takes a GhosttyCellWide.
        expect(unsafe {
            ffi::ghostty_cell_get(
                cell,
                ffi::GHOSTTY_CELL_DATA_WIDE,
                ptr::from_mut(&mut wide).cast(),
            )
        });
        match wide {
            ffi::GHOSTTY_CELL_WIDE_WIDE => CellWidth::Wide,
            ffi::GHOSTTY_CELL_WIDE_SPACER_TAIL => CellWidth::SpacerTail,
            ffi::GHOSTTY_CELL_WIDE_SPACER_HEAD => CellWidth::SpacerHead,
            _ => CellWidth::Narrow,
        }
    }

    /// The text color, before bold, faint or inverse are applied.
    pub fn foreground(&self) -> Rgb {
        self.color(ffi::GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_FG_COLOR)
            .unwrap_or(self.colors.foreground)
    }

    /// `None` when the cell has the terminal's own background.
    pub fn background(&self) -> Option<Rgb> {
        self.color(ffi::GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_BG_COLOR)
    }

    pub fn style(&self) -> CellStyle {
        let mut styled = false;
        self.read(
            ffi::GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_HAS_STYLING,
            &mut styled,
        );
        if !styled {
            return CellStyle::default();
        }
        let mut style = ffi::GhosttyStyle::default();
        self.read(ffi::GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_STYLE, &mut style);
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

    fn color(&self, data: ffi::GhosttyRenderStateRowCellsData) -> Option<Rgb> {
        let mut color = ffi::GhosttyColorRgb::default();
        // SAFETY: the color data kinds take a GhosttyColorRgb.
        let result = unsafe {
            ffi::ghostty_render_state_row_cells_get(
                self.cells,
                data,
                ptr::from_mut(&mut color).cast(),
            )
        };
        present(result).then(|| color.into())
    }

    fn read<T>(&self, data: ffi::GhosttyRenderStateRowCellsData, out: &mut T) {
        // SAFETY: callers pass the output type the data kind documents.
        expect(unsafe {
            ffi::ghostty_render_state_row_cells_get(self.cells, data, ptr::from_mut(out).cast())
        });
    }
}
