mod support;

use paseo_ghostty_vt::{
    CellWidth, CharacterWidths, InputModes, MouseFormat, MouseTracking, Rgb, Terminal,
    WorkingDirectory,
};
use support::{cursor_column, options, screen, terminal, write_lines};

fn with_widths(character_widths: CharacterWidths) -> Terminal {
    let mut options = options(20, 3);
    options.character_widths = character_widths;
    Terminal::new(options).unwrap()
}

/// The columns a string advances the cursor by.
fn advance(terminal: &mut Terminal, text: &str) -> u16 {
    terminal.write(b"\x1b[2J\x1b[H");
    terminal.write(text.as_bytes());
    cursor_column(terminal)
}

#[test]
fn character_widths_choose_between_graphemes_and_codepoints() {
    let mut graphemes = with_widths(CharacterWidths::Graphemes);
    let mut legacy = with_widths(CharacterWidths::Legacy);
    for (text, by_grapheme, by_codepoint) in [
        ("👨\u{200d}👩\u{200d}👧", 2, 6),
        ("❤\u{fe0f}", 2, 1),
        ("漢字", 4, 4),
        ("e\u{301}", 1, 1),
    ] {
        assert_eq!(advance(&mut graphemes, text), by_grapheme, "{text:?}");
        assert_eq!(advance(&mut legacy, text), by_codepoint, "{text:?}");
    }
}

#[test]
fn character_widths_survive_a_reset() {
    for (widths, heart) in [
        (CharacterWidths::Graphemes, 2),
        (CharacterWidths::Legacy, 1),
    ] {
        let mut terminal = with_widths(widths);
        terminal.write(b"\x1bc");
        assert_eq!(advance(&mut terminal, "❤\u{fe0f}"), heart, "{widths:?}");
        terminal.reset();
        assert_eq!(advance(&mut terminal, "❤\u{fe0f}"), heart, "{widths:?}");
    }
}

#[test]
fn a_cell_holds_its_whole_grapheme_cluster() {
    let mut terminal = terminal(20, 2);
    let family = "👨\u{200d}👩\u{200d}👧\u{200d}👦".to_owned();
    let stacked = "\u{301}".repeat(100);
    terminal.write(format!("{family}a{stacked}").as_bytes());
    // Ghostty keeps 64 codepoints after the first and drops the rest.
    let kept = format!("a{}", "\u{301}".repeat(64));

    let mut frame = terminal.frame().unwrap();
    let mut rows = frame.rows();
    let mut row = rows.next().unwrap();
    let mut cells = row.cells();
    let mut seen = Vec::new();
    for _ in 0..3 {
        let cell = cells.next().unwrap();
        let mut text = String::new();
        cell.text(&mut text);
        seen.push((text, cell.width()));
    }
    assert_eq!(
        seen,
        [
            (family, CellWidth::Wide),
            (String::new(), CellWidth::SpacerTail),
            (kept, CellWidth::Narrow),
        ]
    );
}

#[test]
fn sequences_may_be_split_across_writes() {
    let mut terminal = terminal(20, 2);
    for byte in "\x1b[38;2;1;2;3mé\x1b[0m!".bytes() {
        terminal.write(&[byte]);
    }
    assert_eq!(screen(&mut terminal)[0], "é!");

    let mut frame = terminal.frame().unwrap();
    let default = frame.colors().foreground;
    let mut rows = frame.rows();
    let mut row = rows.next().unwrap();
    let mut cells = row.cells();
    assert_eq!(cells.next().unwrap().foreground(), Rgb { r: 1, g: 2, b: 3 });
    assert_eq!(cells.next().unwrap().foreground(), default);
}

#[test]
fn reset_clears_the_screen_scrollback_and_modes() {
    let mut terminal = terminal(20, 3);
    let modes = terminal.input_modes();
    write_lines(&mut terminal, 10);
    terminal.write(b"\x1b[?2004h\x1b[?1049h\x1b[?1049l");

    terminal.reset();

    assert_eq!(screen(&mut terminal), ["", "", ""]);
    assert_eq!(terminal.scrollbar().total, 3);
    assert_eq!(terminal.input_modes(), modes);
    assert_eq!((terminal.cols(), terminal.rows()), (20, 3));
}

#[test]
fn resizing_reflows_the_primary_screen() {
    let mut terminal = terminal(10, 4);
    terminal.write(b"abcdefghijklmno");
    assert_eq!(screen(&mut terminal)[..2], ["abcdefghij", "klmno"]);

    terminal.resize(20, 4).unwrap();
    assert_eq!(screen(&mut terminal)[..2], ["abcdefghijklmno", ""]);

    terminal.resize(5, 4).unwrap();
    assert_eq!(screen(&mut terminal)[..3], ["abcde", "fghij", "klmno"]);
    assert_eq!((terminal.cols(), terminal.rows()), (5, 4));
    assert!(terminal.resize(0, 4).is_err());
}

#[test]
fn the_viewport_scrolls_through_scrollback() {
    let mut terminal = terminal(20, 3);
    write_lines(&mut terminal, 10);
    assert!(terminal.is_at_bottom());

    terminal.scroll_delta(-4);
    assert!(!terminal.is_at_bottom());
    assert_eq!(screen(&mut terminal), ["line 3", "line 4", "line 5"]);
    let scrollbar = terminal.scrollbar();
    assert_eq!(
        (scrollbar.total, scrollbar.offset, scrollbar.visible),
        (10, 3, 3)
    );

    terminal.scroll_to_bottom();
    assert!(terminal.is_at_bottom());
    assert_eq!(screen(&mut terminal), ["line 7", "line 8", "line 9"]);
}

#[test]
fn scrollback_is_capped_by_lines() {
    let mut options = options(80, 24);
    options.scrollback_lines = 1_000;
    let mut limited = Terminal::new(options.clone()).unwrap();
    write_lines(&mut limited, 50_000);
    let total = limited.scrollbar().total;
    // Whole pages are freed, so the count lands within a page of the limit.
    assert!((500..1_600).contains(&total), "{total}");

    options.scrollback_lines = 0;
    let mut none = Terminal::new(options).unwrap();
    write_lines(&mut none, 5_000);
    assert_eq!(none.scrollbar().total, 24);
}

#[test]
fn scrollback_is_capped_by_bytes() {
    let mut options = options(200, 24);
    options.scrollback_lines = usize::MAX;
    let mut terminal = Terminal::new(options).unwrap();
    let line = format!("{}\r\n", "x".repeat(199));
    for _ in 0..100 {
        terminal.write(line.repeat(1_000).as_bytes());
    }
    // 100,000 rows of 200 cells would take about 160 MiB.
    let total = terminal.scrollbar().total;
    assert!((1_000..20_000).contains(&total), "{total}");
}

#[test]
fn the_alternate_screen_leaves_the_primary_screen_alone() {
    let mut terminal = terminal(20, 3);
    terminal.write(b"shell");
    assert!(!terminal.input_modes().alternate_screen);

    terminal.write(b"\x1b[?1049h\x1b[Heditor");
    assert!(terminal.input_modes().alternate_screen);
    assert_eq!(screen(&mut terminal)[0], "editor");

    terminal.write(b"\x1b[?1049l");
    assert!(!terminal.input_modes().alternate_screen);
    assert_eq!(screen(&mut terminal)[0], "shell");
}

/// Each mode alone, so no two can be mistaken for each other.
#[test]
fn input_modes_follow_the_program() {
    let mut terminal = terminal(20, 3);
    let idle = terminal.input_modes();
    assert_eq!(
        idle,
        InputModes {
            bracketed_paste: false,
            focus_reporting: false,
            mouse_tracking: MouseTracking::None,
            mouse_format: MouseFormat::X10,
            alternate_screen: false,
            kitty_keyboard_flags: 0,
            synchronized_output: false,
        }
    );
    let tracking = |mouse_tracking| InputModes {
        mouse_tracking,
        ..idle
    };
    let format = |mouse_format| InputModes {
        mouse_format,
        ..idle
    };
    let paste = InputModes {
        bracketed_paste: true,
        ..idle
    };
    let focus = InputModes {
        focus_reporting: true,
        ..idle
    };
    let synchronized = InputModes {
        synchronized_output: true,
        ..idle
    };
    let kitty = InputModes {
        kitty_keyboard_flags: 5,
        ..idle
    };
    for (enable, disable, modes) in [
        ("?2004h", "?2004l", paste),
        ("?1004h", "?1004l", focus),
        ("?2026h", "?2026l", synchronized),
        (">5u", "<u", kitty),
        ("?9h", "?9l", tracking(MouseTracking::X10)),
        ("?1000h", "?1000l", tracking(MouseTracking::Normal)),
        ("?1002h", "?1002l", tracking(MouseTracking::Button)),
        ("?1003h", "?1003l", tracking(MouseTracking::Any)),
        ("?1005h", "?1005l", format(MouseFormat::Utf8)),
        ("?1006h", "?1006l", format(MouseFormat::Sgr)),
        ("?1015h", "?1015l", format(MouseFormat::Urxvt)),
        ("?1016h", "?1016l", format(MouseFormat::SgrPixels)),
    ] {
        terminal.write(format!("\x1b[{enable}").as_bytes());
        assert_eq!(terminal.input_modes(), modes, "{enable}");
        terminal.write(format!("\x1b[{disable}").as_bytes());
        assert_eq!(terminal.input_modes(), idle, "{disable}");
    }
}

#[test]
fn resizing_ends_synchronized_output() {
    let mut terminal = terminal(20, 3);
    terminal.write(b"\x1b[?2026h");
    terminal.resize(30, 3).unwrap();
    assert!(!terminal.input_modes().synchronized_output);
}

/// There is no way to reply: the API has no channel back to the pty. What a test
/// can see is that queries neither print nor change anything.
#[test]
fn queries_print_nothing_and_change_nothing() {
    let mut terminal = terminal(40, 3);
    let modes = terminal.input_modes();
    terminal.write(
        b"\x1b[c\x1b[>c\x1b[5n\x1b[6n\x1b[?u\x1b[?2027$p\x1b[18t\x05\
          \x1b]10;?\x07\x1b]11;?\x07\x1b]12;?\x07\x1b]4;1;?\x07ok",
    );
    assert_eq!(screen(&mut terminal), ["ok", "", ""]);
    assert_eq!(terminal.input_modes(), modes);
}

#[test]
fn title_and_working_directory_follow_the_shell() {
    let mut terminal = terminal(20, 3);
    assert_eq!(terminal.title(), "");
    assert_eq!(terminal.working_directory(), None);

    terminal.write(b"\x1b]2;build\x07\x1b]7;file://localhost/tmp/my%20repo\x1b\\");
    assert_eq!(terminal.title(), "build");
    let local = WorkingDirectory {
        host: None,
        path: "/tmp/my repo".to_owned(),
    };
    assert_eq!(terminal.working_directory(), Some(local));

    terminal.write(b"\x1b]7;file://build-box/home\x07");
    let remote = WorkingDirectory {
        host: Some("build-box".to_owned()),
        path: "/home".to_owned(),
    };
    assert_eq!(terminal.working_directory(), Some(remote));
}
