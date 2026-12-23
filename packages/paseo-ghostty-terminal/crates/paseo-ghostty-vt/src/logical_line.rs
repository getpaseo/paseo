//! A line as a program wrote it: a row and the rows it wrapped onto, read from
//! the grid, so that it can reach past the viewport.

use std::ops::Range;
use std::ptr;

use crate::error::{check, expect};
use crate::ffi;
use crate::selectors::{CellData, GridRowData};
use crate::terminal::Terminal;

/// How many cells a line is followed up, and down, from the row asked for.
const REACH: u64 = 2048;

/// Rows that soft-wrapped into one another, as text.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LogicalLine {
    /// Blank cells are spaces. Those after the last written cell are left off.
    pub text: String,
    /// The cells `text` came from, in order. The spacers of wide characters have
    /// none of their own.
    pub cells: Vec<LineCell>,
    /// The OSC 8 links in the line, in order.
    pub hyperlinks: Vec<Hyperlink>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LineCell {
    /// Rows below the top of the viewport. Negative above it.
    pub row: i64,
    pub column: u16,
    /// It covers `column` and the one after.
    pub wide: bool,
    /// Where its text ends in [`LogicalLine::text`].
    pub text_end: usize,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Hyperlink {
    pub uri: String,
    /// The bytes of [`LogicalLine::text`] that link to it.
    pub text: Range<usize>,
}

impl LogicalLine {
    /// Where the text of the cell covering `column` of viewport row `row`
    /// starts, or `None` if the line has nothing there.
    pub fn offset_at(&self, column: u16, row: u16) -> Option<usize> {
        let mut start = 0;
        for cell in &self.cells {
            let last = cell.column + u16::from(cell.wide);
            if cell.row == i64::from(row) && (cell.column..=last).contains(&column) {
                return Some(start);
            }
            start = cell.text_end;
        }
        None
    }

    /// The cells whose text overlaps `text[range]`.
    pub fn cells_in(&self, range: Range<usize>) -> impl Iterator<Item = &LineCell> {
        let mut start = 0;
        self.cells.iter().filter(move |cell| {
            let overlaps = start < range.end && cell.text_end > range.start;
            start = cell.text_end;
            overlaps
        })
    }
}

impl Terminal {
    /// The line through the cell at `column` of viewport row `row`, or `None`
    /// outside the grid.
    pub fn logical_line(&self, column: u16, row: u16) -> Option<LogicalLine> {
        let cols = self.cols();
        if column >= cols || row >= self.rows() {
            return None;
        }
        let scrollbar = self.scrollbar();
        let asked = scrollbar.offset + u64::from(row);
        let reach = REACH.div_ceil(u64::from(cols));

        let mut first = asked;
        while first > 0 && asked - first < reach && self.row_flag(first, GridRowData::CONTINUES) {
            first -= 1;
        }
        let mut last = asked;
        while last + 1 < scrollbar.total
            && last - asked < reach
            && self.row_flag(last, GridRowData::WRAPS)
        {
            last += 1;
        }

        let mut line = LogicalLine {
            text: String::new(),
            cells: Vec::new(),
            hyperlinks: Vec::new(),
        };
        // Where the line ends once the blank cells after its text are left off.
        let (mut text_length, mut cell_count) = (0, 0);
        for screen_row in first..=last {
            for column in 0..cols {
                let reference = self.grid_ref(column, screen_row);
                let cell = raw_cell(&reference);
                let mut wide: ffi::GhosttyCellWide = 0;
                read_cell(cell, CellData::WIDE, &mut wide);
                if wide == ffi::GHOSTTY_CELL_WIDE_SPACER_TAIL
                    || wide == ffi::GHOSTTY_CELL_WIDE_SPACER_HEAD
                {
                    continue;
                }
                let start = line.text.len();
                let written = push_graphemes(&reference, &mut line.text);
                if !written {
                    line.text.push(' ');
                }
                line.cells.push(LineCell {
                    row: screen_row as i64 - scrollbar.offset as i64,
                    column,
                    wide: wide == ffi::GHOSTTY_CELL_WIDE_WIDE,
                    text_end: line.text.len(),
                });
                let mut linked = false;
                read_cell(cell, CellData::HAS_HYPERLINK, &mut linked);
                if linked {
                    push_hyperlink(
                        &mut line.hyperlinks,
                        hyperlink_uri(&reference),
                        start..line.text.len(),
                    );
                }
                if written || linked {
                    (text_length, cell_count) = (line.text.len(), line.cells.len());
                }
            }
        }
        line.text.truncate(text_length);
        line.cells.truncate(cell_count);
        Some(line)
    }

    /// `row` counts from the top of the scrollback, and must exist.
    fn grid_ref(&self, column: u16, row: u64) -> ffi::GhosttyGridRef {
        let point = ffi::GhosttyPoint {
            tag: ffi::GHOSTTY_POINT_TAG_SCREEN,
            value: ffi::GhosttyPointValue {
                coordinate: ffi::GhosttyPointCoordinate {
                    x: column,
                    y: u32::try_from(row).expect("a row of the screen"),
                },
            },
        };
        let mut reference = ffi::GhosttyGridRef::default();
        // SAFETY: the handle is live. The reference is used before the terminal
        // can change, since `&self` is borrowed throughout.
        check(unsafe { ffi::ghostty_terminal_grid_ref(self.raw(), point, &mut reference) })
            .expect("a cell of the screen");
        reference
    }

    fn row_flag(&self, row: u64, data: GridRowData<bool>) -> bool {
        let reference = self.grid_ref(0, row);
        let mut raw: ffi::GhosttyRow = 0;
        // SAFETY: the reference is current.
        expect(unsafe { ffi::ghostty_grid_ref_row(&reference, &mut raw) });
        let mut set = false;
        let out = ptr::from_mut(&mut set).cast();
        // SAFETY: the selector fixes the type of `set`.
        expect(unsafe { ffi::ghostty_row_get(raw, data.raw(), out) });
        set
    }
}

fn raw_cell(reference: &ffi::GhosttyGridRef) -> ffi::GhosttyCell {
    let mut cell: ffi::GhosttyCell = 0;
    // SAFETY: the reference is current.
    expect(unsafe { ffi::ghostty_grid_ref_cell(reference, &mut cell) });
    cell
}

fn read_cell<T>(cell: ffi::GhosttyCell, data: CellData<T>, out: &mut T) {
    let out = ptr::from_mut(out).cast();
    // SAFETY: the selector fixes `T`.
    expect(unsafe { ffi::ghostty_cell_get(cell, data.raw(), out) });
}

/// Appends the cell's grapheme cluster. Returns whether it has one.
fn push_graphemes(reference: &ffi::GhosttyGridRef, text: &mut String) -> bool {
    let codepoints = read_buffer(0u32, |buffer, length, written| {
        // SAFETY: the reference is current and `buffer` holds `length`.
        unsafe { ffi::ghostty_grid_ref_graphemes(reference, buffer, length, written) }
    });
    text.extend(codepoints.iter().filter_map(|&code| char::from_u32(code)));
    !codepoints.is_empty()
}

fn hyperlink_uri(reference: &ffi::GhosttyGridRef) -> String {
    let uri = read_buffer(0u8, |buffer, length, written| {
        // SAFETY: the reference is current and `buffer` holds `length`.
        unsafe { ffi::ghostty_grid_ref_hyperlink_uri(reference, buffer, length, written) }
    });
    String::from_utf8_lossy(&uri).into_owned()
}

/// Calls a getter that writes into a buffer and says how much it needs.
fn read_buffer<T: Copy>(
    zero: T,
    get: impl Fn(*mut T, usize, *mut usize) -> ffi::GhosttyResult,
) -> Vec<T> {
    let mut buffer = vec![zero; 8];
    let mut written = 0;
    let mut result = get(buffer.as_mut_ptr(), buffer.len(), &mut written);
    if result == ffi::GHOSTTY_OUT_OF_SPACE {
        buffer.resize(written, zero);
        result = get(buffer.as_mut_ptr(), buffer.len(), &mut written);
    }
    expect(result);
    buffer.truncate(written);
    buffer
}

fn push_hyperlink(links: &mut Vec<Hyperlink>, uri: String, text: Range<usize>) {
    match links.last_mut() {
        Some(last) if last.text.end == text.start && last.uri == uri => last.text.end = text.end,
        _ => links.push(Hyperlink { uri, text }),
    }
}
