//! The link under the pointer. This side knows which cells make up a line, and
//! JS which of its text links somewhere. So the line the pointer comes to is
//! told once, and the links in the answer are followed from cell to cell here.

use std::ops::Range;
use std::sync::Arc;

use paseo_ghostty_vt::LogicalLine;

use crate::screen::Screen;

/// An OSC 8 link of a line. `start` and `end` count UTF-16 code units of its
/// text, as JS does.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LineLink {
    pub uri: String,
    pub start: i32,
    pub end: i32,
}

/// A line the pointer came to.
#[derive(Clone, Debug)]
pub struct HoveredLine {
    /// Names it in the answer, and in a click on one of its links.
    pub id: i32,
    pub text: String,
    pub hyperlinks: Vec<LineLink>,
}

/// The link the pointer is on.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ActiveLink {
    pub line: i32,
    /// Where it starts in the line, in UTF-16 code units.
    pub offset: i32,
    /// Its cells in view, as `(line of the grid, columns)`.
    pub cells: Vec<(usize, Range<u16>)>,
}

#[derive(Default)]
pub struct LinkHover {
    /// The cell the pointer is on, as `(column, row)`.
    cell: Option<(u16, u16)>,
    /// The cell and screen the line was last read at.
    read_at: Option<((u16, u16), Arc<Screen>)>,
    line: Option<Line>,
    last_id: i32,
}

struct Line {
    id: i32,
    line: LogicalLine,
    /// The bytes of the line's text that are links.
    links: Vec<Range<usize>>,
}

impl LinkHover {
    /// The pointer is on `cell` of `screen`. `read` gives the line through a
    /// cell, or `None` while what is painted lags behind the terminal. Returns
    /// the line if JS has yet to be told of it.
    pub fn follow(
        &mut self,
        cell: (u16, u16),
        screen: &Arc<Screen>,
        read: impl FnOnce(u16, u16) -> Option<Option<LogicalLine>>,
    ) -> Option<HoveredLine> {
        self.cell = Some(cell);
        let read_here = self
            .read_at
            .as_ref()
            .is_some_and(|(at, seen)| *at == cell && Arc::ptr_eq(seen, screen));
        if read_here {
            return None;
        }
        let found = read(cell.0, cell.1)?;
        self.read_at = Some((cell, screen.clone()));
        let Some(found) = found else {
            self.line = None;
            return None;
        };
        if let Some(current) = &mut self.line {
            // The same text links to the same places, wherever it has moved.
            if current.line.text == found.text && current.line.hyperlinks == found.hyperlinks {
                current.line = found;
                return None;
            }
        }
        self.last_id = self.last_id.wrapping_add(1);
        let hovered = HoveredLine {
            id: self.last_id,
            text: found.text.clone(),
            hyperlinks: found
                .hyperlinks
                .iter()
                .map(|link| LineLink {
                    uri: link.uri.clone(),
                    start: utf16_offset(&found.text, link.text.start),
                    end: utf16_offset(&found.text, link.text.end),
                })
                .collect(),
        };
        self.line = Some(Line {
            id: self.last_id,
            line: found,
            links: Vec::new(),
        });
        Some(hovered)
    }

    /// The pointer is no longer on the grid.
    pub fn leave(&mut self) {
        self.cell = None;
        self.read_at = None;
        self.line = None;
    }

    /// The links of line `id`, as pairs of UTF-16 offsets. An answer about a
    /// line the pointer has left is dropped.
    pub fn set(&mut self, id: i32, spans: &[i32]) {
        let Some(current) = self.line.as_mut().filter(|line| line.id == id) else {
            return;
        };
        let text = &current.line.text;
        current.links = spans
            .as_chunks::<2>()
            .0
            .iter()
            .map(|&[start, end]| byte_offset(text, start)..byte_offset(text, end))
            .collect();
    }

    /// The link under the pointer, among `rows` lines of the grid.
    pub fn active(&self, rows: usize) -> Option<ActiveLink> {
        let (column, row) = self.cell?;
        let current = self.line.as_ref()?;
        let offset = current.line.offset_at(column, row)?;
        let link = current.links.iter().find(|link| link.contains(&offset))?;
        let cells = current
            .line
            .cells_in(link.clone())
            .filter_map(|cell| {
                let line = usize::try_from(cell.row).ok().filter(|&line| line < rows)?;
                Some((line, cell.column..cell.column + 1 + u16::from(cell.wide)))
            })
            .collect();
        Some(ActiveLink {
            line: current.id,
            offset: utf16_offset(&current.line.text, link.start),
            cells,
        })
    }
}

fn utf16_offset(text: &str, byte: usize) -> i32 {
    text[..byte].encode_utf16().count() as i32
}

/// Where the character at UTF-16 offset `utf16` starts, or the end of `text`.
fn byte_offset(text: &str, utf16: i32) -> usize {
    let mut units = 0;
    for (byte, character) in text.char_indices() {
        if units >= utf16 {
            return byte;
        }
        units += character.len_utf16() as i32;
    }
    text.len()
}
