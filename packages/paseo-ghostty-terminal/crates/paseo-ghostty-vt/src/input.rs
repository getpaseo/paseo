//! Turns input into the bytes the program asked for. Each call reads the
//! terminal's current modes, so there is no mode state to keep in step.

use std::ops::BitOr;
use std::ptr;

use crate::error::{check, encode, expect, Error};
use crate::ffi;
use crate::selectors::{KeyEncoderOption, MouseEncoderOption};
use crate::surface::{Pointer, SurfaceGeometry};
use crate::terminal::Terminal;

/// A physical key, named as in the W3C `KeyboardEvent.code` list.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Key(ffi::GhosttyKey);

macro_rules! keys {
    ($($name:ident = $code:ident),* $(,)?) => {
        impl Key {
            $(pub const $name: Key = Key(ffi::$code);)*
        }
    };
}

keys! {
    UNIDENTIFIED = GHOSTTY_KEY_UNIDENTIFIED,
    A = GHOSTTY_KEY_A, B = GHOSTTY_KEY_B, C = GHOSTTY_KEY_C, D = GHOSTTY_KEY_D,
    E = GHOSTTY_KEY_E, F = GHOSTTY_KEY_F, G = GHOSTTY_KEY_G, H = GHOSTTY_KEY_H,
    I = GHOSTTY_KEY_I, J = GHOSTTY_KEY_J, K = GHOSTTY_KEY_K, L = GHOSTTY_KEY_L,
    M = GHOSTTY_KEY_M, N = GHOSTTY_KEY_N, O = GHOSTTY_KEY_O, P = GHOSTTY_KEY_P,
    Q = GHOSTTY_KEY_Q, R = GHOSTTY_KEY_R, S = GHOSTTY_KEY_S, T = GHOSTTY_KEY_T,
    U = GHOSTTY_KEY_U, V = GHOSTTY_KEY_V, W = GHOSTTY_KEY_W, X = GHOSTTY_KEY_X,
    Y = GHOSTTY_KEY_Y, Z = GHOSTTY_KEY_Z,
    DIGIT_0 = GHOSTTY_KEY_DIGIT_0, DIGIT_1 = GHOSTTY_KEY_DIGIT_1,
    DIGIT_2 = GHOSTTY_KEY_DIGIT_2, DIGIT_3 = GHOSTTY_KEY_DIGIT_3,
    DIGIT_4 = GHOSTTY_KEY_DIGIT_4, DIGIT_5 = GHOSTTY_KEY_DIGIT_5,
    DIGIT_6 = GHOSTTY_KEY_DIGIT_6, DIGIT_7 = GHOSTTY_KEY_DIGIT_7,
    DIGIT_8 = GHOSTTY_KEY_DIGIT_8, DIGIT_9 = GHOSTTY_KEY_DIGIT_9,
    BACKQUOTE = GHOSTTY_KEY_BACKQUOTE, BACKSLASH = GHOSTTY_KEY_BACKSLASH,
    BRACKET_LEFT = GHOSTTY_KEY_BRACKET_LEFT, BRACKET_RIGHT = GHOSTTY_KEY_BRACKET_RIGHT,
    COMMA = GHOSTTY_KEY_COMMA, EQUAL = GHOSTTY_KEY_EQUAL, MINUS = GHOSTTY_KEY_MINUS,
    PERIOD = GHOSTTY_KEY_PERIOD, QUOTE = GHOSTTY_KEY_QUOTE,
    SEMICOLON = GHOSTTY_KEY_SEMICOLON, SLASH = GHOSTTY_KEY_SLASH,
    ALT_LEFT = GHOSTTY_KEY_ALT_LEFT, ALT_RIGHT = GHOSTTY_KEY_ALT_RIGHT,
    CONTROL_LEFT = GHOSTTY_KEY_CONTROL_LEFT, CONTROL_RIGHT = GHOSTTY_KEY_CONTROL_RIGHT,
    META_LEFT = GHOSTTY_KEY_META_LEFT, META_RIGHT = GHOSTTY_KEY_META_RIGHT,
    SHIFT_LEFT = GHOSTTY_KEY_SHIFT_LEFT, SHIFT_RIGHT = GHOSTTY_KEY_SHIFT_RIGHT,
    BACKSPACE = GHOSTTY_KEY_BACKSPACE, CAPS_LOCK = GHOSTTY_KEY_CAPS_LOCK,
    CONTEXT_MENU = GHOSTTY_KEY_CONTEXT_MENU, ENTER = GHOSTTY_KEY_ENTER,
    SPACE = GHOSTTY_KEY_SPACE, TAB = GHOSTTY_KEY_TAB, DELETE = GHOSTTY_KEY_DELETE,
    END = GHOSTTY_KEY_END, HELP = GHOSTTY_KEY_HELP, HOME = GHOSTTY_KEY_HOME,
    INSERT = GHOSTTY_KEY_INSERT, PAGE_DOWN = GHOSTTY_KEY_PAGE_DOWN,
    PAGE_UP = GHOSTTY_KEY_PAGE_UP, ARROW_DOWN = GHOSTTY_KEY_ARROW_DOWN,
    ARROW_LEFT = GHOSTTY_KEY_ARROW_LEFT, ARROW_RIGHT = GHOSTTY_KEY_ARROW_RIGHT,
    ARROW_UP = GHOSTTY_KEY_ARROW_UP, ESCAPE = GHOSTTY_KEY_ESCAPE,
    F1 = GHOSTTY_KEY_F1, F2 = GHOSTTY_KEY_F2, F3 = GHOSTTY_KEY_F3, F4 = GHOSTTY_KEY_F4,
    F5 = GHOSTTY_KEY_F5, F6 = GHOSTTY_KEY_F6, F7 = GHOSTTY_KEY_F7, F8 = GHOSTTY_KEY_F8,
    F9 = GHOSTTY_KEY_F9, F10 = GHOSTTY_KEY_F10, F11 = GHOSTTY_KEY_F11, F12 = GHOSTTY_KEY_F12,
    NUMPAD_0 = GHOSTTY_KEY_NUMPAD_0, NUMPAD_1 = GHOSTTY_KEY_NUMPAD_1,
    NUMPAD_2 = GHOSTTY_KEY_NUMPAD_2, NUMPAD_3 = GHOSTTY_KEY_NUMPAD_3,
    NUMPAD_4 = GHOSTTY_KEY_NUMPAD_4, NUMPAD_5 = GHOSTTY_KEY_NUMPAD_5,
    NUMPAD_6 = GHOSTTY_KEY_NUMPAD_6, NUMPAD_7 = GHOSTTY_KEY_NUMPAD_7,
    NUMPAD_8 = GHOSTTY_KEY_NUMPAD_8, NUMPAD_9 = GHOSTTY_KEY_NUMPAD_9,
    NUMPAD_ADD = GHOSTTY_KEY_NUMPAD_ADD, NUMPAD_DECIMAL = GHOSTTY_KEY_NUMPAD_DECIMAL,
    NUMPAD_DIVIDE = GHOSTTY_KEY_NUMPAD_DIVIDE, NUMPAD_ENTER = GHOSTTY_KEY_NUMPAD_ENTER,
    NUMPAD_EQUAL = GHOSTTY_KEY_NUMPAD_EQUAL,
    NUMPAD_MULTIPLY = GHOSTTY_KEY_NUMPAD_MULTIPLY,
    NUMPAD_SUBTRACT = GHOSTTY_KEY_NUMPAD_SUBTRACT,
}

/// Held modifier keys, combined with `|`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Mods(u16);

impl Mods {
    pub const SHIFT: Mods = Mods(ffi::GHOSTTY_MODS_SHIFT as u16);
    pub const CTRL: Mods = Mods(ffi::GHOSTTY_MODS_CTRL as u16);
    pub const ALT: Mods = Mods(ffi::GHOSTTY_MODS_ALT as u16);
    /// Command on macOS.
    pub const SUPER: Mods = Mods(ffi::GHOSTTY_MODS_SUPER as u16);
    pub const CAPS_LOCK: Mods = Mods(ffi::GHOSTTY_MODS_CAPS_LOCK as u16);
    pub const NUM_LOCK: Mods = Mods(ffi::GHOSTTY_MODS_NUM_LOCK as u16);
}

impl BitOr for Mods {
    type Output = Mods;

    fn bitor(self, other: Mods) -> Mods {
        Mods(self.0 | other.0)
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum KeyAction {
    #[default]
    Press,
    Repeat,
    Release,
}

#[derive(Clone, Copy, Debug)]
pub struct KeyEvent<'a> {
    pub action: KeyAction,
    pub key: Key,
    pub mods: Mods,
    /// Modifiers the keyboard layout already used to produce `text`. Option is
    /// sent as Alt unless it is listed here, so list it when it typed a symbol
    /// such as `@`.
    pub consumed_mods: Mods,
    /// What the layout produced, such as `A` for Shift+a. Control characters
    /// are ignored: the encoder derives those from the key and modifiers.
    pub text: &'a str,
    /// The key's character without any modifier.
    pub unshifted: Option<char>,
    /// An input method is still composing this key.
    pub composing: bool,
}

impl Default for KeyEvent<'_> {
    fn default() -> Self {
        KeyEvent {
            action: KeyAction::Press,
            key: Key::UNIDENTIFIED,
            mods: Mods::default(),
            consumed_mods: Mods::default(),
            text: "",
            unshifted: None,
            composing: false,
        }
    }
}

pub struct KeyEncoder {
    encoder: ffi::GhosttyKeyEncoder,
    event: ffi::GhosttyKeyEvent,
}

impl KeyEncoder {
    pub fn new() -> Result<KeyEncoder, Error> {
        let mut new = KeyEncoder {
            encoder: ptr::null_mut(),
            event: ptr::null_mut(),
        };
        // SAFETY: each handle is owned by `new`, whose drop accepts NULL.
        unsafe {
            check(ffi::ghostty_key_encoder_new(ptr::null(), &mut new.encoder))?;
            check(ffi::ghostty_key_event_new(ptr::null(), &mut new.event))?;
        }
        Ok(new)
    }

    /// The bytes to send for a key. Empty when the program should see nothing.
    pub fn encode(&mut self, terminal: &Terminal, event: &KeyEvent) -> Result<Vec<u8>, Error> {
        // SAFETY: both handles are live.
        expect(unsafe { ffi::ghostty_key_encoder_set_from_terminal(self.encoder, terminal.raw()) });
        // Option is Alt on macOS, as in Paseo's other terminals. Reading the
        // terminal's state resets this, so it is set on every key.
        let option_as_alt: ffi::GhosttyOptionAsAlt = ffi::GHOSTTY_OPTION_AS_ALT_TRUE;
        self.set(KeyEncoderOption::MACOS_OPTION_AS_ALT, &option_as_alt);

        let action = match event.action {
            KeyAction::Press => ffi::GHOSTTY_KEY_ACTION_PRESS,
            KeyAction::Repeat => ffi::GHOSTTY_KEY_ACTION_REPEAT,
            KeyAction::Release => ffi::GHOSTTY_KEY_ACTION_RELEASE,
        };
        let text = if event.text.chars().any(char::is_control) {
            ""
        } else {
            event.text
        };
        // SAFETY: the event is live. It borrows `text` until `set_text` below.
        unsafe {
            expect(ffi::ghostty_key_event_set_action(self.event, action));
            expect(ffi::ghostty_key_event_set_key(self.event, event.key.0));
            expect(ffi::ghostty_key_event_set_mods(self.event, event.mods.0));
            expect(ffi::ghostty_key_event_set_consumed_mods(
                self.event,
                event.consumed_mods.0,
            ));
            expect(ffi::ghostty_key_event_set_composing(
                self.event,
                event.composing,
            ));
            expect(ffi::ghostty_key_event_set_unshifted_codepoint(
                self.event,
                event.unshifted.map_or(0, u32::from),
            ));
        }
        self.set_text(text);
        let bytes = encode(|buffer, len, written| {
            // SAFETY: the buffer is valid for `len` bytes.
            unsafe {
                ffi::ghostty_key_encoder_encode(
                    self.encoder,
                    self.event,
                    buffer.cast(),
                    len,
                    written,
                )
            }
        });
        // The event outlives `text`, so it must not keep pointing at it.
        self.set_text("");
        bytes
    }

    /// The event borrows `text`; it is not copied.
    fn set_text(&mut self, text: &str) {
        let text = ffi::GhosttyString {
            ptr: if text.is_empty() {
                ptr::null()
            } else {
                text.as_ptr()
            },
            len: text.len(),
        };
        // SAFETY: the event is live.
        expect(unsafe { ffi::ghostty_key_event_set_utf8(self.event, text) });
    }

    fn set<T>(&mut self, option: KeyEncoderOption<T>, value: &T) {
        let value = ptr::from_ref(value).cast();
        // SAFETY: the selector fixes `T`, and the library copies the value.
        expect(unsafe { ffi::ghostty_key_encoder_set(self.encoder, option.raw(), value) });
    }
}

impl Drop for KeyEncoder {
    fn drop(&mut self) {
        // SAFETY: the handles are owned here; freeing NULL is a no-op.
        unsafe {
            ffi::ghostty_key_event_free(self.event);
            ffi::ghostty_key_encoder_free(self.encoder);
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MouseButton {
    Left,
    Middle,
    Right,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WheelDirection {
    Up,
    Down,
    Left,
    Right,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MouseAction {
    Press(MouseButton),
    Release(MouseButton),
    /// With the button held during the move, if any.
    Motion(Option<MouseButton>),
    /// One step of the wheel, which is never released.
    Wheel(WheelDirection),
}

#[derive(Clone, Copy, Debug)]
pub struct MouseEvent {
    pub action: MouseAction,
    pub mods: Mods,
    pub pointer: Pointer,
    /// Whether any button is still held after this event, which lets a drag
    /// continue outside the grid.
    pub any_button_pressed: bool,
}

/// Keep one per view: it remembers the last cell it reported.
pub struct MouseEncoder {
    encoder: ffi::GhosttyMouseEncoder,
    event: ffi::GhosttyMouseEvent,
}

impl MouseEncoder {
    pub fn new() -> Result<MouseEncoder, Error> {
        let mut new = MouseEncoder {
            encoder: ptr::null_mut(),
            event: ptr::null_mut(),
        };
        // SAFETY: each handle is owned by `new`, whose drop accepts NULL.
        unsafe {
            check(ffi::ghostty_mouse_encoder_new(
                ptr::null(),
                &mut new.encoder,
            ))?;
            check(ffi::ghostty_mouse_event_new(ptr::null(), &mut new.event))?;
        }
        // Motion within one cell is reported once.
        new.set(MouseEncoderOption::TRACK_LAST_CELL, &true)?;
        Ok(new)
    }

    /// The bytes to send for a mouse event. Empty when the program did not ask
    /// for this kind of event. The older formats are not UTF-8.
    pub fn encode(
        &mut self,
        terminal: &Terminal,
        geometry: &SurfaceGeometry,
        event: &MouseEvent,
    ) -> Result<Vec<u8>, Error> {
        // SAFETY: both handles are live.
        expect(unsafe {
            ffi::ghostty_mouse_encoder_set_from_terminal(self.encoder, terminal.raw())
        });
        let size = ffi::GhosttyMouseEncoderSize {
            size: std::mem::size_of::<ffi::GhosttyMouseEncoderSize>(),
            screen_width: geometry.screen_width,
            screen_height: geometry.screen_height.get(),
            cell_width: geometry.cell_width.get(),
            cell_height: geometry.cell_height.get(),
            padding_top: geometry.padding_top,
            padding_bottom: geometry.padding_bottom,
            padding_left: geometry.padding_left,
            padding_right: geometry.padding_right,
        };
        self.set(MouseEncoderOption::SIZE, &size)?;
        self.set(
            MouseEncoderOption::ANY_BUTTON_PRESSED,
            &event.any_button_pressed,
        )?;
        let button = |button| match button {
            MouseButton::Left => ffi::GHOSTTY_MOUSE_BUTTON_LEFT,
            MouseButton::Middle => ffi::GHOSTTY_MOUSE_BUTTON_MIDDLE,
            MouseButton::Right => ffi::GHOSTTY_MOUSE_BUTTON_RIGHT,
        };
        let (action, button) = match event.action {
            MouseAction::Press(held) => (ffi::GHOSTTY_MOUSE_ACTION_PRESS, Some(button(held))),
            MouseAction::Release(held) => (ffi::GHOSTTY_MOUSE_ACTION_RELEASE, Some(button(held))),
            MouseAction::Motion(held) => (ffi::GHOSTTY_MOUSE_ACTION_MOTION, held.map(button)),
            // In the xterm protocol a wheel step presses button four to seven.
            MouseAction::Wheel(direction) => {
                let wheel = match direction {
                    WheelDirection::Up => ffi::GHOSTTY_MOUSE_BUTTON_FOUR,
                    WheelDirection::Down => ffi::GHOSTTY_MOUSE_BUTTON_FIVE,
                    WheelDirection::Left => ffi::GHOSTTY_MOUSE_BUTTON_SIX,
                    WheelDirection::Right => ffi::GHOSTTY_MOUSE_BUTTON_SEVEN,
                };
                (ffi::GHOSTTY_MOUSE_ACTION_PRESS, Some(wheel))
            }
        };
        let position = ffi::GhosttyMousePosition {
            x: event.pointer.x,
            y: event.pointer.y,
        };
        // SAFETY: the event is live.
        unsafe {
            ffi::ghostty_mouse_event_set_action(self.event, action);
            match button {
                Some(button) => ffi::ghostty_mouse_event_set_button(self.event, button),
                None => ffi::ghostty_mouse_event_clear_button(self.event),
            };
            ffi::ghostty_mouse_event_set_mods(self.event, event.mods.0);
            ffi::ghostty_mouse_event_set_position(self.event, position);
        }
        encode(|buffer, len, written| {
            // SAFETY: the buffer is valid for `len` bytes.
            unsafe {
                ffi::ghostty_mouse_encoder_encode(
                    self.encoder,
                    self.event,
                    buffer.cast(),
                    len,
                    written,
                )
            }
        })
    }

    fn set<T>(&mut self, option: MouseEncoderOption<T>, value: &T) -> Result<(), Error> {
        let value = ptr::from_ref(value).cast();
        // SAFETY: the selector fixes `T`, and the library copies the value.
        check(unsafe { ffi::ghostty_mouse_encoder_set(self.encoder, option.raw(), value) })
    }
}

impl Drop for MouseEncoder {
    fn drop(&mut self) {
        // SAFETY: the handles are owned here; freeing NULL is a no-op.
        unsafe {
            ffi::ghostty_mouse_event_free(self.event);
            ffi::ghostty_mouse_encoder_free(self.encoder);
        }
    }
}

impl Terminal {
    /// The bytes to send for pasted text: bracketed when the program asked for
    /// that, with control characters such as ESC replaced by spaces. Unbracketed
    /// newlines become carriage returns, one for each CRLF.
    pub fn encode_paste(&self, text: &str) -> Vec<u8> {
        let bracketed = self.input_modes().bracketed_paste;
        // The encoder rewrites its input, and rewriting it again changes
        // nothing, so a retry can reuse the copy.
        let mut data = text.replace("\r\n", "\n").into_bytes();
        encode(|buffer, len, written| {
            // SAFETY: both buffers are valid for the lengths passed.
            unsafe {
                ffi::ghostty_paste_encode(
                    data.as_mut_ptr().cast(),
                    data.len(),
                    bracketed,
                    buffer.cast(),
                    len,
                    written,
                )
            }
        })
        .expect("encoding a paste")
    }

    /// The focus report to send, or nothing if the program did not ask for them.
    pub fn encode_focus(&self, focused: bool) -> Vec<u8> {
        if !self.input_modes().focus_reporting {
            return Vec::new();
        }
        let event = if focused {
            ffi::GHOSTTY_FOCUS_GAINED
        } else {
            ffi::GHOSTTY_FOCUS_LOST
        };
        encode(|buffer, len, written| {
            // SAFETY: the buffer is valid for `len` bytes.
            unsafe { ffi::ghostty_focus_encode(event, buffer.cast(), len, written) }
        })
        .expect("encoding a focus report")
    }
}
