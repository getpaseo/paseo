use gpui::{point, px, size, Modifiers};
use paseo_ghostty_vt::{MouseButton, Terminal};

use super::keys::Platform::{Linux, Mac, Windows};
use super::*;
use crate::session::tests::{create, options};
use std::sync::Arc;

use crate::session::SessionRegistry;

/// A press as the platform delivers it, such as `ctrl-shift-c` or `A`.
fn keystroke(source: &'static str) -> Keystroke {
    Keystroke::parse(source).unwrap().with_simulated_ime()
}

/// A press that typed `text`.
fn typed(source: &'static str, text: &str) -> Keystroke {
    Keystroke {
        key_char: Some(text.to_string()),
        ..keystroke(source)
    }
}

fn shortcut(code: &str, modifiers: &str) -> AppShortcut {
    AppShortcut {
        code: code.to_string(),
        shift: modifiers.contains("shift"),
        alt: modifiers.contains("alt"),
        ctrl: modifiers.contains("ctrl"),
        meta: modifiers.contains("meta"),
    }
}

fn terminal(output: &str) -> Terminal {
    let mut terminal = Terminal::new(options()).unwrap();
    terminal.write(output.as_bytes());
    terminal
}

/// What the program is sent for `source` on `platform`.
fn sent(platform: Platform, output: &str, source: &'static str) -> String {
    let mut input = TerminalInput::new(platform);
    let terminal = terminal(output);
    let keystroke = keystroke(source);
    let bytes = match input.intent(&keystroke) {
        Some(Intent::Encode) => input.press(&terminal, &keystroke, false),
        Some(Intent::Send(bytes)) => bytes.to_vec(),
        other => panic!("{source} is {other:?}"),
    };
    String::from_utf8(bytes).unwrap()
}

#[test]
fn keys_reach_the_program_in_the_legacy_encoding() {
    for (source, bytes) in [
        ("a", "a"),
        ("shift-a", "A"),
        ("!", "!"),
        ("space", " "),
        ("enter", "\r"),
        ("shift-enter", "\r"),
        ("ctrl-enter", "\r"),
        ("tab", "\t"),
        ("shift-tab", "\x1b[Z"),
        ("backspace", "\x7f"),
        ("escape", "\x1b"),
        ("up", "\x1b[A"),
        ("ctrl-up", "\x1b[1;5A"),
        ("home", "\x1b[H"),
        ("delete", "\x1b[3~"),
        ("pageup", "\x1b[5~"),
        ("f1", "\x1bOP"),
        ("f5", "\x1b[15~"),
        ("ctrl-w", "\x17"),
        ("ctrl-d", "\x04"),
        ("ctrl-[", "\x1b"),
        ("ctrl-_", "\x1f"),
        ("ctrl-space", "\0"),
        ("alt-b", "\x1bb"),
        ("alt-shift-b", "\x1bB"),
        ("alt-left", "\x1b[1;3D"),
    ] {
        assert_eq!(sent(Linux, "", source), bytes, "{source}");
    }
}

#[test]
fn keys_follow_the_programs_keyboard_modes() {
    assert_eq!(sent(Linux, "\x1b[?1h", "up"), "\x1bOA");
    assert_eq!(sent(Linux, "\x1b[>1u", "escape"), "\x1b[27u");
    assert_eq!(sent(Linux, "\x1b[>1u", "ctrl-w"), "\x1b[119;5u");
    assert_eq!(sent(Linux, "\x1b[>1u", "ctrl-["), "\x1b[91;5u");
    assert_eq!(sent(Linux, "\x1b[>1u", "shift-enter"), "\x1b[13;2u");
}

/// The cases Paseo's web terminal is held to as well.
#[test]
fn a_mac_keeps_its_line_editing_keys() {
    let cases: serde_json::Value =
        serde_json::from_str(include_str!("../../../fixtures/mac-editing-keys.json")).unwrap();
    let input = TerminalInput::new(Mac);

    for case in cases.as_array().unwrap() {
        let chord = case["chord"].as_str().unwrap();
        // The parser only reads static strings.
        let pressed = keystroke(chord.to_owned().leak());
        let fixed = match input.intent(&pressed) {
            Some(Intent::Send(bytes)) => Some(std::str::from_utf8(bytes).unwrap()),
            _ => None,
        };
        assert_eq!(fixed, case["sends"].as_str(), "{chord}");
    }
    assert_eq!(sent(Mac, "", "ctrl-w"), "\x17");
}

#[test]
fn option_is_alt_whatever_the_layout_typed_with_it() {
    let mut input = TerminalInput::new(Mac);
    let terminal = terminal("");

    let bytes = input.press(&terminal, &typed("alt-b", "∫"), false);

    assert_eq!(bytes, b"\x1bb");
}

#[test]
fn a_layout_types_its_own_characters() {
    let mut input = TerminalInput::new(Linux);
    let terminal = terminal("");

    assert_eq!(
        input.press(&terminal, &typed("a", "ф"), false),
        "ф".as_bytes()
    );
}

#[test]
fn control_c_is_never_left_to_the_key_encoder() {
    for platform in [Linux, Mac, Windows] {
        let intent = TerminalInput::new(platform).intent(&keystroke("ctrl-c"));

        let expected = match platform {
            Mac => Intent::Send(b"\x03"),
            _ => Intent::CopyOrInterrupt,
        };
        assert_eq!(intent, Some(expected));
    }
}

#[test]
fn releases_are_reported_only_for_keys_the_program_saw_pressed() {
    let mut input = TerminalInput::new(Linux);
    let terminal = terminal("\x1b[>11u");
    let pressed = keystroke("a");

    assert!(!input.press(&terminal, &pressed, false).is_empty());
    let repeat = input.press(&terminal, &pressed, true);
    assert_eq!(repeat, b"\x1b[97;1:2u");

    // Shift came down before the key came up.
    let release = input.release(&terminal, &keystroke("shift-a"));
    assert_eq!(release, Some(b"\x1b[97;2:3u".to_vec()));
    assert_eq!(input.release(&terminal, &pressed), None);
}

#[test]
fn a_legacy_program_hears_no_release() {
    let mut input = TerminalInput::new(Linux);
    let terminal = terminal("");
    input.press(&terminal, &keystroke("a"), false);

    assert_eq!(input.release(&terminal, &keystroke("a")), Some(Vec::new()));
}

#[test]
fn the_apps_shortcuts_are_left_to_the_app() {
    let mut input = TerminalInput::new(Linux);
    input.set_shortcuts(vec![
        shortcut("Backquote", "ctrl shift"),
        shortcut("Digit1", "alt"),
        shortcut("Tab", "ctrl"),
    ]);

    // Linux names a shifted symbol by itself, without Shift.
    for source in ["ctrl-shift-`", "ctrl-~", "alt-1", "ctrl-tab"] {
        assert_eq!(input.intent(&keystroke(source)), None, "{source}");
    }
    for source in ["ctrl-`", "1", "tab", "ctrl-w", "ctrl-[", "alt-left"] {
        assert!(input.intent(&keystroke(source)).is_some(), "{source}");
    }

    input.set_shortcuts(Vec::new());
    assert_eq!(input.intent(&keystroke("alt-1")), Some(Intent::Encode));
}

#[test]
fn command_belongs_to_the_app_apart_from_editing() {
    let mut input = TerminalInput::new(Mac);
    for source in ["cmd-k", "cmd-a", "cmd-x", "cmd-q", "cmd-shift-v"] {
        assert_eq!(input.intent(&keystroke(source)), None, "{source}");
    }
    assert_eq!(input.intent(&keystroke("cmd-v")), Some(Intent::Paste));
    assert_eq!(input.intent(&keystroke("cmd-c")), Some(Intent::Copy));

    // A shortcut bound over an editing key wins.
    input.set_shortcuts(vec![shortcut("ArrowLeft", "meta")]);
    assert_eq!(input.intent(&keystroke("cmd-left")), None);
}

#[test]
fn copy_and_paste_chords_follow_the_platform() {
    let intent = |platform, source| TerminalInput::new(platform).intent(&keystroke(source));
    for platform in [Linux, Windows] {
        for source in ["ctrl-v", "ctrl-shift-v", "shift-insert"] {
            assert_eq!(intent(platform, source), Some(Intent::Paste), "{source}");
        }
        assert_eq!(intent(platform, "ctrl-shift-c"), Some(Intent::Copy));
    }
    // A Mac has Command for these, so Control reaches the program.
    assert_eq!(intent(Mac, "ctrl-v"), Some(Intent::Encode));
}

#[test]
fn windows_leaves_alt_gr_and_alt_f4_alone() {
    let input = TerminalInput::new(Windows);

    assert_eq!(input.intent(&typed("ctrl-alt-q", "@")), None);
    assert_eq!(input.intent(&keystroke("alt-f4")), None);
    assert_eq!(input.intent(&keystroke("ctrl-alt-q")), Some(Intent::Encode));
    assert_eq!(
        TerminalInput::new(Linux).intent(&typed("ctrl-alt-q", "@")),
        Some(Intent::Encode)
    );
}

#[test]
fn a_dead_key_is_left_to_the_input_method() {
    let input = TerminalInput::new(Linux);
    let dead = Keystroke {
        key: "dead_acute".to_string(),
        ..Keystroke::default()
    };

    assert_eq!(input.intent(&dead), None);
}

#[test]
fn the_second_key_of_an_app_chord_is_not_typed() {
    let mut input = TerminalInput::new(Linux);
    input.set_shortcuts(vec![shortcut("KeyS", ""), shortcut("Slash", "shift")]);

    assert_eq!(input.text("s"), None);
    assert_eq!(input.text("?"), None);
    assert_eq!(input.text("S"), Some("S"));
    assert_eq!(input.text("é"), Some("é"));
    // Composed text arrives whole.
    assert_eq!(input.text("ss"), Some("ss"));
    assert_eq!(input.text("\r"), None);
}

#[test]
fn a_fractional_cell_width_does_not_move_a_column_far_along_the_row() {
    let registry = SessionRegistry::default();
    create(&registry, "a");
    let session = registry.get("a").unwrap();
    session.resize(250, 24).unwrap();
    // 7.8 logical pixels round to 8 device pixels per cell, a fifth of a cell
    // of error every column if a position were not mapped by its share of one.
    let cell = size(px(7.8), px(16.));
    let middle_of = |column: f32| Mouse {
        action: Action::Down {
            button: MouseButton::Left,
            clicks: 1,
        },
        modifiers: Modifiers::default(),
        position: point(cell.width * (column + 0.5), px(8.)),
        cell,
        scale: 1.,
    };
    let report = |modes: &str, column| {
        session.write(modes.as_bytes());
        let bytes = TerminalInput::new(Linux).mouse(&session, &middle_of(column));
        String::from_utf8(bytes).unwrap()
    };

    assert_eq!(report("\x1b[?1000h\x1b[?1006h", 200.), "\x1b[<0;201;1M");
    assert_eq!(report("", 249.), "\x1b[<0;250;1M");
    assert_eq!(report("\x1b[?1016h", 200.), "\x1b[<0;1604;8M");
}

#[test]
fn option_takes_the_mouse_back_on_macos_only() {
    let registry = SessionRegistry::default();
    create(&registry, "a");
    let session = registry.get("a").unwrap();
    session.write(b"\x1b[?1000h\x1b[?1006h");
    let press = Mouse {
        action: Action::Down {
            button: MouseButton::Left,
            clicks: 1,
        },
        modifiers: Modifiers::alt(),
        position: point(px(4.), px(8.)),
        cell: size(px(8.), px(16.)),
        scale: 1.,
    };

    let sent = |platform| TerminalInput::new(platform).mouse(&session, &press);

    assert_eq!(sent(Linux), b"\x1b[<8;1;1M");
    assert_eq!(sent(Mac), b"");
}

#[test]
fn a_press_held_still_does_not_wake_the_views() {
    let registry = Arc::<SessionRegistry>::default();
    create(&registry, "a");
    let session = registry.get("a").unwrap();
    let (viewer, wakeups) = registry.attach("a", true);
    let mut input = TerminalInput::new(Linux);
    let mut held = Mouse {
        action: Action::Down {
            button: MouseButton::Left,
            clicks: 1,
        },
        modifiers: Modifiers::default(),
        position: point(px(4.), px(8.)),
        cell: size(px(8.), px(16.)),
        scale: 1.,
    };
    input.mouse(&session, &held);
    wakeups.try_recv().unwrap();
    viewer.claim_repaint();

    held.action = Action::Autoscroll;
    input.mouse(&session, &held);

    assert!(wakeups.try_recv().is_err());
}
