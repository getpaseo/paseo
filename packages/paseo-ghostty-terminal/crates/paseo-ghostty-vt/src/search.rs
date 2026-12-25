//! Finding text on the screen and in the scrollback. Ghostty keeps the query and
//! its matches; the painter highlights [`SearchResults::viewport`].
//!
//! The work is split so that nobody waits on a long scrollback:
//! [`Search::results`] reads what is on screen, and [`Search::advance`] takes the
//! rest a step at a time.

use std::{ptr, slice};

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

/// Matching ignores the case of ASCII letters only.
pub struct Search<'a> {
    pub(crate) terminal: &'a mut Terminal,
}

impl Search<'_> {
    /// Searches for new text. An empty query clears the search.
    pub fn set_query(&mut self, query: &str) -> Result<(), Error> {
        self.set_needle(query.as_bytes())
    }

    /// Searches for the same text afresh: no match is kept and none is current.
    /// Call it once a reset or a reflow has changed what was searched, as
    /// Ghostty's matches outlast both.
    pub fn restart(&mut self) {
        let mut needle = ffi::GhosttyString {
            ptr: ptr::null(),
            len: 0,
        };
        if !self.read(SearchData::NEEDLE, &mut needle) {
            return;
        }
        // SAFETY: the library lends the needle until the next call that
        // changes it, so it is copied first.
        let needle = unsafe { slice::from_raw_parts(needle.ptr, needle.len) }.to_vec();
        // Setting the current needle again keeps its matches, so clear it first.
        for needle in [&[][..], &needle] {
            self.set_needle(needle).expect("a needle searched before");
        }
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

    /// Does one bounded piece of the work left over from [`Search::results`],
    /// and returns whether there is more. Matches further back are counted as
    /// the steps reach them.
    pub fn advance(&mut self) -> bool {
        let mut status = ffi::GHOSTTY_SEARCH_STATUS_COMPLETE;
        self.read(SearchData::STATUS, &mut status);
        match status {
            ffi::GHOSTTY_SEARCH_STATUS_RUNNING => {
                // SAFETY: the terminal is exclusively borrowed.
                expect(unsafe { ffi::ghostty_search_tick(self.handle(), ptr::null_mut()) });
                true
            }
            ffi::GHOSTTY_SEARCH_STATUS_FEED_REQUIRED => {
                self.feed();
                true
            }
            _ => false,
        }
    }

    /// Makes the match that navigation is on the terminal's selection, or
    /// clears the selection if there is none.
    pub fn select_text(&mut self) {
        self.feed();
        let mut found = ffi::GhosttySelection::default();
        let found = self
            .read(SearchData::SELECTED_MATCH, &mut found)
            .then_some(found);
        self.terminal.select(found.as_ref());
    }

    /// Catches up with the screen as it is now and reports what is known. The
    /// cost does not grow with the scrollback.
    pub fn results(&mut self) -> SearchResults {
        self.feed();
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

    fn set_needle(&mut self, needle: &[u8]) -> Result<(), Error> {
        let needle = ffi::GhosttyString {
            ptr: needle.as_ptr(),
            len: needle.len(),
        };
        self.set(SearchOption::NEEDLE, &needle)
    }

    /// Reads the terminal, a bounded amount of it.
    fn feed(&mut self) {
        // SAFETY: the terminal is exclusively borrowed.
        expect(unsafe { ffi::ghostty_search_feed(self.handle()) });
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
