mod support;

use paseo_ghostty_vt::{Autoscroll, Click, Dirty, Pointer, SurfaceGeometry, Terminal};
use support::{pixels, screen, terminal, write_lines};

const GEOMETRY: SurfaceGeometry = SurfaceGeometry {
    screen_width: 200,
    screen_height: pixels(80),
    cell_width: pixels(10),
    cell_height: pixels(20),
    padding_top: 0,
    padding_bottom: 0,
    padding_left: 0,
    padding_right: 0,
};

/// The middle of a viewport cell, in 10 by 20 pixel cells.
fn at(column: u16, row: u16) -> Pointer {
    Pointer {
        x: f32::from(column) * 10.0 + 5.0,
        y: f32::from(row) * 20.0 + 10.0,
    }
}

/// The right edge of a cell, where a drag takes the cell in.
fn past(column: u16, row: u16) -> Pointer {
    Pointer {
        x: f32::from(column) * 10.0 + 9.0,
        ..at(column, row)
    }
}

fn selected(terminal: &mut Terminal) -> Option<String> {
    terminal.selection().text()
}

fn click(terminal: &mut Terminal, pointer: Pointer, click: Click) -> Option<String> {
    terminal.selection().press(pointer, &GEOMETRY, click);
    terminal.selection().release();
    selected(terminal)
}

fn drag(terminal: &mut Terminal, from: Pointer, to: Pointer, rectangle: bool) -> Option<String> {
    terminal.selection().press(from, &GEOMETRY, Click::Single);
    terminal.selection().drag(to, &GEOMETRY, rectangle);
    terminal.selection().release();
    selected(terminal)
}

fn highlighted(terminal: &mut Terminal) -> Vec<Option<(u16, u16)>> {
    let mut frame = terminal.frame().unwrap();
    let mut ranges = Vec::new();
    let mut rows = frame.rows();
    while let Some(row) = rows.next() {
        ranges.push(row.selection());
    }
    ranges
}

#[test]
fn clicks_select_words_and_lines_and_a_single_click_clears() {
    let mut terminal = terminal(20, 3);
    terminal.write(b"hello world\r\nsecond line");
    assert_eq!(selected(&mut terminal), None);

    let word = click(&mut terminal, at(8, 0), Click::Double);
    assert_eq!(word.as_deref(), Some("world"));
    assert_eq!(highlighted(&mut terminal), [Some((6, 10)), None, None]);

    let line = click(&mut terminal, at(2, 1), Click::Triple);
    assert_eq!(line.as_deref(), Some("second line"));

    assert_eq!(click(&mut terminal, at(2, 1), Click::Single), None);
    assert_eq!(highlighted(&mut terminal), [None, None, None]);
}

#[test]
fn a_selection_change_repaints() {
    let mut terminal = terminal(20, 3);
    terminal.write(b"hello");
    terminal.frame().unwrap().mark_clean();

    click(&mut terminal, at(1, 0), Click::Double);

    assert_ne!(terminal.frame().unwrap().dirty(), Dirty::Clean);
}

#[test]
fn dragging_extends_the_selection_by_what_was_clicked() {
    let mut terminal = terminal(20, 3);
    terminal.write(b"hello world\r\nsecond line");

    // A drag takes the cell under the pointer once the pointer is well into it.
    let text = drag(&mut terminal, at(6, 0), at(5, 1), false);
    assert_eq!(text.as_deref(), Some("world\nsecon"));
    let text = drag(&mut terminal, at(6, 0), past(5, 1), false);
    assert_eq!(text.as_deref(), Some("world\nsecond"));
    let text = drag(&mut terminal, past(5, 1), at(6, 0), false);
    assert_eq!(text.as_deref(), Some("world\nsecond"));

    terminal
        .selection()
        .press(at(1, 0), &GEOMETRY, Click::Double);
    terminal.selection().drag(at(8, 1), &GEOMETRY, false);
    assert_eq!(
        selected(&mut terminal).as_deref(),
        Some("hello world\nsecond line")
    );
}

#[test]
fn a_shift_click_extends_from_the_last_press() {
    let mut terminal = terminal(20, 3);
    terminal.write(b"hello world\r\nsecond line");
    assert!(!terminal.selection().extend(past(4, 0), &GEOMETRY));

    click(&mut terminal, at(6, 0), Click::Single);
    assert!(!terminal.selection().is_active());
    assert!(terminal.selection().extend(past(5, 1), &GEOMETRY));
    assert_eq!(selected(&mut terminal).as_deref(), Some("world\nsecond"));
    assert!(terminal.selection().is_active());

    // Again, from the same press.
    assert!(terminal.selection().extend(past(9, 0), &GEOMETRY));
    assert_eq!(selected(&mut terminal).as_deref(), Some("worl"));

    terminal.selection().clear();
    assert!(!terminal.selection().extend(past(5, 1), &GEOMETRY));
    assert!(!terminal.selection().is_active());
}

#[test]
fn a_rectangle_selects_a_block() {
    let mut terminal = terminal(20, 3);
    terminal.write(b"abcdef\r\nghijkl\r\nmnopqr");

    let text = drag(&mut terminal, at(1, 0), past(3, 2), true);

    assert_eq!(text.as_deref(), Some("bcd\nhij\nnop"));
    assert_eq!(highlighted(&mut terminal), [Some((1, 3)); 3]);
}

#[test]
fn copied_text_joins_wrapped_lines_and_keeps_real_newlines() {
    let mut terminal = terminal(8, 4);
    terminal.write(b"one two three   \r\nfour");

    let line = click(&mut terminal, at(1, 1), Click::Triple);
    assert_eq!(line.as_deref(), Some("one two three"));

    let text = drag(&mut terminal, at(4, 0), past(3, 2), false);
    assert_eq!(text.as_deref(), Some("two three\nfour"));
}

#[test]
fn copied_text_keeps_emoji_and_wide_characters_whole() {
    let mut terminal = terminal(8, 4);
    let family = "👨\u{200d}👩\u{200d}👧";
    terminal.write(format!("漢字 {family} テキスト e\u{301}").as_bytes());
    let all = format!("漢字 {family} テキスト e\u{301}");

    terminal.selection().select_all();
    assert_eq!(selected(&mut terminal).as_deref(), Some(all.as_str()));

    // A click on the second cell of a wide character selects its word.
    let word = click(&mut terminal, at(1, 0), Click::Double);
    assert_eq!(word.as_deref(), Some("漢字"));
    assert_eq!(highlighted(&mut terminal)[0], Some((0, 3)));

    let text = drag(&mut terminal, at(2, 0), past(6, 0), false);
    assert_eq!(text, Some(format!("字 {family}")));
}

#[test]
fn a_selection_follows_its_text_until_cleared() {
    let mut terminal = terminal(20, 3);
    terminal.write(b"keep me");
    terminal.selection().select_all();

    terminal.write(b"\r\nfour\r\nfive\r\nsix");
    assert_eq!(selected(&mut terminal).as_deref(), Some("keep me"));

    terminal.selection().clear();
    assert_eq!(selected(&mut terminal), None);
    assert_eq!(highlighted(&mut terminal), [None, None, None]);
}

#[test]
fn dragging_past_the_edge_scrolls() {
    let mut terminal = terminal(20, 4);
    write_lines(&mut terminal, 20);
    terminal
        .selection()
        .press(at(3, 3), &GEOMETRY, Click::Single);
    let above = Pointer { x: 5.0, y: -5.0 };
    terminal.selection().drag(above, &GEOMETRY, false);
    assert_eq!(terminal.selection().autoscroll(), Some(Autoscroll::Up));

    terminal
        .selection()
        .autoscroll_tick(above, &GEOMETRY, false);
    assert_eq!(terminal.scrollbar().offset, 15);
    let text = selected(&mut terminal).unwrap();
    assert!(text.starts_with("line 15\nline 16\n"), "{text:?}");

    terminal.selection().release();
    assert_eq!(terminal.selection().autoscroll(), None);
}

#[test]
fn a_rectangle_stays_a_block_while_it_scrolls() {
    let mut terminal = terminal(20, 4);
    write_lines(&mut terminal, 20);
    terminal
        .selection()
        .press(at(3, 3), &GEOMETRY, Click::Single);
    let above = Pointer { x: 5.0, y: -5.0 };
    terminal.selection().drag(above, &GEOMETRY, true);

    terminal.selection().autoscroll_tick(above, &GEOMETRY, true);

    assert_eq!(
        selected(&mut terminal).as_deref(),
        Some("lin\nlin\nlin\nlin\nlin")
    );
}

#[test]
fn padding_shifts_the_cells_and_the_edges_take_what_lies_outside() {
    let mut terminal = terminal(20, 3);
    terminal.write(b"abc\r\ndef");
    let padded = SurfaceGeometry {
        padding_left: 4,
        padding_top: 30,
        ..GEOMETRY
    };
    let mut double = |x, y| {
        let pointer = Pointer { x, y };
        terminal.selection().press(pointer, &padded, Click::Double);
        terminal.selection().text()
    };

    assert_eq!(double(20.0, 55.0).as_deref(), Some("def"));
    assert_eq!(double(-50.0, -50.0).as_deref(), Some("abc"));
}

#[test]
fn reset_drops_the_selection() {
    let mut terminal = terminal(20, 3);
    terminal.write(b"text");
    terminal
        .selection()
        .press(at(0, 0), &GEOMETRY, Click::Double);

    terminal.reset();

    assert_eq!(screen(&mut terminal), ["", "", ""]);
    assert_eq!(selected(&mut terminal), None);
    // The gesture forgot its press, so a late drag selects nothing.
    terminal.selection().drag(past(5, 0), &GEOMETRY, false);
    assert_eq!(selected(&mut terminal), None);
}

#[test]
fn a_terminal_with_a_live_selection_and_search_drops_cleanly() {
    let mut terminal = terminal(20, 3);
    terminal.write(b"needle");
    terminal.search().set_query("needle").unwrap();
    terminal.search().select_older();
    terminal
        .selection()
        .press(at(0, 0), &GEOMETRY, Click::Double);
    drop(terminal);
}
