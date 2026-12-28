mod support;

use paseo_ghostty_vt::{
    Key, KeyAction, KeyEncoder, KeyEvent, Mods, MouseAction, MouseButton, MouseEncoder, MouseEvent,
    Pointer, SurfaceGeometry, Terminal, WheelDirection,
};
use support::{pixels, terminal};

fn key(key: Key, mods: Mods, text: &str) -> KeyEvent<'_> {
    KeyEvent {
        key,
        mods,
        text,
        unshifted: text.chars().next(),
        ..KeyEvent::default()
    }
}

/// A terminal whose program pushed these Kitty keyboard flags.
fn kitty(flags: u8) -> Terminal {
    let mut terminal = terminal(20, 3);
    terminal.write(format!("\x1b[>{flags}u").as_bytes());
    terminal
}

fn encode_key(terminal: &Terminal, event: KeyEvent) -> String {
    let bytes = KeyEncoder::new().unwrap().encode(terminal, &event).unwrap();
    String::from_utf8(bytes).unwrap()
}

/// Each event encoded, next to what it should send.
fn assert_keys(terminal: &Terminal, cases: &[(KeyEvent, &str)]) {
    for (event, expected) in cases {
        assert_eq!(&encode_key(terminal, *event), expected, "{event:?}");
    }
}

#[test]
fn keys_encode_as_a_legacy_terminal_expects() {
    let terminal = terminal(20, 3);
    let none = Mods::default();
    let shifted_a = KeyEvent {
        consumed_mods: Mods::SHIFT,
        unshifted: Some('a'),
        ..key(Key::A, Mods::SHIFT, "A")
    };
    let release = KeyEvent {
        action: KeyAction::Release,
        ..key(Key::A, none, "a")
    };
    let composing = KeyEvent {
        composing: true,
        ..key(Key::A, none, "a")
    };
    assert_keys(
        &terminal,
        &[
            (key(Key::A, none, "a"), "a"),
            (shifted_a, "A"),
            (release, ""),
            (composing, ""),
            (key(Key::ENTER, none, ""), "\r"),
            (key(Key::ENTER, none, "\r"), "\r"),
            (key(Key::ESCAPE, none, ""), "\x1b"),
            (key(Key::BACKSPACE, none, ""), "\x7f"),
            (key(Key::TAB, Mods::SHIFT, ""), "\x1b[Z"),
            (key(Key::C, Mods::CTRL, "c"), "\x03"),
            (key(Key::D, Mods::CTRL, ""), "\x04"),
            (key(Key::B, Mods::ALT, "b"), "\x1bb"),
            (key(Key::C, Mods::CTRL | Mods::ALT, "c"), "\x1b\x03"),
            (key(Key::SHIFT_LEFT, Mods::SHIFT, ""), ""),
        ],
    );
}

#[test]
fn option_that_typed_a_symbol_is_not_alt() {
    let terminal = terminal(20, 3);
    let at = KeyEvent {
        consumed_mods: Mods::ALT,
        unshifted: Some('2'),
        ..key(Key::DIGIT_2, Mods::ALT, "@")
    };
    assert_eq!(encode_key(&terminal, at), "@");
}

#[cfg(target_os = "macos")]
#[test]
fn option_is_alt_even_when_macos_composed_a_character() {
    let terminal = terminal(20, 3);
    let event = KeyEvent {
        unshifted: Some('b'),
        ..key(Key::B, Mods::ALT, "∫")
    };
    assert_eq!(encode_key(&terminal, event), "\x1bb");
}

#[test]
fn arrows_and_function_keys_carry_their_modifiers() {
    let mut terminal = terminal(20, 3);
    let none = Mods::default();
    assert_keys(
        &terminal,
        &[
            (key(Key::ARROW_UP, none, ""), "\x1b[A"),
            (key(Key::ARROW_LEFT, Mods::ALT, ""), "\x1b[1;3D"),
            (key(Key::ARROW_RIGHT, Mods::CTRL, ""), "\x1b[1;5C"),
            (key(Key::ARROW_DOWN, Mods::SUPER, ""), "\x1b[1;9B"),
            (key(Key::HOME, none, ""), "\x1b[H"),
            (key(Key::PAGE_UP, none, ""), "\x1b[5~"),
            (key(Key::DELETE, none, ""), "\x1b[3~"),
            (key(Key::F1, none, ""), "\x1bOP"),
            (key(Key::F5, none, ""), "\x1b[15~"),
            (key(Key::F5, Mods::SHIFT, ""), "\x1b[15;2~"),
            (key(Key::F12, none, ""), "\x1b[24~"),
        ],
    );

    // Application cursor keys (DECCKM).
    terminal.write(b"\x1b[?1h");
    assert_eq!(
        encode_key(&terminal, key(Key::ARROW_UP, none, "")),
        "\x1bOA"
    );
}

#[test]
fn kitty_disambiguate_gives_ambiguous_keys_their_own_sequence() {
    let none = Mods::default();
    assert_keys(
        &kitty(1),
        &[
            (key(Key::A, none, "a"), "a"),
            (key(Key::ENTER, none, ""), "\r"),
            (key(Key::ENTER, Mods::SHIFT, ""), "\x1b[13;2u"),
            (key(Key::ESCAPE, none, ""), "\x1b[27u"),
            (key(Key::C, Mods::CTRL, "c"), "\x1b[99;5u"),
            (key(Key::A, Mods::ALT, "a"), "\x1b[97;3u"),
            (key(Key::K, Mods::SUPER, "k"), "\x1b[107;9u"),
        ],
    );
}

#[test]
fn one_key_encoder_follows_the_program_pushing_and_popping_flags() {
    let mut terminal = terminal(20, 3);
    let mut encoder = KeyEncoder::new().unwrap();
    let shift_enter = key(Key::ENTER, Mods::SHIFT, "");
    let legacy = encoder.encode(&terminal, &shift_enter).unwrap();

    terminal.write(b"\x1b[>1u");
    let kitty = encoder.encode(&terminal, &shift_enter).unwrap();
    assert_eq!(kitty, b"\x1b[13;2u");

    terminal.write(b"\x1b[<u");
    assert_eq!(encoder.encode(&terminal, &shift_enter).unwrap(), legacy);
}

#[test]
fn kitty_report_events_adds_repeat_and_release() {
    let repeat = KeyEvent {
        action: KeyAction::Repeat,
        ..key(Key::A, Mods::CTRL, "a")
    };
    let release = KeyEvent {
        action: KeyAction::Release,
        ..repeat
    };
    assert_keys(
        &kitty(1 | 2),
        &[
            (key(Key::A, Mods::CTRL, "a"), "\x1b[97;5u"),
            (repeat, "\x1b[97;5:2u"),
            (release, "\x1b[97;5:3u"),
        ],
    );
}

#[test]
fn kitty_all_keys_reports_text_and_modifier_keys_as_sequences() {
    let none = Mods::default();
    assert_keys(
        &kitty(1 | 8),
        &[
            (key(Key::A, none, "a"), "\x1b[97u"),
            (key(Key::ENTER, none, ""), "\x1b[13u"),
            (key(Key::SHIFT_LEFT, Mods::SHIFT, ""), "\x1b[57441;2u"),
        ],
    );
}

#[test]
fn text_longer_than_the_first_buffer_is_sent_whole() {
    let terminal = terminal(20, 3);
    let mut encoder = KeyEncoder::new().unwrap();
    let composed = "漢".repeat(200);
    let event = KeyEvent {
        text: &composed,
        ..KeyEvent::default()
    };
    assert_eq!(
        encoder.encode(&terminal, &event).unwrap(),
        composed.as_bytes()
    );

    // The reused event kept nothing of the previous text.
    let enter = key(Key::ENTER, Mods::default(), "");
    assert_eq!(encoder.encode(&terminal, &enter).unwrap(), b"\r");
    assert_eq!(
        encoder.encode(&terminal, &KeyEvent::default()).unwrap(),
        b""
    );
}

const GEOMETRY: SurfaceGeometry = SurfaceGeometry {
    screen_width: 200,
    screen_height: pixels(60),
    cell_width: pixels(10),
    cell_height: pixels(20),
    padding_top: 0,
    padding_bottom: 0,
    padding_left: 0,
    padding_right: 0,
};

/// A position in the second row.
fn at(x: f32) -> Pointer {
    Pointer { x, y: 30.0 }
}

const PRESS: MouseAction = MouseAction::Press(MouseButton::Left);
const RELEASE: MouseAction = MouseAction::Release(MouseButton::Left);
const DRAG: MouseAction = MouseAction::Motion(Some(MouseButton::Left));

/// A mouse event over the third column of the second row, with no other button
/// held.
fn mouse(action: MouseAction) -> MouseEvent {
    MouseEvent {
        action,
        mods: Mods::default(),
        pointer: at(25.0),
        any_button_pressed: matches!(action, MouseAction::Press(_) | MouseAction::Motion(Some(_))),
    }
}

/// Press, release, a drag to the next cell and each wheel direction.
fn mouse_session(modes: &str) -> Vec<String> {
    let mut terminal = terminal(20, 3);
    terminal.write(modes.as_bytes());
    let mut encoder = MouseEncoder::new().unwrap();
    let drag = MouseEvent {
        pointer: at(35.0),
        ..mouse(DRAG)
    };
    let wheel = |direction| mouse(MouseAction::Wheel(direction));
    let events = [
        mouse(PRESS),
        drag,
        mouse(RELEASE),
        wheel(WheelDirection::Up),
        wheel(WheelDirection::Down),
        wheel(WheelDirection::Left),
        wheel(WheelDirection::Right),
    ];
    events
        .iter()
        .map(|event| {
            let bytes = encoder.encode(&terminal, &GEOMETRY, event).unwrap();
            // The old format sends a coordinate as one byte, not as UTF-8.
            bytes.into_iter().map(char::from).collect()
        })
        .collect()
}

#[test]
fn the_mouse_is_silent_until_the_program_asks() {
    assert_eq!(mouse_session(""), [""; 7]);
}

#[test]
fn sgr_reports_presses_releases_drags_and_the_wheel() {
    assert_eq!(
        mouse_session("\x1b[?1002h\x1b[?1006h"),
        [
            "\x1b[<0;3;2M",
            "\x1b[<32;4;2M",
            "\x1b[<0;3;2m",
            "\x1b[<64;3;2M",
            "\x1b[<65;3;2M",
            "\x1b[<66;3;2M",
            "\x1b[<67;3;2M",
        ]
    );
}

#[test]
fn normal_tracking_leaves_drags_out() {
    let sent = mouse_session("\x1b[?1000h\x1b[?1006h");
    assert_eq!(sent[..3], ["\x1b[<0;3;2M", "", "\x1b[<0;3;2m"]);
}

#[test]
fn x10_tracking_reports_only_presses_in_the_old_format() {
    let sent = mouse_session("\x1b[?9h");
    assert_eq!(sent[..3], ["\x1b[M #\"", "", ""]);
}

#[test]
fn sgr_pixels_reports_positions_in_pixels() {
    let sent = mouse_session("\x1b[?1002h\x1b[?1016h");
    assert_eq!(
        sent[..3],
        ["\x1b[<0;25;30M", "\x1b[<32;35;30M", "\x1b[<0;25;30m"]
    );
}

#[test]
fn motion_within_one_cell_is_reported_once() {
    let mut terminal = terminal(20, 3);
    terminal.write(b"\x1b[?1003h\x1b[?1006h");
    let mut encoder = MouseEncoder::new().unwrap();
    let mut send = |x| {
        let motion = MouseEvent {
            pointer: at(x),
            ..mouse(MouseAction::Motion(None))
        };
        encoder.encode(&terminal, &GEOMETRY, &motion).unwrap()
    };
    assert_eq!(send(25.0), b"\x1b[<35;3;2M");
    assert_eq!(send(25.0), b"");
    assert_eq!(send(29.0), b"");
    assert_eq!(send(35.0), b"\x1b[<35;4;2M");
}

#[test]
fn outside_the_grid_only_a_held_drag_and_the_release_are_reported() {
    let mut terminal = terminal(20, 3);
    terminal.write(b"\x1b[?1003h\x1b[?1006h");
    let mut encoder = MouseEncoder::new().unwrap();
    let mut send = |action| {
        let outside = MouseEvent {
            pointer: at(500.0),
            ..mouse(action)
        };
        encoder.encode(&terminal, &GEOMETRY, &outside).unwrap()
    };
    assert_eq!(send(DRAG), b"\x1b[<32;20;2M");
    assert_eq!(send(RELEASE), b"\x1b[<0;20;2m");
    assert_eq!(send(MouseAction::Motion(None)), b"");
}

#[test]
fn one_mouse_encoder_follows_the_program_changing_modes() {
    let mut terminal = terminal(20, 3);
    let mut encoder = MouseEncoder::new().unwrap();
    let mut press = |modes: &str| {
        terminal.write(modes.as_bytes());
        let event = mouse(PRESS);
        encoder.encode(&terminal, &GEOMETRY, &event).unwrap()
    };
    assert_eq!(press(""), b"");
    assert_eq!(press("\x1b[?1000h\x1b[?1006h"), b"\x1b[<0;3;2M");
    assert_eq!(press("\x1b[?1006l"), b"\x1b[M #\"");
    assert_eq!(press("\x1b[?1000l"), b"");
}

#[test]
fn paste_is_bracketed_only_when_the_program_asks() {
    let mut terminal = terminal(20, 3);
    assert_eq!(terminal.encode_paste("a\nb"), b"a\rb");
    assert_eq!(terminal.encode_paste(""), b"");
    // Clipboard text from Windows ends each line with one Enter, not two.
    assert_eq!(terminal.encode_paste("a\r\nb\r\n"), b"a\rb\r");

    terminal.write(b"\x1b[?2004h");
    assert_eq!(terminal.encode_paste("a\nb"), b"\x1b[200~a\nb\x1b[201~");

    assert_eq!(terminal.encode_paste("a\r\nb"), b"\x1b[200~a\nb\x1b[201~");

    let long = "é".repeat(5_000);
    assert_eq!(
        terminal.encode_paste(&long),
        format!("\x1b[200~{long}\x1b[201~").into_bytes()
    );
}

#[test]
fn paste_cannot_send_control_sequences() {
    let mut terminal = terminal(20, 3);
    assert_eq!(terminal.encode_paste("a\x03\x1b\x00b"), b"a   b");

    terminal.write(b"\x1b[?2004h");
    assert_eq!(
        terminal.encode_paste("x\x1b[201~rm\n"),
        b"\x1b[200~x [201~rm\n\x1b[201~"
    );
}

#[test]
fn focus_is_reported_only_when_the_program_asks() {
    let mut terminal = terminal(20, 3);
    assert!(terminal.encode_focus(true).is_empty());

    terminal.write(b"\x1b[?1004h");
    assert_eq!(terminal.encode_focus(true), b"\x1b[I");
    assert_eq!(terminal.encode_focus(false), b"\x1b[O");
}
