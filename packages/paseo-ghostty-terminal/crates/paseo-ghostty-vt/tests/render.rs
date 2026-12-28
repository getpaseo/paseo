mod support;

use paseo_ghostty_vt::{
    CellStyle, CursorStyle, Dirty, Palette, Rgb, RowId, Terminal, TerminalOptions, Underline,
};
use support::{options, screen, terminal, write_lines};

fn dirty_rows(terminal: &mut Terminal) -> (Dirty, Vec<u16>) {
    let mut frame = terminal.frame().unwrap();
    let dirty = frame.dirty();
    let mut changed = Vec::new();
    let mut rows = frame.rows();
    while let Some(row) = rows.next() {
        if row.is_dirty() {
            changed.push(row.index());
        }
    }
    (dirty, changed)
}

fn row_ids(terminal: &mut Terminal) -> Vec<RowId> {
    let mut frame = terminal.frame().unwrap();
    let mut ids = Vec::new();
    let mut rows = frame.rows();
    while let Some(row) = rows.next() {
        ids.push(row.id());
    }
    ids
}

/// The colors and style of the first cell.
fn first_cell(terminal: &mut Terminal) -> (Rgb, Option<Rgb>, CellStyle) {
    let mut frame = terminal.frame().unwrap();
    let mut rows = frame.rows();
    let mut row = rows.next().unwrap();
    let mut cells = row.cells();
    let cell = cells.next().unwrap();
    (cell.foreground(), cell.background(), cell.style())
}

#[test]
fn dirty_flags_stay_until_cleared() {
    let mut terminal = terminal(20, 4);
    terminal.write(b"one\r\ntwo\r\nthree\x1b[H");
    assert_eq!(dirty_rows(&mut terminal), (Dirty::Full, vec![0, 1, 2, 3]));

    terminal.frame().unwrap().mark_clean();
    assert_eq!(dirty_rows(&mut terminal), (Dirty::Clean, vec![]));

    // Changes accumulate across updates that nothing painted.
    terminal.write(b"\x1b[2;1HTWO");
    assert_eq!(dirty_rows(&mut terminal).0, Dirty::Partial);
    terminal.write(b"\x1b[3;1HTHREE");
    assert_eq!(dirty_rows(&mut terminal), (Dirty::Partial, vec![0, 1, 2]));

    let mut frame = terminal.frame().unwrap();
    let mut rows = frame.rows();
    while let Some(mut row) = rows.next() {
        if row.index() == 1 {
            row.clear_dirty();
        }
    }
    assert_eq!(dirty_rows(&mut terminal), (Dirty::Partial, vec![0, 2]));
}

#[test]
fn a_row_keeps_its_id_when_it_scrolls() {
    let mut terminal = terminal(20, 4);
    write_lines(&mut terminal, 8);
    let before = row_ids(&mut terminal);

    terminal.write(b"\r\nnext");
    let after = row_ids(&mut terminal);

    assert_eq!(after[..3], before[1..]);
    assert!(!before.contains(&after[3]));
}

#[test]
fn cells_resolve_colors_against_the_palette() {
    let mut terminal = terminal(20, 2);
    let mut palette = Palette {
        foreground: Rgb { r: 1, g: 2, b: 3 },
        ..Palette::default()
    };
    palette.ansi[1] = Rgb { r: 200, g: 0, b: 0 };
    palette.ansi[4] = Rgb { r: 0, g: 0, b: 200 };
    terminal.set_palette(&palette).unwrap();

    terminal.write(b"a");
    assert_eq!(
        first_cell(&mut terminal),
        (palette.foreground, None, CellStyle::default())
    );

    terminal.write(b"\x1b[H\x1b[31;44ma");
    let (foreground, background, _) = first_cell(&mut terminal);
    assert_eq!(
        (foreground, background),
        (palette.ansi[1], Some(palette.ansi[4]))
    );

    terminal.write(b"\x1b[H\x1b[38;2;9;8;7;48;5;1ma");
    let (foreground, background, _) = first_cell(&mut terminal);
    assert_eq!(foreground, Rgb { r: 9, g: 8, b: 7 });
    assert_eq!(background, Some(palette.ansi[1]));

    // A theme change restyles what is already on screen.
    palette.ansi[1] = Rgb { r: 0, g: 200, b: 0 };
    terminal.set_palette(&palette).unwrap();
    assert_eq!(first_cell(&mut terminal).1, Some(palette.ansi[1]));

    let frame = terminal.frame().unwrap();
    assert_eq!(frame.colors().background, palette.background);
    assert_eq!(frame.colors().cursor, Some(palette.cursor));
}

#[test]
fn cells_carry_their_style() {
    let mut terminal = terminal(20, 2);
    let plain = CellStyle::default();
    let underlined = |underline| CellStyle { underline, ..plain };
    for (sequence, style) in [
        (
            "1",
            CellStyle {
                bold: true,
                ..plain
            },
        ),
        (
            "2",
            CellStyle {
                faint: true,
                ..plain
            },
        ),
        (
            "3",
            CellStyle {
                italic: true,
                ..plain
            },
        ),
        (
            "5",
            CellStyle {
                blink: true,
                ..plain
            },
        ),
        (
            "7",
            CellStyle {
                inverse: true,
                ..plain
            },
        ),
        (
            "8",
            CellStyle {
                invisible: true,
                ..plain
            },
        ),
        (
            "9",
            CellStyle {
                strikethrough: true,
                ..plain
            },
        ),
        (
            "53",
            CellStyle {
                overline: true,
                ..plain
            },
        ),
        ("4", underlined(Underline::Single)),
        ("4:2", underlined(Underline::Double)),
        ("4:3", underlined(Underline::Curly)),
        ("4:4", underlined(Underline::Dotted)),
        ("4:5", underlined(Underline::Dashed)),
        (
            "58;2;4;5;6",
            CellStyle {
                underline_color: Some(Rgb { r: 4, g: 5, b: 6 }),
                ..plain
            },
        ),
    ] {
        terminal.write(format!("\x1b[H\x1b[0;{sequence}ma").as_bytes());
        assert_eq!(first_cell(&mut terminal).2, style, "SGR {sequence}");
    }
}

#[test]
fn the_cursor_starts_as_the_default_and_returns_to_it() {
    let mut terminal = Terminal::new(TerminalOptions {
        cursor_style: CursorStyle::Bar,
        cursor_blink: true,
        ..options(20, 3)
    })
    .unwrap();
    let cursor = |terminal: &mut Terminal| {
        let cursor = terminal.frame().unwrap().cursor();
        (cursor.style, cursor.blinking)
    };
    assert_eq!(cursor(&mut terminal), (CursorStyle::Bar, true));

    terminal.write(b"\x1b[2 q");
    assert_eq!(cursor(&mut terminal), (CursorStyle::Block, false));
    terminal.write(b"\x1b[0 q");
    assert_eq!(cursor(&mut terminal), (CursorStyle::Bar, true));

    terminal.write(b"\x1b[2 q\x1bc");
    assert_eq!(cursor(&mut terminal), (CursorStyle::Bar, true), "after RIS");
    terminal.write(b"\x1b[2 q");
    terminal.reset();
    assert_eq!(
        cursor(&mut terminal),
        (CursorStyle::Bar, true),
        "after reset"
    );
}

#[test]
fn the_cursor_takes_the_style_the_program_chose() {
    let mut terminal = terminal(20, 3);
    for (sequence, style, blinking) in [
        ("\x1b[1 q", CursorStyle::Block, true),
        ("\x1b[4 q", CursorStyle::Underline, false),
        ("\x1b[5 q", CursorStyle::Bar, true),
    ] {
        terminal.write(sequence.as_bytes());
        let cursor = terminal.frame().unwrap().cursor();
        assert_eq!((cursor.style, cursor.blinking), (style, blinking));
    }

    terminal.write(b"ab\x1b[?25l");
    let cursor = terminal.frame().unwrap().cursor();
    let position = cursor.position.unwrap();
    assert_eq!(
        (position.column, position.row, cursor.visible),
        (2, 0, false)
    );

    write_lines(&mut terminal, 10);
    terminal.scroll_delta(-5);
    assert_eq!(terminal.frame().unwrap().cursor().position, None);
}

#[test]
fn a_render_hold_keeps_the_screen_it_began_with() {
    let mut terminal = terminal(20, 3);
    assert_eq!(terminal.render_hold(), None);

    // A frame, the start of a hold and half of the next one arrive together.
    terminal.write(b"AB\x1b[?2026h\x1b[HXY");
    assert_eq!(screen(&mut terminal)[0], "AB");
    let first = terminal.render_hold().unwrap();

    // That frame ends and the next hold begins before anyone looks.
    terminal.write(b"Z\x1b[?2026l\x1b[?2026h\x1b[H123");
    assert_eq!(screen(&mut terminal)[0], "XYZ");
    assert_ne!(terminal.render_hold().unwrap(), first);

    terminal.write(b"\x1b[?2026l");
    assert_eq!(terminal.render_hold(), None);
    assert_eq!(screen(&mut terminal)[0], "123");
}

#[test]
fn a_released_render_hold_shows_the_screen_as_it_is() {
    let mut terminal = terminal(20, 3);
    terminal.write(b"old\x1b[?2026h\x1b[Hnew");
    let stuck = terminal.render_hold().unwrap();

    terminal.release_render_hold(stuck);

    assert_eq!(terminal.render_hold(), None);
    assert_eq!(screen(&mut terminal)[0], "new");

    // The program's next frame is a new hold, which a late release leaves alone.
    terminal.write(b"\x1b[?2026l\x1b[?2026h!");
    let next = terminal.render_hold().unwrap();
    terminal.release_render_hold(stuck);
    assert_eq!(terminal.render_hold(), Some(next));
}

#[test]
fn a_reset_or_a_resize_ends_a_render_hold() {
    let mut terminal = terminal(20, 3);
    for end in [
        (|terminal: &mut Terminal| terminal.reset()) as fn(&mut Terminal),
        |terminal| terminal.write(b"\x1bc"),
        |terminal| terminal.resize(30, 3).unwrap(),
    ] {
        terminal.write(b"\x1b[?2026h");
        assert!(terminal.render_hold().is_some());
        end(&mut terminal);
        assert_eq!(terminal.render_hold(), None);
    }
}
