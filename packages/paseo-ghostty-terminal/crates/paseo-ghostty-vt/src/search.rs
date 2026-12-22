//! Finding text on the screen and in the scrollback. Ghostty keeps the query and
//! its matches; the painter highlights [`SearchResults::viewport`].

use std::ptr;

use crate::error::{check, expect, present, Error};
use crate::ffi;
use crate::selectors::{SearchData, SearchOption};
use crate::terminal::Terminal;

/// The part of one match on one viewport row, both ends included. A cell is in
/// the span when its first column is: a wide character may end a span on either
/// of its columns.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MatchSpan {
    pub row: u16,
    pub start_column: u16,
    pub end_column: u16,
    /// Part of the match that navigation is on.
    pub selected: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SearchResults {
    pub total: usize,
    /// Counts from the newest match: zero is the lowest on screen.
    pub selected: Option<usize>,
    /// What to highlight in the viewport.
    pub viewport: Vec<MatchSpan>,
}

/// A match's ends as (row, column) from the top of the scrollback.
type ScreenRange = ((u32, u16), (u32, u16));

pub(crate) struct SearchHandle(ffi::GhosttySearch);

impl SearchHandle {
    pub(crate) fn empty() -> SearchHandle {
        SearchHandle(ptr::null_mut())
    }

    pub(crate) fn new(terminal: ffi::GhosttyTerminal) -> Result<SearchHandle, Error> {
        let mut search = SearchHandle::empty();
        // SAFETY: the terminal is live and not shared yet.
        check(unsafe { ffi::ghostty_search_new(ptr::null(), &mut search.0, terminal) })?;
        Ok(search)
    }
}

impl Drop for SearchHandle {
    fn drop(&mut self) {
        // SAFETY: owned here. NULL is a no-op, and the library detaches a
        // search whose terminal was freed first.
        unsafe { ffi::ghostty_search_free(self.0) };
    }
}

/// Matching ignores the case of ASCII letters only. Results catch up with output
/// written since the last call, which reads all new scrollback before returning.
pub struct Search<'a> {
    pub(crate) terminal: &'a mut Terminal,
}

impl Search<'_> {
    /// Searches for new text. An empty query clears the search.
    pub fn set_query(&mut self, query: &str) -> Result<(), Error> {
        let needle = ffi::GhosttyString {
            ptr: query.as_ptr(),
            len: query.len(),
        };
        self.set(SearchOption::NEEDLE, &needle)
    }

    /// Selects the next match up, wrapping around, and scrolls it into view.
    pub fn select_older(&mut self) {
        // SAFETY: the terminal is exclusively borrowed.
        present(unsafe { ffi::ghostty_search_select_next(self.handle()) });
    }

    /// Selects the next match down, wrapping around, and scrolls it into view.
    pub fn select_newer(&mut self) {
        // SAFETY: the terminal is exclusively borrowed.
        present(unsafe { ffi::ghostty_search_select_prev(self.handle()) });
    }

    pub fn results(&mut self) -> SearchResults {
        // SAFETY: the terminal is exclusively borrowed.
        expect(unsafe { ffi::ghostty_search_run(self.handle()) });
        let mut total = 0;
        self.read(SearchData::TOTAL_MATCHES, &mut total);
        let mut index = 0;
        let selected = self
            .read(SearchData::SELECTED_INDEX, &mut index)
            .then_some(index);
        SearchResults {
            total,
            selected,
            viewport: self.viewport_spans(),
        }
    }

    fn viewport_spans(&self) -> Vec<MatchSpan> {
        let matches = self.viewport_matches();
        let mut selected = ffi::GhosttySelection::default();
        let selected = self
            .read(SearchData::SELECTED_MATCH, &mut selected)
            .then(|| self.screen_range(&selected))
            .flatten();

        let scrollbar = self.terminal.scrollbar();
        let top = scrollbar.offset;
        let bottom = top + scrollbar.visible;
        let last_column = self.terminal.cols() - 1;
        let mut spans = Vec::new();
        // Matches come a page at a time, so some lie outside the viewport.
        for range in matches.iter().filter_map(|found| self.screen_range(found)) {
            let ((start_row, start_column), (end_row, end_column)) = range;
            let (start_row, end_row) = (u64::from(start_row), u64::from(end_row));
            for row in start_row.max(top)..bottom.min(end_row + 1) {
                spans.push(MatchSpan {
                    row: (row - top) as u16,
                    start_column: if row == start_row { start_column } else { 0 },
                    end_column: if row == end_row {
                        end_column
                    } else {
                        last_column
                    },
                    selected: selected == Some(range),
                });
            }
        }
        spans
    }

    fn viewport_matches(&self) -> Vec<ffi::GhosttySelection> {
        let mut buffer = ffi::GhosttySelectionBuffer {
            ptr: ptr::null_mut(),
            cap: 0,
            len: 0,
        };
        // A NULL buffer asks for the number of matches.
        let result = self.get(SearchData::VIEWPORT_MATCHES, &mut buffer);
        if result != ffi::GHOSTTY_OUT_OF_SPACE {
            expect(result);
            return Vec::new();
        }
        let mut matches = vec![ffi::GhosttySelection::default(); buffer.len];
        buffer.ptr = matches.as_mut_ptr();
        buffer.cap = matches.len();
        self.read(SearchData::VIEWPORT_MATCHES, &mut buffer);
        matches.truncate(buffer.len);
        matches
    }

    /// `selection` must have been read since the terminal last changed.
    fn screen_range(&self, selection: &ffi::GhosttySelection) -> Option<ScreenRange> {
        let point = |reference: &ffi::GhosttyGridRef| {
            let mut point = ffi::GhosttyPointCoordinate::default();
            // SAFETY: the reference is current, as the caller vouches.
            present(unsafe {
                ffi::ghostty_terminal_point_from_grid_ref(
                    self.terminal.raw(),
                    reference,
                    ffi::GHOSTTY_POINT_TAG_SCREEN,
                    &mut point,
                )
            })
            .then_some((point.y, point.x))
        };
        let start = point(&selection.start)?;
        let end = point(&selection.end)?;
        Some((start.min(end), start.max(end)))
    }

    fn handle(&self) -> ffi::GhosttySearch {
        self.terminal.search.0
    }

    fn set<T>(&mut self, option: SearchOption<T>, value: &T) -> Result<(), Error> {
        let value = ptr::from_ref(value).cast();
        // SAFETY: the selector fixes `T`, and the library copies what it holds.
        check(unsafe { ffi::ghostty_search_set(self.handle(), option.raw(), value) })
    }

    /// Returns false when there is no value.
    fn read<T>(&self, data: SearchData<T>, out: &mut T) -> bool {
        present(self.get(data, out))
    }

    fn get<T>(&self, data: SearchData<T>, out: &mut T) -> ffi::GhosttyResult {
        let out = ptr::from_mut(out).cast();
        // SAFETY: the selector fixes `T`.
        unsafe { ffi::ghostty_search_get(self.handle(), data.raw(), out) }
    }
}
