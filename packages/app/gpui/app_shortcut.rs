//! Shared GPUI-to-Paseo app shortcut matching for native GPUI views.
//!
//! Both `paseo-code-editor` and `paseo-ghostty-terminal` include this file so
//! W3C `KeyboardEvent.code` mapping and implied-Shift matching stay identical
//! across focus transitions.

use gpui::Keystroke;

/// One of Paseo's shortcuts: a W3C `KeyboardEvent.code` and the modifiers
/// held with it. `meta` is Command on macOS.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AppShortcut {
    pub code: String,
    pub shift: bool,
    pub alt: bool,
    pub ctrl: bool,
    pub meta: bool,
}

/// Returns `(w3c_code, implied_shift)` for a GPUI key name on a US layout.
/// `implied_shift` is true when GPUI reported a shifted symbol (such as `?`)
/// without setting `modifiers.shift`.
pub fn physical_key_code(name: &str) -> Option<(&'static str, bool)> {
    let mut chars = name.chars();
    let first = chars.next()?;
    if chars.next().is_none() {
        // Letters are named in lower case, with Shift reported.
        if first.is_ascii_uppercase() {
            return None;
        }
        return typing_key_code(first);
    }
    let code = match name {
        "space" => "Space",
        "enter" => "Enter",
        "tab" => "Tab",
        "backspace" => "Backspace",
        "delete" => "Delete",
        "escape" => "Escape",
        "insert" => "Insert",
        "home" => "Home",
        "end" => "End",
        "pageup" => "PageUp",
        "pagedown" => "PageDown",
        "up" => "ArrowUp",
        "down" => "ArrowDown",
        "left" => "ArrowLeft",
        "right" => "ArrowRight",
        "f1" => "F1",
        "f2" => "F2",
        "f3" => "F3",
        "f4" => "F4",
        "f5" => "F5",
        "f6" => "F6",
        "f7" => "F7",
        "f8" => "F8",
        "f9" => "F9",
        "f10" => "F10",
        "f11" => "F11",
        "f12" => "F12",
        _ => return None,
    };
    Some((code, false))
}

pub fn is_app_shortcut(keystroke: &Keystroke, shortcuts: &[AppShortcut]) -> bool {
    let Some((code, implied_shift)) = physical_key_code(&keystroke.key) else {
        return false;
    };
    let mods = keystroke.modifiers;
    shortcuts.iter().any(|shortcut| {
        shortcut.code == code
            && shortcut.shift == (mods.shift || implied_shift)
            && shortcut.alt == mods.alt
            && shortcut.ctrl == mods.control
            && shortcut.meta == mods.platform
    })
}

macro_rules! typing_key_codes {
    ($(($plain:literal $(| $shifted:literal)?, $code:literal),)*) => {
        fn typing_key_code(name: char) -> Option<(&'static str, bool)> {
            let (code, plain) = match name {
                $($plain $(| $shifted)? => ($code, $plain),)*
                _ => return None,
            };
            Some((code, name != plain))
        }
    };
}

typing_key_codes! {
    ('a', "KeyA"), ('b', "KeyB"), ('c', "KeyC"),
    ('d', "KeyD"), ('e', "KeyE"), ('f', "KeyF"),
    ('g', "KeyG"), ('h', "KeyH"), ('i', "KeyI"),
    ('j', "KeyJ"), ('k', "KeyK"), ('l', "KeyL"),
    ('m', "KeyM"), ('n', "KeyN"), ('o', "KeyO"),
    ('p', "KeyP"), ('q', "KeyQ"), ('r', "KeyR"),
    ('s', "KeyS"), ('t', "KeyT"), ('u', "KeyU"),
    ('v', "KeyV"), ('w', "KeyW"), ('x', "KeyX"),
    ('y', "KeyY"), ('z', "KeyZ"),
    ('0' | ')', "Digit0"), ('1' | '!', "Digit1"),
    ('2' | '@', "Digit2"), ('3' | '#', "Digit3"),
    ('4' | '$', "Digit4"), ('5' | '%', "Digit5"),
    ('6' | '^', "Digit6"), ('7' | '&', "Digit7"),
    ('8' | '*', "Digit8"), ('9' | '(', "Digit9"),
    ('`' | '~', "Backquote"), ('-' | '_', "Minus"),
    ('=' | '+', "Equal"), ('[' | '{', "BracketLeft"),
    (']' | '}', "BracketRight"), ('\\' | '|', "Backslash"),
    (';' | ':', "Semicolon"), ('\'' | '"', "Quote"),
    (',' | '<', "Comma"), ('.' | '>', "Period"), ('/' | '?', "Slash"),
}
