mod support;

use paseo_ghostty_vt::{MatchSpan, SearchResults, Terminal};
use support::{screen, terminal, write_lines};

fn span(row: u16, start_column: u16, end_column: u16, selected: bool) -> MatchSpan {
    MatchSpan {
        row,
        start_column,
        end_column,
        selected,
    }
}

/// Results of the whole scrollback, with the highlights top to bottom.
fn results(terminal: &mut Terminal) -> SearchResults {
    finish(terminal);
    let mut results = terminal.search().results();
    results
        .viewport
        .sort_by_key(|span| (span.row, span.start_column));
    results
}

/// Runs the search to its end and returns how many steps that took.
fn finish(terminal: &mut Terminal) -> usize {
    let mut steps = 0;
    while terminal.search().advance() {
        steps += 1;
    }
    steps
}

fn find(terminal: &mut Terminal, query: &str) -> SearchResults {
    terminal.search().set_query(query).unwrap();
    results(terminal)
}

#[test]
fn matches_are_counted_across_rows_and_walked_from_the_newest() {
    let mut terminal = terminal(20, 3);
    terminal.write(b"Needle\r\nhay needle\r\nhay");

    let found = find(&mut terminal, "needle");
    assert_eq!((found.total, found.selected), (2, None));
    assert_eq!(found.viewport, [span(0, 0, 5, false), span(1, 4, 9, false)]);

    terminal.search().select_older();
    assert_eq!(
        results(&mut terminal).viewport,
        [span(0, 0, 5, false), span(1, 4, 9, true)]
    );
    terminal.search().select_older();
    let found = results(&mut terminal);
    assert_eq!(found.selected, Some(1));
    assert_eq!(found.viewport, [span(0, 0, 5, true), span(1, 4, 9, false)]);

    // Both directions wrap around.
    terminal.search().select_older();
    assert_eq!(results(&mut terminal).selected, Some(0));
    terminal.search().select_newer();
    assert_eq!(results(&mut terminal).selected, Some(1));
}

#[test]
fn only_ascii_letters_match_either_case() {
    let mut terminal = terminal(20, 3);
    terminal.write("ÉCOLE école 漢字".as_bytes());

    assert_eq!(find(&mut terminal, "COLE").total, 2);
    assert_eq!(find(&mut terminal, "école").total, 1);
    // The last character is two columns wide and is listed by its first.
    let found = find(&mut terminal, "漢字");
    assert_eq!(found.viewport, [span(0, 12, 14, false)]);
}

#[test]
fn a_new_or_empty_query_replaces_the_results() {
    let mut terminal = terminal(20, 3);
    terminal.write(b"one two two");
    assert_eq!(results(&mut terminal), SearchResults::default());
    assert_eq!(find(&mut terminal, "two").total, 2);
    terminal.search().select_older();
    let found = find(&mut terminal, "one");
    assert_eq!((found.total, found.selected), (1, None));

    assert_eq!(find(&mut terminal, ""), SearchResults::default());
    terminal.search().select_older();
    assert_eq!(results(&mut terminal), SearchResults::default());
}

#[test]
fn navigation_scrolls_to_a_match_in_the_scrollback() {
    let mut terminal = terminal(20, 3);
    terminal.write(b"needle\r\n");
    write_lines(&mut terminal, 5_000);
    let found = find(&mut terminal, "needle");
    assert_eq!((found.total, found.viewport), (1, vec![]));

    terminal.search().select_older();
    assert!(!terminal.is_at_bottom());
    let found = results(&mut terminal);
    let row = found.viewport[0].row;
    assert_eq!(found.viewport, [span(row, 0, 5, true)]);
    assert_eq!(screen(&mut terminal)[usize::from(row)], "needle");
}

#[test]
fn later_output_and_wrapped_matches_are_found() {
    let mut terminal = terminal(8, 3);
    assert_eq!(find(&mut terminal, "needle").total, 0);

    terminal.write(b"hay: needle");
    let found = results(&mut terminal);
    assert_eq!(found.total, 1);
    assert_eq!(found.viewport, [span(0, 5, 7, false), span(1, 0, 2, false)]);

    // A match scrolled half out of the viewport keeps its visible half.
    terminal.write(b"\r\na\r\nb");
    assert_eq!(results(&mut terminal).viewport, [span(0, 0, 2, false)]);
}

#[test]
fn reset_drops_the_matches_and_keeps_the_query() {
    let mut terminal = terminal(20, 3);
    terminal.write(b"needle");
    assert_eq!(find(&mut terminal, "needle").total, 1);
    terminal.search().select_older();

    terminal.reset();
    assert_eq!(results(&mut terminal), SearchResults::default());

    terminal.write(b"needle again");
    assert_eq!(results(&mut terminal).total, 1);
}

#[test]
fn a_restart_searches_the_same_text_afresh() {
    let mut terminal = terminal(20, 3);
    terminal.search().restart();
    assert_eq!(results(&mut terminal), SearchResults::default());

    terminal.write(b"needle needle");
    find(&mut terminal, "needle");
    terminal.search().select_older();

    terminal.search().restart();
    let found = results(&mut terminal);
    assert_eq!((found.total, found.selected), (2, None));
    assert_eq!(
        found.viewport,
        [span(0, 0, 5, false), span(0, 7, 12, false)]
    );
}

#[test]
fn the_scrollback_is_searched_a_step_at_a_time() {
    let mut terminal = terminal(20, 3);
    terminal.write(b"needle\r\n");
    write_lines(&mut terminal, 5_000);
    terminal.write(b"\r\nneedle");

    terminal.search().set_query("needle").unwrap();
    // What is on screen is found at once, the rest as the steps reach it.
    assert_eq!(terminal.search().results().total, 1);
    assert!(finish(&mut terminal) > 1);
    assert_eq!(terminal.search().results().total, 2);
}

#[test]
fn the_current_match_can_become_the_selection() {
    let mut terminal = terminal(20, 3);
    terminal.write(b"a Needle here");
    find(&mut terminal, "needle");
    terminal.search().select_older();

    terminal.search().select_text();
    assert_eq!(terminal.selection().text().as_deref(), Some("Needle"));

    find(&mut terminal, "nothing");
    terminal.search().select_text();
    assert!(!terminal.selection().is_active());
}

#[test]
fn output_written_in_place_leaves_the_rows_in_view() {
    let mut terminal = terminal(20, 3);
    write_lines(&mut terminal, 10);
    let shown = screen(&mut terminal);
    assert_eq!(shown, ["line 7", "line 8", "line 9"]);

    // Output that scrolls nothing leaves the viewport following.
    terminal.write_in_place(b"!");
    assert!(terminal.is_at_bottom());

    terminal.write_in_place(b"\r\nnext\r\nlast");
    assert_eq!(screen(&mut terminal), ["line 7", "line 8", "line 9!"]);
    assert!(!terminal.is_at_bottom());

    terminal.write_in_place(b"\r\nmore");
    assert_eq!(screen(&mut terminal), ["line 7", "line 8", "line 9!"]);
}

#[test]
fn output_written_in_place_on_the_alternate_screen_follows_the_program() {
    let mut terminal = terminal(20, 3);
    write_lines(&mut terminal, 10);

    terminal.write_in_place(b"\x1b[?1049h\x1b[Hfull screen\r\n\r\n\r\nbelow");
    assert!(terminal.is_at_bottom());
    assert_eq!(screen(&mut terminal)[2], "below");
}
