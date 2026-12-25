//! An owned copy of the viewport, which the painter reads without holding up the
//! parser. Ghostty's dirty flags have one consumer, and this is it: every view of
//! a session paints from the same screen and tells what changed by comparing rows.

use std::ops::Range;
use std::sync::Arc;

use paseo_ghostty_vt::{CellStyle, CellWidth, Cursor, Dirty, Frame, MatchSpan, Rgb, RowId};

/// How selected cells are painted.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct Highlight {
    /// 0xAARRGGBB, over the cells' own fill.
    pub background: u32,
    /// The color of selected text. `None` leaves each character its own.
    pub foreground: Option<Rgb>,
    /// The outline of a match of a search.
    pub found: Rgb,
    /// The outline of the match navigation is on.
    pub current: Rgb,
}

#[derive(Debug, Eq, PartialEq)]
pub struct Screen {
    pub foreground: Rgb,
    pub background: Rgb,
    pub cursor_color: Option<Rgb>,
    pub cursor: Cursor,
    /// Top to bottom. A row that did not change is the same `Arc` as before,
    /// even if it scrolled.
    pub rows: Vec<Arc<Row>>,
    pub highlight: Highlight,
    /// The selected columns of each row. Kept apart from `rows`, so that a
    /// selection never costs a row its layout.
    pub selected: Vec<Option<Range<u16>>>,
    /// Whether anything is selected, in view or not.
    pub has_selection: bool,
    /// What a search found in view. Apart from `rows`, like the selection.
    pub matches: Vec<Match>,
}

/// The part of one match of a search on one row.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Match {
    pub line: usize,
    pub columns: Range<u16>,
    /// Part of the match navigation is on.
    pub current: bool,
}

#[derive(Debug, Eq, PartialEq)]
pub struct Row {
    id: RowId,
    text: String,
    cells: Vec<Cell>,
}

#[derive(Debug, Eq, PartialEq)]
struct Cell {
    /// Where the cell's text ends in [`Row::text`].
    text_end: u32,
    width: CellWidth,
    foreground: Rgb,
    background: Option<Rgb>,
    style: CellStyle,
}

/// One cell of a [`Row`].
#[derive(Clone, Copy, Debug)]
pub struct ScreenCell<'a> {
    pub column: u16,
    /// The grapheme cluster. Empty for a blank cell.
    pub text: &'a str,
    pub width: CellWidth,
    /// The text color, before faint or inverse are applied.
    pub foreground: Rgb,
    /// `None` when the cell has the terminal's own background.
    pub background: Option<Rgb>,
    pub style: CellStyle,
}

impl ScreenCell<'_> {
    /// The columns it covers: two for a wide character.
    pub fn columns(&self) -> Range<u16> {
        let width = if self.width == CellWidth::Wide { 2 } else { 1 };
        self.column..self.column + width
    }
}

impl Row {
    pub fn cells(&self) -> impl Iterator<Item = ScreenCell<'_>> {
        let mut start = 0;
        self.cells.iter().zip(0u16..).map(move |(cell, column)| {
            let text: Range<usize> = start..cell.text_end as usize;
            start = text.end;
            ScreenCell {
                column,
                text: &self.text[text],
                width: cell.width,
                foreground: cell.foreground,
                background: cell.background,
                style: cell.style,
            }
        })
    }

    pub fn cell(&self, column: u16) -> Option<ScreenCell<'_>> {
        self.cells().nth(usize::from(column))
    }

    /// The columns to highlight for a selection from `first` through `last`,
    /// taking wide characters whole.
    fn highlighted(&self, first: u16, last: u16) -> Range<u16> {
        let width = |column: u16| self.cells.get(usize::from(column)).map(|cell| cell.width);
        let start = first - u16::from(width(first) == Some(CellWidth::SpacerTail) && first > 0);
        let end = last + 1 + u16::from(width(last) == Some(CellWidth::Wide));
        start..end
    }
}

impl Screen {
    /// Copies what changed since `previous` and marks the terminal clean.
    /// `matches` is `None` to keep the previous ones.
    pub fn capture(
        frame: &mut Frame<'_>,
        previous: Option<&Arc<Screen>>,
        highlight: Highlight,
        has_selection: bool,
        matches: Option<&[MatchSpan]>,
    ) -> Arc<Screen> {
        let dirty = frame.dirty();
        let colors = frame.colors();
        let (foreground, background) = (colors.foreground, colors.background);
        let cursor_color = colors.cursor;
        let cursor = frame.cursor();
        let previous_rows = previous.map_or(&[][..], |screen| &screen.rows);

        let mut rows = Vec::with_capacity(previous_rows.len());
        let mut selected = Vec::with_capacity(previous_rows.len());
        let mut source = frame.rows();
        while let Some(mut row) = source.next() {
            let id = row.id();
            let selection = row.selection();
            let mut push = |row: Arc<Row>| {
                selected.push(selection.map(|(first, last)| row.highlighted(first, last)));
                rows.push(row);
            };
            let in_place = previous_rows.get(usize::from(row.index()));
            let untouched = dirty != Dirty::Full && !row.is_dirty();
            if let Some(same) = in_place.filter(|old| untouched && old.id == id) {
                push(same.clone());
                continue;
            }
            let mut text = String::new();
            let mut cells = Vec::new();
            let mut row_cells = row.cells();
            while let Some(cell) = row_cells.next() {
                cell.text(&mut text);
                cells.push(Cell {
                    text_end: text.len() as u32,
                    width: cell.width(),
                    foreground: cell.foreground(),
                    background: cell.background(),
                    style: cell.style(),
                });
            }
            let copy = Row { id, text, cells };
            // A full repaint marks everything dirty; only real changes should
            // cost a new layout.
            let unchanged = in_place
                .filter(|old| old.id == id)
                .or_else(|| previous_rows.iter().find(|old| old.id == id))
                .filter(|old| ***old == copy);
            push(unchanged.cloned().unwrap_or_else(|| Arc::new(copy)));
        }
        frame.mark_clean();

        let matches = match matches {
            Some(spans) => spans
                .iter()
                .filter_map(|span| {
                    let line = usize::from(span.row);
                    let row = rows.get(line)?;
                    Some(Match {
                        line,
                        columns: row.highlighted(span.start_column, span.end_column),
                        current: span.selected,
                    })
                })
                .collect(),
            None => previous.map_or_else(Vec::new, |screen| screen.matches.clone()),
        };

        let screen = Screen {
            foreground,
            background,
            cursor_color,
            cursor,
            rows,
            highlight,
            selected,
            has_selection,
            matches,
        };
        match previous {
            Some(previous) if **previous == screen => previous.clone(),
            _ => Arc::new(screen),
        }
    }
}

#[cfg(test)]
mod tests {
    use paseo_ghostty_vt::{Palette, Terminal};

    use super::*;
    use crate::session::tests::options;

    fn terminal(output: &str) -> Terminal {
        let mut terminal = Terminal::new(options()).unwrap();
        terminal.write(output.as_bytes());
        terminal
    }

    fn capture(terminal: &mut Terminal, previous: Option<&Arc<Screen>>) -> Arc<Screen> {
        let has_selection = terminal.selection().is_active();
        let highlight = Highlight::default();
        Screen::capture(
            &mut terminal.frame().unwrap(),
            previous,
            highlight,
            has_selection,
            None,
        )
    }

    fn text(row: &Row) -> String {
        row.cells()
            .map(|cell| if cell.text.is_empty() { " " } else { cell.text })
            .collect::<String>()
            .trim_end()
            .to_string()
    }

    /// The rows of `after` that are not the same allocation as any in `before`.
    fn replaced(before: &Screen, after: &Screen) -> Vec<String> {
        after
            .rows
            .iter()
            .filter(|row| !before.rows.iter().any(|old| Arc::ptr_eq(old, row)))
            .map(|row| text(row))
            .collect()
    }

    #[test]
    fn only_the_rows_that_changed_are_copied() {
        let mut terminal = terminal("one\r\ntwo\r\nthree");
        let first = capture(&mut terminal, None);

        terminal.write(b"\x1b[2;1HTWO");
        let second = capture(&mut terminal, Some(&first));

        assert_eq!(replaced(&first, &second), ["TWO"]);
        assert_eq!(terminal.frame().unwrap().dirty(), Dirty::Clean);
    }

    #[test]
    fn a_row_that_scrolls_is_not_copied_again() {
        let lines: Vec<String> = (0..24).map(|line| format!("line {line}")).collect();
        let mut terminal = terminal(&lines.join("\r\n"));
        let first = capture(&mut terminal, None);

        terminal.write(b"\r\nnext");
        let second = capture(&mut terminal, Some(&first));

        assert_eq!(replaced(&first, &second), ["next"]);
        assert!(Arc::ptr_eq(&second.rows[0], &first.rows[1]));
    }

    #[test]
    fn a_theme_change_copies_only_the_rows_it_recolors() {
        // The first row chooses both its colors in every cell, the second only
        // some of them.
        let mut terminal = terminal(&format!(
            "\x1b[38;2;1;2;3;48;2;4;5;6m{:80}\x1b[0m\r\n\x1b[38;2;1;2;3mfixed\x1b[0m\r\nplain",
            "kept"
        ));
        let first = capture(&mut terminal, None);

        let palette = Palette {
            foreground: Rgb { r: 9, g: 9, b: 9 },
            background: Rgb { r: 1, g: 1, b: 1 },
            ..Palette::default()
        };
        terminal.set_palette(&palette).unwrap();
        let second = capture(&mut terminal, Some(&first));

        assert_eq!(second.background, palette.background);
        assert!(Arc::ptr_eq(&second.rows[0], &first.rows[0]));
        let cell = second.rows[2].cell(0).unwrap();
        assert_eq!(cell.foreground, palette.foreground);
    }

    #[test]
    fn a_reset_terminal_leaves_no_stale_rows() {
        let mut terminal = terminal("stale\r\ntext");
        let first = capture(&mut terminal, None);

        terminal.reset();
        let second = capture(&mut terminal, Some(&first));

        assert!(second.rows.iter().all(|row| text(row).is_empty()));
    }

    #[test]
    fn a_selection_is_read_without_copying_rows_again() {
        let mut terminal = terminal("ab 漢字\r\nnext");
        let first = capture(&mut terminal, None);
        assert_eq!(first.selected, vec![None; 24]);
        assert!(!first.has_selection);

        terminal.selection().select_all();
        let second = capture(&mut terminal, Some(&first));

        // A wide character at the end is highlighted across both its columns.
        assert_eq!(second.selected[..3], [Some(0..80), Some(0..4), None]);
        assert!(second.has_selection);
        assert!(replaced(&first, &second).is_empty());

        terminal.selection().clear();
        let third = capture(&mut terminal, Some(&second));
        assert_eq!(third.selected, vec![None; 24]);
        assert!(!third.has_selection);
    }

    #[test]
    fn a_cursor_move_alone_is_a_new_screen_with_the_same_rows() {
        let mut terminal = terminal("abc");
        let first = capture(&mut terminal, None);
        assert!(Arc::ptr_eq(&first, &capture(&mut terminal, Some(&first))));

        terminal.write(b"\x1b[H");
        let second = capture(&mut terminal, Some(&first));

        assert_eq!(second.cursor.position.unwrap().column, 0);
        assert!(replaced(&first, &second).is_empty());
    }
}
