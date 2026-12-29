//! What a GPUI keystroke is: which physical key, and who it belongs to.

use gpui::Keystroke;
use paseo_ghostty_vt::Key;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Platform {
    Mac,
    Windows,
    Linux,
}

impl Platform {
    pub const CURRENT: Platform = if cfg!(target_os = "macos") {
        Platform::Mac
    } else if cfg!(target_os = "windows") {
        Platform::Windows
    } else {
        Platform::Linux
    };
}

#[path = "../../../../app/gpui/app_shortcut.rs"]
mod app_shortcut;

pub use app_shortcut::{AppShortcut, is_app_shortcut};

/// The key behind a GPUI key name on a US layout.
#[derive(Clone, Copy, Debug)]
pub struct PhysicalKey {
    pub key: Key,
    pub code: &'static str,
    /// GPUI named the symbol Shift typed, without saying Shift was held.
    pub implied_shift: bool,
    /// The character the key types unmodified, if it types one.
    pub unshifted: Option<char>,
}

/// What the terminal does with a press that is its own.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Intent {
    Paste,
    Copy,
    /// Copies the selection, and sends [`INTERRUPT`] when there is none.
    CopyOrInterrupt,
    /// Sends these bytes whatever the program's keyboard modes are.
    Send(&'static [u8]),
    /// Sends the key as the program's keyboard modes encode it.
    Encode,
}

/// Ctrl+C is always the legacy byte, even under the Kitty keyboard protocol, as
/// in Paseo's other terminals: the app also reads it to cancel an upload.
pub const INTERRUPT: &[u8] = b"\x03";

/// Whether the press is the terminal's, and if so what for. `None` leaves it to
/// the app, the menu or an input method.
pub fn intent(
    keystroke: &Keystroke,
    platform: Platform,
    shortcuts: &[AppShortcut],
) -> Option<Intent> {
    if is_app_shortcut(keystroke, shortcuts) {
        return None;
    }
    let mods = keystroke.modifiers;
    let name = keystroke.key.as_str();
    let types_text = keystroke.key_char.as_deref().is_some_and(|c| !c.is_empty());
    let mac = platform == Platform::Mac;

    if mods.platform {
        // Command is the app's, apart from the editing keys a Mac terminal has.
        if !mac || mods.control || mods.alt || mods.shift {
            return None;
        }
        return match name {
            "v" => Some(Intent::Paste),
            "c" => Some(Intent::Copy),
            "left" => Some(Intent::Send(b"\x01")),
            "right" => Some(Intent::Send(b"\x05")),
            "backspace" => Some(Intent::Send(b"\x15")),
            _ => None,
        };
    }
    if platform == Platform::Windows {
        // AltGr arrives as Control and Alt, and the character it typed comes
        // through the input handler.
        if mods.control && mods.alt && types_text {
            return None;
        }
        if mods.alt && name == "f4" {
            return None;
        }
    }

    let ctrl_only = mods.control && !mods.alt && !mods.shift;
    if mac {
        if mods.alt && !mods.control && !mods.shift {
            match name {
                "left" => return Some(Intent::Send(b"\x1bb")),
                "right" => return Some(Intent::Send(b"\x1bf")),
                _ => {}
            }
        }
        if ctrl_only && name == "c" {
            return Some(Intent::Send(INTERRUPT));
        }
    } else {
        if mods.control && !mods.alt && name == "v" {
            return Some(Intent::Paste);
        }
        if mods.shift && !mods.control && !mods.alt && name == "insert" {
            return Some(Intent::Paste);
        }
        if mods.control && mods.shift && !mods.alt && name == "c" {
            return Some(Intent::Copy);
        }
        if ctrl_only && name == "c" {
            return Some(Intent::CopyOrInterrupt);
        }
    }

    // A dead key types nothing by itself, and is left to the input method.
    (physical_key(name).is_some() || types_text).then_some(Intent::Encode)
}

/// Whether the press types a character, by itself or with Shift or Option.
pub fn types_character(keystroke: &Keystroke) -> bool {
    let mods = keystroke.modifiers;
    !(mods.control || mods.platform || mods.function)
        && keystroke
            .key_char
            .as_deref()
            .is_some_and(|typed| !typed.is_empty() && !typed.chars().any(char::is_control))
}

/// Whether a key that types on its own came without a character or a modifier to
/// explain that.
pub fn is_held_back(keystroke: &Keystroke) -> bool {
    let mods = keystroke.modifiers;
    !(mods.control || mods.alt || mods.platform || mods.function)
        && keystroke.key_char.is_none()
        && (keystroke.key.chars().count() == 1 || keystroke.key == "space")
}

macro_rules! typing_keys {
    ($(($plain:literal $(| $shifted:literal)?, $key:ident),)*) => {
        fn typing_key(name: char) -> Option<(Key, Option<char>)> {
            let (key, plain) = match name {
                $($plain $(| $shifted)? => (Key::$key, $plain),)*
                _ => return None,
            };
            Some((key, Some(plain)))
        }
    };
}

typing_keys! {
    ('a', A), ('b', B), ('c', C),
    ('d', D), ('e', E), ('f', F),
    ('g', G), ('h', H), ('i', I),
    ('j', J), ('k', K), ('l', L),
    ('m', M), ('n', N), ('o', O),
    ('p', P), ('q', Q), ('r', R),
    ('s', S), ('t', T), ('u', U),
    ('v', V), ('w', W), ('x', X),
    ('y', Y), ('z', Z),
    ('0' | ')', DIGIT_0), ('1' | '!', DIGIT_1),
    ('2' | '@', DIGIT_2), ('3' | '#', DIGIT_3),
    ('4' | '$', DIGIT_4), ('5' | '%', DIGIT_5),
    ('6' | '^', DIGIT_6), ('7' | '&', DIGIT_7),
    ('8' | '*', DIGIT_8), ('9' | '(', DIGIT_9),
    ('`' | '~', BACKQUOTE), ('-' | '_', MINUS),
    ('=' | '+', EQUAL), ('[' | '{', BRACKET_LEFT),
    (']' | '}', BRACKET_RIGHT), ('\\' | '|', BACKSLASH),
    (';' | ':', SEMICOLON), ('\'' | '"', QUOTE),
    (',' | '<', COMMA), ('.' | '>', PERIOD), ('/' | '?', SLASH),
}

pub fn physical_key(name: &str) -> Option<PhysicalKey> {
    let (code, implied_shift) = app_shortcut::physical_key_code(name)?;
    let mut chars = name.chars();
    let first = chars.next()?;
    if chars.next().is_none() {
        let (key, unshifted) = typing_key(first)?;
        return Some(PhysicalKey {
            key,
            code,
            implied_shift,
            unshifted,
        });
    }
    let key = match name {
        "space" => Key::SPACE,
        "enter" => Key::ENTER,
        "tab" => Key::TAB,
        "backspace" => Key::BACKSPACE,
        "delete" => Key::DELETE,
        "escape" => Key::ESCAPE,
        "insert" => Key::INSERT,
        "home" => Key::HOME,
        "end" => Key::END,
        "pageup" => Key::PAGE_UP,
        "pagedown" => Key::PAGE_DOWN,
        "up" => Key::ARROW_UP,
        "down" => Key::ARROW_DOWN,
        "left" => Key::ARROW_LEFT,
        "right" => Key::ARROW_RIGHT,
        "f1" => Key::F1,
        "f2" => Key::F2,
        "f3" => Key::F3,
        "f4" => Key::F4,
        "f5" => Key::F5,
        "f6" => Key::F6,
        "f7" => Key::F7,
        "f8" => Key::F8,
        "f9" => Key::F9,
        "f10" => Key::F10,
        "f11" => Key::F11,
        "f12" => Key::F12,
        _ => return None,
    };
    Some(PhysicalKey {
        key,
        code,
        implied_shift,
        unshifted: (name == "space").then_some(' '),
    })
}
