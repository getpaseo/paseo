mod support;

use paseo_ghostty_vt::{LineCell, LogicalLine, Terminal};
use support::terminal;

const URI: &str = "https://example.com/docs";

fn link(uri: &str, text: &str) -> String {
    format!("\x1b]8;;{uri}\x1b\\{text}\x1b]8;;\x1b\\")
}

fn line(terminal: &Terminal, column: u16, row: u16) -> LogicalLine {
    terminal
        .logical_line(column, row)
        .expect("a cell of the grid")
}

/// The OSC 8 links of a line as `(uri, linked text)`.
fn links(line: &LogicalLine) -> Vec<(&str, &str)> {
    line.hyperlinks
        .iter()
        .map(|link| (link.uri.as_str(), &line.text[link.text.clone()]))
        .collect()
}

/// The `(row, column)` of every cell under `text[range]`.
fn places(line: &LogicalLine, needle: &str) -> Vec<(i64, u16)> {
    let start = line.text.find(needle).unwrap();
    line.cells_in(start..start + needle.len())
        .map(|cell| (cell.row, cell.column))
        .collect()
}

#[test]
fn a_wrapped_line_is_one_text_from_any_of_its_rows() {
    let mut terminal = terminal(10, 5);
    terminal.write(b"before\r\nsee http://a.example/long ok\r\nafter");

    for row in 1..=3 {
        assert_eq!(line(&terminal, 0, row).text, "see http://a.example/long ok");
    }
    assert_eq!(line(&terminal, 0, 0).text, "before");
    assert_eq!(line(&terminal, 0, 4).text, "after");
    let wrapped = line(&terminal, 0, 2);
    assert_eq!(
        places(&wrapped, "p://a.exam"),
        (7..10)
            .map(|column| (1, column))
            .chain((0..7).map(|column| (2, column)))
            .collect::<Vec<_>>()
    );
}

#[test]
fn the_cell_asked_for_is_found_in_the_text() {
    let mut terminal = terminal(10, 3);
    terminal.write("a漢b 👩\u{200d}💻c".as_bytes());
    let line = line(&terminal, 0, 0);

    let at = |column| line.offset_at(column, 0).map(|at| &line.text[at..]);
    assert_eq!(at(0), Some("a漢b 👩\u{200d}💻c"));
    // Both cells of a wide character are the character.
    assert_eq!(at(1), Some("漢b 👩\u{200d}💻c"));
    assert_eq!(at(2), Some("漢b 👩\u{200d}💻c"));
    assert_eq!(at(6), Some("👩\u{200d}💻c"));
    assert_eq!(at(7), Some("c"));
    // Nothing was written past the text.
    assert_eq!(at(8), None);
    assert_eq!(line.offset_at(0, 1), None);
}

#[test]
fn a_wide_character_that_did_not_fit_adds_nothing_to_the_text() {
    let mut terminal = terminal(5, 3);
    terminal.write("abcd漢字".as_bytes());
    let line = line(&terminal, 0, 1);

    assert_eq!(line.text, "abcd漢字");
    let wide = line.cells_in(4..7).collect::<Vec<_>>();
    assert_eq!(
        wide,
        [&LineCell {
            row: 1,
            column: 0,
            wide: true,
            text_end: 7
        }]
    );
}

#[test]
fn a_line_is_read_beyond_the_viewport_in_both_directions() {
    let mut terminal = terminal(10, 2);
    let long = "0123456789".repeat(4);
    terminal.write(long.as_bytes());

    // Two rows have scrolled into the scrollback.
    let tail = line(&terminal, 0, 0);
    assert_eq!(tail.text, long);
    assert_eq!(tail.cells[0].row, -2);

    terminal.scroll_delta(-2);
    let head = line(&terminal, 0, 1);
    assert_eq!(head.text, long);
    assert_eq!(head.cells.last().unwrap().row, 3);
}

#[test]
fn a_very_long_line_is_cut_off_around_the_cell_asked_for() {
    let mut terminal = terminal(100, 2);
    terminal.write("x".repeat(100_000).as_bytes());

    let length = line(&terminal, 0, 0).text.len();

    assert!((2048..=4200).contains(&length), "{length}");
}

#[test]
fn an_osc_8_link_has_its_uri_and_text() {
    let mut terminal = terminal(40, 3);
    terminal.write(format!("a {} b", link(URI, "the docs")).as_bytes());
    let line = line(&terminal, 3, 0);

    assert_eq!(line.text, "a the docs b");
    assert_eq!(links(&line), [(URI, "the docs")]);
}

#[test]
fn an_osc_8_link_may_end_with_bel_and_change_without_closing() {
    let mut terminal = terminal(40, 3);
    terminal
        .write(b"\x1b]8;;https://one.example\x07one\x1b]8;;https://two.example\x07two\x1b]8;;\x07");

    assert_eq!(
        links(&line(&terminal, 0, 0)),
        [
            ("https://one.example", "one"),
            ("https://two.example", "two")
        ]
    );
}

#[test]
fn a_wrapped_osc_8_link_is_one_link() {
    let mut terminal = terminal(10, 4);
    terminal.write(format!("go {} on", link(URI, "read all of this")).as_bytes());

    for row in 0..2 {
        assert_eq!(
            links(&line(&terminal, 0, row)),
            [(URI, "read all of this")],
            "row {row}"
        );
    }
    let places = places(&line(&terminal, 0, 0), "read all of this");
    assert_eq!((places[0], places[places.len() - 1]), ((0, 3), (1, 8)));
}

#[test]
fn a_uri_longer_than_a_first_guess_is_read_whole() {
    let long = format!("https://example.com/{}", "a".repeat(1000));
    let mut terminal = terminal(40, 3);
    terminal.write(link(&long, "here").as_bytes());

    assert_eq!(links(&line(&terminal, 0, 0)), [(long.as_str(), "here")]);
}

#[test]
fn text_without_a_link_has_none() {
    let mut terminal = terminal(40, 3);
    terminal.write(format!("plain\r\n{}after", link(URI, "")).as_bytes());

    assert!(line(&terminal, 0, 0).hyperlinks.is_empty());
    assert!(line(&terminal, 0, 1).hyperlinks.is_empty());
}

#[test]
fn a_cell_outside_the_grid_has_no_line() {
    let terminal = terminal(10, 2);

    assert!(terminal.logical_line(10, 0).is_none());
    assert!(terminal.logical_line(0, 2).is_none());
}
