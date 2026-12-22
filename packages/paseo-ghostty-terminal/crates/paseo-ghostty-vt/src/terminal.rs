use std::ffi::c_void;
use std::ptr;

use crate::error::{check, expect, Error};
use crate::ffi;
use crate::working_directory::local_directory;

/// Caps scrollback memory whatever the line limit is.
pub const SCROLLBACK_BYTE_LIMIT: usize = 16 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Rgb {
    pub r: u8,
    pub g: u8,
    pub b: u8,
}

impl From<ffi::GhosttyColorRgb> for Rgb {
    fn from(color: ffi::GhosttyColorRgb) -> Self {
        Rgb {
            r: color.r,
            g: color.g,
            b: color.b,
        }
    }
}

impl From<Rgb> for ffi::GhosttyColorRgb {
    fn from(color: Rgb) -> Self {
        ffi::GhosttyColorRgb {
            r: color.r,
            g: color.g,
            b: color.b,
        }
    }
}

/// The theme's colors. A program can still override them with OSC sequences.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Palette {
    pub foreground: Rgb,
    pub background: Rgb,
    pub cursor: Rgb,
    /// The eight normal colors followed by the eight bright ones.
    pub ansi: [Rgb; 16],
}

impl Default for Palette {
    /// Ghostty's own colors.
    fn default() -> Self {
        let defaults = default_colors();
        let white = Rgb {
            r: 255,
            g: 255,
            b: 255,
        };
        Palette {
            foreground: white,
            background: Rgb::default(),
            cursor: white,
            ansi: std::array::from_fn(|index| defaults[index].into()),
        }
    }
}

fn default_colors() -> [ffi::GhosttyColorRgb; 256] {
    let mut colors = [ffi::GhosttyColorRgb::default(); 256];
    // SAFETY: the function writes exactly 256 colors.
    unsafe { ffi::ghostty_color_palette_default(colors.as_mut_ptr()) };
    colors
}

/// How many cells a character occupies.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum CharacterWidths {
    /// One width per grapheme cluster (DEC mode 2027 on).
    #[default]
    Graphemes,
    /// One width per codepoint, as `wcwidth` does (DEC mode 2027 off).
    Legacy,
}

#[derive(Clone, Debug)]
pub struct TerminalOptions {
    pub cols: u16,
    pub rows: u16,
    pub character_widths: CharacterWidths,
    /// Ghostty frees scrollback a page at a time, so the number of lines kept
    /// only approximates this. Zero keeps none.
    pub scrollback_lines: usize,
    pub palette: Palette,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MouseTracking {
    None,
    /// Button presses only (mode 9).
    X10,
    /// Presses and releases (mode 1000).
    Normal,
    /// Also motion while a button is held (mode 1002).
    Button,
    /// All motion (mode 1003).
    Any,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MouseFormat {
    X10,
    Utf8,
    Sgr,
    Urxvt,
    SgrPixels,
}

/// What the running program asked for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InputModes {
    pub bracketed_paste: bool,
    pub focus_reporting: bool,
    /// The strongest tracking mode that is on.
    pub mouse_tracking: MouseTracking,
    /// The most capable mouse format that is on.
    pub mouse_format: MouseFormat,
    pub alternate_screen: bool,
    /// Kitty keyboard protocol flags; zero means legacy encoding.
    pub kitty_keyboard_flags: u8,
    /// The program is mid-frame (DEC mode 2026): hold painting until it ends.
    pub synchronized_output: bool,
}

/// The viewport's place in the scrollback, in rows.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Scrollbar {
    /// Scrollback and active area together.
    pub total: u64,
    /// Rows above the viewport.
    pub offset: u64,
    /// Rows in the viewport.
    pub visible: u64,
}

pub struct Terminal {
    pub(crate) raw: ffi::GhosttyTerminal,
}

impl Terminal {
    pub fn new(options: TerminalOptions) -> Result<Terminal, Error> {
        let mut raw = ptr::null_mut();
        // SAFETY: a NULL allocator selects the default one.
        check(unsafe {
            ffi::ghostty_terminal_new(ptr::null(), &mut raw, options.cols, options.rows)
        })?;
        let mut terminal = Terminal { raw };

        let line_limit = options.scrollback_lines;
        let byte_limit = if line_limit == 0 {
            0
        } else {
            SCROLLBACK_BYTE_LIMIT
        };
        terminal.set(ffi::GHOSTTY_TERMINAL_OPT_SCROLLBACK_MAX_LINES, &line_limit)?;
        terminal.set(ffi::GHOSTTY_TERMINAL_OPT_SCROLLBACK_MAX_BYTES, &byte_limit)?;
        terminal.set(ffi::GHOSTTY_TERMINAL_OPT_KITTY_IMAGE_STORAGE_LIMIT, &0u64)?;
        // A mode default, so that it survives the program resetting the terminal.
        let graphemes = ffi::GhosttyTerminalModeConfig {
            mode: ffi::GHOSTTY_MODE_GRAPHEME_CLUSTER,
            value: options.character_widths == CharacterWidths::Graphemes,
        };
        terminal.set(ffi::GHOSTTY_TERMINAL_OPT_MODE_DEFAULT, &graphemes)?;
        terminal.set_palette(&options.palette)?;
        Ok(terminal)
    }

    /// Feeds output from the pty. Sequences may be split across calls.
    pub fn write(&mut self, output: &[u8]) {
        // SAFETY: the slice is valid for the duration of the call.
        unsafe { ffi::ghostty_terminal_vt_write(self.raw, output.as_ptr(), output.len()) };
    }

    /// Resizes the grid, reflowing the primary screen. Ends synchronized output.
    pub fn resize(&mut self, cols: u16, rows: u16) -> Result<(), Error> {
        // Pixel sizes only feed size reports and images, and neither is enabled.
        // SAFETY: the handle is live.
        check(unsafe { ffi::ghostty_terminal_resize(self.raw, cols, rows, 0, 0) })
    }

    /// Clears the screen, scrollback and modes, keeping size and options.
    pub fn reset(&mut self) {
        // SAFETY: the handle is live.
        unsafe { ffi::ghostty_terminal_reset(self.raw) };
    }

    pub fn set_palette(&mut self, palette: &Palette) -> Result<(), Error> {
        let mut colors = default_colors();
        for (slot, color) in colors.iter_mut().zip(palette.ansi) {
            *slot = color.into();
        }
        self.set(ffi::GHOSTTY_TERMINAL_OPT_COLOR_PALETTE, &colors)?;
        for (option, color) in [
            (
                ffi::GHOSTTY_TERMINAL_OPT_COLOR_FOREGROUND,
                palette.foreground,
            ),
            (
                ffi::GHOSTTY_TERMINAL_OPT_COLOR_BACKGROUND,
                palette.background,
            ),
            (ffi::GHOSTTY_TERMINAL_OPT_COLOR_CURSOR, palette.cursor),
        ] {
            self.set(option, &ffi::GhosttyColorRgb::from(color))?;
        }
        Ok(())
    }

    pub fn cols(&self) -> u16 {
        self.get(ffi::GHOSTTY_TERMINAL_DATA_COLS)
    }

    pub fn rows(&self) -> u16 {
        self.get(ffi::GHOSTTY_TERMINAL_DATA_ROWS)
    }

    pub fn input_modes(&self) -> InputModes {
        let mouse_tracking = [
            (ffi::GHOSTTY_MODE_MOUSE_EVENT_ANY, MouseTracking::Any),
            (ffi::GHOSTTY_MODE_MOUSE_EVENT_BUTTON, MouseTracking::Button),
            (ffi::GHOSTTY_MODE_MOUSE_EVENT_NORMAL, MouseTracking::Normal),
            (ffi::GHOSTTY_MODE_MOUSE_EVENT_X10, MouseTracking::X10),
        ];
        let formats = [
            (
                ffi::GHOSTTY_MODE_MOUSE_FORMAT_SGR_PIXELS,
                MouseFormat::SgrPixels,
            ),
            (ffi::GHOSTTY_MODE_MOUSE_FORMAT_SGR, MouseFormat::Sgr),
            (ffi::GHOSTTY_MODE_MOUSE_FORMAT_URXVT, MouseFormat::Urxvt),
            (ffi::GHOSTTY_MODE_MOUSE_FORMAT_UTF8, MouseFormat::Utf8),
        ];
        let screen: ffi::GhosttyTerminalScreen = self.get(ffi::GHOSTTY_TERMINAL_DATA_ACTIVE_SCREEN);
        InputModes {
            bracketed_paste: self.mode(ffi::GHOSTTY_MODE_BRACKETED_PASTE),
            focus_reporting: self.mode(ffi::GHOSTTY_MODE_FOCUS_EVENT),
            mouse_tracking: self
                .first_enabled(&mouse_tracking)
                .unwrap_or(MouseTracking::None),
            mouse_format: self.first_enabled(&formats).unwrap_or(MouseFormat::X10),
            alternate_screen: screen == ffi::GHOSTTY_TERMINAL_SCREEN_ALTERNATE,
            kitty_keyboard_flags: self.get(ffi::GHOSTTY_TERMINAL_DATA_KITTY_KEYBOARD_FLAGS),
            synchronized_output: self.mode(ffi::GHOSTTY_MODE_SYNCHRONIZED_OUTPUT),
        }
    }

    /// Scrolls the viewport; negative is up, into the scrollback.
    pub fn scroll_delta(&mut self, rows: isize) {
        self.scroll(
            ffi::GHOSTTY_TERMINAL_SCROLL_VIEWPORT_DELTA,
            ffi::GhosttyTerminalScrollViewportValue { delta: rows },
        );
    }

    pub fn scroll_to_bottom(&mut self) {
        self.scroll(
            ffi::GHOSTTY_TERMINAL_SCROLL_VIEWPORT_BOTTOM,
            Default::default(),
        );
    }

    /// Whether the viewport follows new output.
    pub fn is_at_bottom(&self) -> bool {
        self.get(ffi::GHOSTTY_TERMINAL_DATA_VIEWPORT_ACTIVE)
    }

    pub fn scrollbar(&self) -> Scrollbar {
        let scrollbar: ffi::GhosttyTerminalScrollbar =
            self.get(ffi::GHOSTTY_TERMINAL_DATA_SCROLLBAR);
        Scrollbar {
            total: scrollbar.total,
            offset: scrollbar.offset,
            visible: scrollbar.len,
        }
    }

    /// The title the program set, or an empty string.
    pub fn title(&self) -> String {
        String::from_utf8_lossy(&self.string(ffi::GHOSTTY_TERMINAL_DATA_TITLE)).into_owned()
    }

    /// The directory the shell last reported (OSC 7), if it is on this host.
    pub fn working_directory(&self) -> Option<String> {
        local_directory(&self.string(ffi::GHOSTTY_TERMINAL_DATA_PWD))
    }

    /// The value of the first listed mode that is on.
    fn first_enabled<T: Copy>(&self, modes: &[(u16, T)]) -> Option<T> {
        modes
            .iter()
            .find(|(mode, _)| self.mode(*mode))
            .map(|(_, value)| *value)
    }

    fn mode(&self, mode: u16) -> bool {
        let mut config = ffi::GhosttyTerminalModeConfig { mode, value: false };
        // SAFETY: the data kind takes a GhosttyTerminalModeConfig.
        expect(unsafe {
            ffi::ghostty_terminal_get(
                self.raw,
                ffi::GHOSTTY_TERMINAL_DATA_MODE,
                ptr::from_mut(&mut config).cast(),
            )
        });
        config.value
    }

    fn scroll(
        &mut self,
        tag: ffi::GhosttyTerminalScrollViewportTag,
        value: ffi::GhosttyTerminalScrollViewportValue,
    ) {
        let behavior = ffi::GhosttyTerminalScrollViewport { tag, value };
        // SAFETY: the handle is live.
        unsafe { ffi::ghostty_terminal_scroll_viewport(self.raw, behavior) };
    }

    /// `T` must be the input type the option documents.
    fn set<T>(&mut self, option: ffi::GhosttyTerminalOption, value: &T) -> Result<(), Error> {
        let value = ptr::from_ref(value).cast::<c_void>();
        // SAFETY: the library copies the value before returning.
        check(unsafe { ffi::ghostty_terminal_set(self.raw, option, value) })
    }

    /// `T` must be the output type the data kind documents.
    fn get<T: Default>(&self, data: ffi::GhosttyTerminalData) -> T {
        let mut value = T::default();
        // SAFETY: `value` is valid storage of the documented type.
        expect(unsafe {
            ffi::ghostty_terminal_get(self.raw, data, ptr::from_mut(&mut value).cast())
        });
        value
    }

    fn string(&self, data: ffi::GhosttyTerminalData) -> Vec<u8> {
        let mut string = ffi::GhosttyString {
            ptr: ptr::null(),
            len: 0,
        };
        // SAFETY: the data kind takes a GhosttyString.
        expect(unsafe {
            ffi::ghostty_terminal_get(self.raw, data, ptr::from_mut(&mut string).cast())
        });
        if string.len == 0 {
            return Vec::new();
        }
        // SAFETY: borrowed until the next mutation, and copied right here.
        unsafe { std::slice::from_raw_parts(string.ptr, string.len) }.to_vec()
    }
}

impl Drop for Terminal {
    fn drop(&mut self) {
        // SAFETY: the handle is live.
        unsafe { ffi::ghostty_terminal_free(self.raw) };
    }
}
