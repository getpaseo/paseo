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

pub fn physical_key(name: &str) -> Option<PhysicalKey> {
    let canonical = app_shortcut::canonical_key(name)?;
    let key = ghostty_key(canonical.code)?;
    Some(PhysicalKey {
        key,
        code: canonical.code,
        implied_shift: canonical.implied_shift,
        unshifted: canonical.unshifted,
    })
}

fn ghostty_key(code: &str) -> Option<Key> {
    let key = match code {
        "KeyA" => Key::A,
        "KeyB" => Key::B,
        "KeyC" => Key::C,
        "KeyD" => Key::D,
        "KeyE" => Key::E,
        "KeyF" => Key::F,
        "KeyG" => Key::G,
        "KeyH" => Key::H,
        "KeyI" => Key::I,
        "KeyJ" => Key::J,
        "KeyK" => Key::K,
        "KeyL" => Key::L,
        "KeyM" => Key::M,
        "KeyN" => Key::N,
        "KeyO" => Key::O,
        "KeyP" => Key::P,
        "KeyQ" => Key::Q,
        "KeyR" => Key::R,
        "KeyS" => Key::S,
        "KeyT" => Key::T,
        "KeyU" => Key::U,
        "KeyV" => Key::V,
        "KeyW" => Key::W,
        "KeyX" => Key::X,
        "KeyY" => Key::Y,
        "KeyZ" => Key::Z,
        "Digit0" => Key::DIGIT_0,
        "Digit1" => Key::DIGIT_1,
        "Digit2" => Key::DIGIT_2,
        "Digit3" => Key::DIGIT_3,
        "Digit4" => Key::DIGIT_4,
        "Digit5" => Key::DIGIT_5,
        "Digit6" => Key::DIGIT_6,
        "Digit7" => Key::DIGIT_7,
        "Digit8" => Key::DIGIT_8,
        "Digit9" => Key::DIGIT_9,
        "Backquote" => Key::BACKQUOTE,
        "Minus" => Key::MINUS,
        "Equal" => Key::EQUAL,
        "BracketLeft" => Key::BRACKET_LEFT,
        "BracketRight" => Key::BRACKET_RIGHT,
        "Backslash" => Key::BACKSLASH,
        "Semicolon" => Key::SEMICOLON,
        "Quote" => Key::QUOTE,
        "Comma" => Key::COMMA,
        "Period" => Key::PERIOD,
        "Slash" => Key::SLASH,
        "Space" => Key::SPACE,
        "Enter" => Key::ENTER,
        "Tab" => Key::TAB,
        "Backspace" => Key::BACKSPACE,
        "Delete" => Key::DELETE,
        "Escape" => Key::ESCAPE,
        "Insert" => Key::INSERT,
        "Home" => Key::HOME,
        "End" => Key::END,
        "PageUp" => Key::PAGE_UP,
        "PageDown" => Key::PAGE_DOWN,
        "ArrowUp" => Key::ARROW_UP,
        "ArrowDown" => Key::ARROW_DOWN,
        "ArrowLeft" => Key::ARROW_LEFT,
        "ArrowRight" => Key::ARROW_RIGHT,
        "F1" => Key::F1,
        "F2" => Key::F2,
        "F3" => Key::F3,
        "F4" => Key::F4,
        "F5" => Key::F5,
        "F6" => Key::F6,
        "F7" => Key::F7,
        "F8" => Key::F8,
        "F9" => Key::F9,
        "F10" => Key::F10,
        "F11" => Key::F11,
        "F12" => Key::F12,
        _ => return None,
    };
    Some(key)
}
