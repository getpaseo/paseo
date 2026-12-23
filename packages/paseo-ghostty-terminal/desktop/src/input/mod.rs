//! Turns what the user did into the bytes to send the program. Clipboard and
//! delivery are the caller's.

mod keys;
mod pointer;
mod wheel;

#[cfg(test)]
mod tests;

use gpui::{Keystroke, Modifiers, Pixels, Point, ScrollDelta, Size};
use paseo_ghostty_vt::{
    Error, Key, KeyAction, KeyEncoder, KeyEvent, Mods, MouseAction, MouseEncoder, MouseEvent,
    MouseTracking, Terminal, WheelDirection,
};
use rn_gpui_module::{log_error, ModuleError};

use crate::session::{TerminalSession, Wheeled};
use keys::{is_app_shortcut, is_held_back, physical_key, types_character, PhysicalKey};
pub use keys::{AppShortcut, Intent, Platform, INTERRUPT};
pub use pointer::{Action, Mouse};
use pointer::{GridPointer, Press};
use wheel::WheelAccumulator;

/// One wheel or trackpad event over the grid.
#[derive(Clone, Copy, Debug)]
pub struct Wheel {
    pub delta: ScrollDelta,
    pub modifiers: Modifiers,
    /// From the top left of the grid.
    pub position: Point<Pixels>,
    pub cell: Size<Pixels>,
    /// Device pixels per logical one.
    pub scale: f32,
}

/// The input state of one view.
pub struct TerminalInput {
    keys: KeyEncoder,
    mouse: MouseEncoder,
    wheel: WheelAccumulator,
    platform: Platform,
    shortcuts: Vec<AppShortcut>,
    /// The keys whose press the program was sent, so that their release is too.
    held: Vec<String>,
    /// The mouse button that is down, and whose it is.
    press: Option<Press>,
}

impl TerminalInput {
    pub fn new(platform: Platform) -> TerminalInput {
        TerminalInput {
            // Both only fail for lack of memory.
            keys: KeyEncoder::new().expect("creating a key encoder"),
            mouse: MouseEncoder::new().expect("creating a mouse encoder"),
            wheel: WheelAccumulator::default(),
            platform,
            shortcuts: Vec::new(),
            held: Vec::new(),
            press: None,
        }
    }

    pub fn set_shortcuts(&mut self, shortcuts: Vec<AppShortcut>) {
        self.shortcuts = shortcuts;
    }

    /// See [`keys::intent`].
    pub fn intent(&self, keystroke: &Keystroke) -> Option<Intent> {
        keys::intent(keystroke, self.platform, &self.shortcuts)
    }

    /// Stops waiting for the releases of the keys that are down.
    pub fn forget_held(&mut self) {
        self.held.clear();
    }

    /// Whether the terminal takes a press before the platform's input method
    /// can. `composing` says one is in the middle of composing.
    pub fn claims(&self, keystroke: &Keystroke, composing: bool) -> bool {
        let mods = keystroke.modifiers;
        // Keys edit and commit a composition. Chords stay the terminal's.
        if composing && !(mods.control || mods.platform) {
            return false;
        }
        // A claimed press never reaches AppKit, which has to see every one that
        // types in order to compose dead keys.
        if self.platform == Platform::Mac && types_character(keystroke) {
            return false;
        }
        // GPUI composes on Linux, and names no character for a key it is
        // holding back as part of a Compose sequence.
        if self.platform == Platform::Linux && is_held_back(keystroke) {
            return false;
        }
        self.intent(keystroke).is_some()
    }

    /// The bytes for a press of a key the program is to encode.
    pub fn press(&mut self, terminal: &Terminal, keystroke: &Keystroke, repeat: bool) -> Vec<u8> {
        let action = if repeat {
            KeyAction::Repeat
        } else {
            KeyAction::Press
        };
        let name = key_name(keystroke);
        if !self.held.contains(&name) {
            self.held.push(name);
        }
        self.encode(terminal, keystroke, action)
    }

    /// The bytes for a release, or `None` if the program never saw the press.
    /// Only the Kitty keyboard protocol reports releases.
    pub fn release(&mut self, terminal: &Terminal, keystroke: &Keystroke) -> Option<Vec<u8>> {
        let name = key_name(keystroke);
        let index = self.held.iter().position(|held| *held == name)?;
        self.held.remove(index);
        Some(self.encode(terminal, keystroke, KeyAction::Release))
    }

    /// The bytes for what the input method typed. `key` is the press it may have
    /// typed it for.
    pub fn committed(
        &mut self,
        terminal: &Terminal,
        text: &str,
        key: Option<&Keystroke>,
    ) -> Vec<u8> {
        // On a Mac the keys that type come through AppKit. One that typed its
        // own character is still that key to the program; anything composed is
        // only text.
        let key = key.filter(|key| {
            self.platform == Platform::Mac
                && types_character(key)
                && key
                    .key_char
                    .as_ref()
                    .is_some_and(|typed| typed.to_lowercase() == text.to_lowercase())
        });
        let Some(key) = key else {
            let text = self.text(text).unwrap_or_default();
            return text.as_bytes().to_vec();
        };
        if self.intent(key) != Some(Intent::Encode) {
            return Vec::new();
        }
        let repeat = self.held.contains(&key_name(key));
        let keystroke = Keystroke {
            // With Caps Lock, which only AppKit's character has.
            key_char: Some(text.to_string()),
            ..key.clone()
        };
        self.press(terminal, &keystroke, repeat)
    }

    /// Text that no key press stands for, if it is the program's to have.
    fn text<'a>(&self, text: &'a str) -> Option<&'a str> {
        if text.chars().all(char::is_control) {
            return None;
        }
        // The second key of an app chord has no modifiers, so GPUI types it
        // after handing it to the app.
        let mut chars = text.chars();
        let first = chars.next()?;
        if chars.next().is_none() {
            let typed = Keystroke {
                key: first.to_lowercase().to_string(),
                modifiers: Modifiers {
                    shift: first.is_uppercase(),
                    ..Modifiers::default()
                },
                ..Keystroke::default()
            };
            if is_app_shortcut(&typed, &self.shortcuts) {
                return None;
            }
        }
        Some(text)
    }

    /// Scrolls the viewport, or returns what to tell a program that handles the
    /// wheel itself: mouse reports while it tracks the mouse, and arrow keys on
    /// the alternate screen.
    pub fn wheel(&mut self, session: &TerminalSession, wheel: &Wheel) -> Vec<u8> {
        session.wheel(|terminal| self.route_wheel(terminal, wheel))
    }

    fn route_wheel(&mut self, terminal: &Terminal, wheel: &Wheel) -> Wheeled {
        let shift = wheel.modifiers.shift;
        let scrolled = self.wheel.rows(
            wheel.delta,
            shift,
            self.platform,
            f32::from(wheel.cell.height),
            terminal.rows(),
        );
        if scrolled == 0 {
            return Wheeled::Send(Vec::new());
        }
        let up = scrolled > 0;
        let steps = scrolled.unsigned_abs() as usize;
        let modes = terminal.input_modes();
        // Shift scrolls past a program that tracks the mouse.
        if modes.mouse_tracking != MouseTracking::None && !shift {
            Wheeled::Send(self.wheel_reports(terminal, wheel, up, steps))
        } else if !modes.alternate_screen {
            Wheeled::Scroll(-(scrolled as isize))
        } else if modes.alternate_scroll {
            let arrow = if up { "up" } else { "down" };
            Wheeled::Send(self.arrows(terminal, arrow, steps))
        } else {
            Wheeled::Send(Vec::new())
        }
    }

    fn arrows(&mut self, terminal: &Terminal, arrow: &str, steps: usize) -> Vec<u8> {
        let keystroke = Keystroke {
            key: arrow.to_string(),
            ..Keystroke::default()
        };
        self.encode(terminal, &keystroke, KeyAction::Press)
            .repeat(steps)
    }

    fn wheel_reports(
        &mut self,
        terminal: &Terminal,
        wheel: &Wheel,
        up: bool,
        steps: usize,
    ) -> Vec<u8> {
        let grid = (terminal.cols(), terminal.rows());
        let at = GridPointer::new(grid, wheel.position, wheel.cell, wheel.scale);
        let event = MouseEvent {
            action: MouseAction::Wheel(if up {
                WheelDirection::Up
            } else {
                WheelDirection::Down
            }),
            mods: mods(wheel.modifiers, false),
            pointer: at.pointer,
            any_button_pressed: false,
        };
        let report = self.mouse.encode(terminal, &at.geometry, &event);
        encoded("mouse", report).repeat(steps)
    }

    fn encode(&mut self, terminal: &Terminal, keystroke: &Keystroke, action: KeyAction) -> Vec<u8> {
        let physical = physical_key(&keystroke.key);
        let modifiers = keystroke.modifiers;
        if action != KeyAction::Release && terminal.input_modes().kitty_keyboard_flags == 0 {
            if let Some(bytes) = xterm_bytes(keystroke) {
                return bytes.to_vec();
            }
        }
        let shift = modifiers.shift || physical.is_some_and(|key| key.implied_shift);
        let unshifted = match physical {
            Some(PhysicalKey { unshifted, .. }) => unshifted,
            None => keystroke.key.chars().next(),
        };
        // Named keys such as Enter type no text of their own.
        let text = match unshifted {
            None => String::new(),
            Some(_) => {
                let from_name = || match keystroke.key.as_str() {
                    "space" => " ".to_string(),
                    name if shift => name.to_uppercase(),
                    name => name.to_string(),
                };
                if self.types_from_key_name(modifiers) {
                    from_name()
                } else {
                    keystroke.key_char.clone().unwrap_or_else(from_name)
                }
            }
        };
        let shift_typed_it = shift && unshifted.is_some_and(|plain| text != plain.to_string());
        let event = KeyEvent {
            action,
            key: physical.map_or(Key::UNIDENTIFIED, |key| key.key),
            mods: mods(modifiers, shift),
            consumed_mods: if shift_typed_it {
                Mods::SHIFT
            } else {
                Mods::default()
            },
            text: &text,
            unshifted,
            composing: false,
        };
        encoded("key", self.keys.encode(terminal, &event))
    }

    /// Whether the modifiers make the key itself matter, not what the layout
    /// typed with it. Option is Alt on macOS, though the layout typed a symbol.
    fn types_from_key_name(&self, modifiers: Modifiers) -> bool {
        modifiers.control || (self.platform == Platform::Mac && modifiers.alt)
    }
}

/// The bytes of an encoding, or none and a log line if it failed. The line says
/// nothing about what was typed.
fn encoded(operation: &str, result: Result<Vec<u8>, Error>) -> Vec<u8> {
    result.unwrap_or_else(|error| {
        log_error(
            &format!("PaseoGhosttyTerminalView {operation} encoding"),
            &ModuleError::new(error.to_string()),
        );
        Vec::new()
    })
}

/// Where Ghostty's legacy encoding sends an escape sequence and Paseo's other
/// terminals send the byte, which is what shells expect.
fn xterm_bytes(keystroke: &Keystroke) -> Option<&'static [u8]> {
    let mods = keystroke.modifiers;
    if mods.alt || mods.platform {
        return None;
    }
    match keystroke.key.as_str() {
        "enter" if mods.control || mods.shift => Some(b"\r"),
        "[" if mods.control && !mods.shift => Some(b"\x1b"),
        _ => None,
    }
}

/// Names a key the same whether or not Shift is still held when it comes up.
fn key_name(keystroke: &Keystroke) -> String {
    match physical_key(&keystroke.key) {
        Some(key) => key.code.to_string(),
        None => keystroke.key.clone(),
    }
}

fn mods(modifiers: Modifiers, shift: bool) -> Mods {
    [
        (modifiers.shift || shift, Mods::SHIFT),
        (modifiers.control, Mods::CTRL),
        (modifiers.alt, Mods::ALT),
        (modifiers.platform, Mods::SUPER),
    ]
    .into_iter()
    .filter_map(|(held, key)| held.then_some(key))
    .fold(Mods::default(), |all, key| all | key)
}
