use std::ffi::c_void;
use std::ptr;

use crate::error::{check, expect, present, Error};
use crate::ffi;
use crate::render::{CursorStyle, Frame, RenderState};
use crate::search::{Search, SearchHandle};
use crate::selection::{Gesture, Selection};
use crate::selectors::{TerminalData, TerminalOption};
use crate::working_directory::{self, WorkingDirectory};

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
    /// The cursor until a program picks one, and after it asks for the default
    /// again.
    pub cursor_style: CursorStyle,
    pub cursor_blink: bool,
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
    /// The wheel moves the cursor on the alternate screen (DEC mode 1007).
    pub alternate_scroll: bool,
    /// Kitty keyboard protocol flags; zero means legacy encoding.
    pub kitty_keyboard_flags: u8,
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

/// Synchronized output (DEC mode 2026), as the library reports it.
struct RenderHold {
    /// Where to capture the screen when a hold begins.
    render: ffi::GhosttyRenderState,
    active: bool,
    /// How many holds have begun.
    count: u64,
}

/// Called from inside the library call that starts or ends a hold.
unsafe extern "C" fn on_render_hold(
    terminal: ffi::GhosttyTerminal,
    userdata: *mut c_void,
    held: bool,
) {
    // SAFETY: the userdata is the terminal's own `RenderHold`, which nothing
    // else is reading while the library runs.
    let hold = unsafe { &mut *userdata.cast::<RenderHold>() };
    hold.active = held;
    if held {
        hold.count += 1;
        // The screen is complete now and half-drawn from here on. A failed
        // capture leaves the previous one, and there is no one to tell.
        // SAFETY: both handles are live.
        unsafe { ffi::ghostty_render_state_update(hold.render, terminal) };
    }
}

pub struct Terminal {
    raw: ffi::GhosttyTerminal,
    // The library writes through this pointer, so it is not a `Box`.
    hold: *mut RenderHold,
    // Ghostty's change tracking has one consumer, so the terminal owns it.
    render: RenderState,
    // These are dropped after the terminal is freed. The library allows that:
    // freeing the terminal releases what they track inside it.
    pub(crate) search: SearchHandle,
    pub(crate) gesture: Gesture,
}

/// A row the terminal keeps track of while output moves it.
struct TrackedRow(ffi::GhosttyTrackedGridRef);

impl TrackedRow {
    fn top_of_viewport(terminal: &Terminal) -> Option<TrackedRow> {
        let point = ffi::GhosttyPoint {
            tag: ffi::GHOSTTY_POINT_TAG_VIEWPORT,
            value: ffi::GhosttyPointValue {
                coordinate: ffi::GhosttyPointCoordinate { x: 0, y: 0 },
            },
        };
        let mut row = TrackedRow(ptr::null_mut());
        // SAFETY: the handle is live.
        check(unsafe { ffi::ghostty_terminal_grid_ref_track(terminal.raw, point, &mut row.0) })
            .ok()?;
        Some(row)
    }

    /// Rows from the top of the scrollback, or `None` once the row is gone.
    fn row(&self) -> Option<u64> {
        let mut point = ffi::GhosttyPointCoordinate::default();
        // SAFETY: owned here.
        present(unsafe {
            ffi::ghostty_tracked_grid_ref_point(self.0, ffi::GHOSTTY_POINT_TAG_SCREEN, &mut point)
        })
        .then_some(u64::from(point.y))
    }
}

impl Drop for TrackedRow {
    fn drop(&mut self) {
        // SAFETY: owned here. NULL is a no-op.
        unsafe { ffi::ghostty_tracked_grid_ref_free(self.0) };
    }
}

// SAFETY: libghostty-vt ties no object to a thread. It asks only that calls on
// one terminal be serialized, which `&mut self` and the `!Sync` handles give.
unsafe impl Send for Terminal {}

impl Terminal {
    pub fn new(options: TerminalOptions) -> Result<Terminal, Error> {
        let render = RenderState::new()?;
        let gesture = Gesture::new()?;
        let mut raw = ptr::null_mut();
        // SAFETY: a NULL allocator selects the default one.
        check(unsafe {
            ffi::ghostty_terminal_new(ptr::null(), &mut raw, options.cols, options.rows)
        })?;
        let hold = Box::into_raw(Box::new(RenderHold {
            render: render.raw(),
            active: false,
            count: 0,
        }));
        let mut terminal = Terminal {
            raw,
            hold,
            render,
            search: SearchHandle::empty(),
            gesture,
        };
        // On failure, dropping `terminal` frees it.
        terminal.search = SearchHandle::new(raw)?;
        terminal.watch_render_holds()?;

        let line_limit = options.scrollback_lines;
        let byte_limit = if line_limit == 0 {
            0
        } else {
            SCROLLBACK_BYTE_LIMIT
        };
        terminal.set(TerminalOption::SCROLLBACK_MAX_LINES, &line_limit)?;
        terminal.set(TerminalOption::SCROLLBACK_MAX_BYTES, &byte_limit)?;
        terminal.set(TerminalOption::KITTY_IMAGE_STORAGE_LIMIT, &0u64)?;
        // A mode default, so that it survives the program resetting the terminal.
        let graphemes = ffi::GhosttyTerminalModeConfig {
            mode: ffi::GHOSTTY_MODE_GRAPHEME_CLUSTER,
            value: options.character_widths == CharacterWidths::Graphemes,
        };
        terminal.set(TerminalOption::MODE_DEFAULT, &graphemes)?;
        terminal.set_palette(&options.palette)?;
        terminal.set_default_cursor(options.cursor_style, options.cursor_blink)?;
        Ok(terminal)
    }

    /// Feeds output from the pty. Sequences may be split across calls.
    pub fn write(&mut self, output: &[u8]) {
        // SAFETY: the slice is valid for the duration of the call.
        unsafe { ffi::ghostty_terminal_vt_write(self.raw, output.as_ptr(), output.len()) };
    }

    /// Like [`Terminal::write`], but the output does not move what is in view:
    /// a viewport at the bottom stays on the rows it shows instead of following.
    /// A scrolled viewport stays put without this.
    pub fn write_in_place(&mut self, output: &[u8]) {
        let screen = self.active_screen();
        let top = self
            .is_at_bottom()
            .then(|| TrackedRow::top_of_viewport(self));
        self.write(output);
        // A program that changed screens decides what is in view.
        if screen != self.active_screen() {
            return;
        }
        let row = top.flatten().and_then(|top| top.row());
        if let Some(row) = row.filter(|row| *row < self.scrollbar().offset) {
            self.scroll(
                ffi::GHOSTTY_TERMINAL_SCROLL_VIEWPORT_ROW,
                ffi::GhosttyTerminalScrollViewportValue { row: row as usize },
            );
        }
    }

    fn active_screen(&self) -> ffi::GhosttyTerminalScreen {
        self.get(TerminalData::ACTIVE_SCREEN)
    }

    /// Resizes the grid, reflowing the primary screen. Ends a render hold.
    pub fn resize(&mut self, cols: u16, rows: u16) -> Result<(), Error> {
        // Pixel sizes only feed size reports and images, and neither is enabled.
        // SAFETY: the handle is live.
        check(unsafe { ffi::ghostty_terminal_resize(self.raw, cols, rows, 0, 0) })
    }

    /// Clears the screen, scrollback, modes and selection, keeping size,
    /// options and the search query.
    pub fn reset(&mut self) {
        self.selection().clear();
        // SAFETY: the handle is live.
        unsafe { ffi::ghostty_terminal_reset(self.raw) };
    }

    pub fn set_palette(&mut self, palette: &Palette) -> Result<(), Error> {
        let mut colors = default_colors();
        for (slot, color) in colors.iter_mut().zip(palette.ansi) {
            *slot = color.into();
        }
        self.set(TerminalOption::COLOR_PALETTE, &colors)?;
        for (option, color) in [
            (TerminalOption::COLOR_FOREGROUND, palette.foreground),
            (TerminalOption::COLOR_BACKGROUND, palette.background),
            (TerminalOption::COLOR_CURSOR, palette.cursor),
        ] {
            self.set(option, &ffi::GhosttyColorRgb::from(color))?;
        }
        Ok(())
    }

    fn set_default_cursor(&mut self, style: CursorStyle, blink: bool) -> Result<(), Error> {
        self.set(TerminalOption::DEFAULT_CURSOR_STYLE, &style.raw())?;
        self.set(TerminalOption::DEFAULT_CURSOR_BLINK, &blink)?;
        // The defaults take effect when a program asks for them (DECSCUSR 0).
        self.write(b"\x1b[0 q");
        Ok(())
    }

    /// Snapshots the viewport for painting. During a render hold this is the
    /// screen as it was when the hold began. Changes stay marked dirty until a
    /// frame clears them, however many frames are taken in between.
    pub fn frame(&mut self) -> Result<Frame<'_>, Error> {
        if self.render_hold().is_some() {
            return Ok(self.render.captured());
        }
        // SAFETY: the terminal is live and exclusively borrowed.
        unsafe { self.render.update(self.raw) }
    }

    /// The hold the program has on painting while it draws a frame
    /// (synchronized output, DEC mode 2026). Each hold has its own number.
    ///
    /// Nothing here has a clock, so the caller releases a hold that lasts too
    /// long. [`Terminal::resize`] and [`Terminal::reset`] end one too.
    pub fn render_hold(&self) -> Option<u64> {
        // SAFETY: the library writes it only while `self` is borrowed mutably.
        let hold = unsafe { &*self.hold };
        hold.active.then_some(hold.count)
    }

    /// Ends the hold numbered `number`, if it is still the one in progress.
    pub fn release_render_hold(&mut self, number: u64) {
        if self.render_hold() != Some(number) {
            return;
        }
        let off = ffi::GhosttyTerminalModeConfig {
            mode: ffi::GHOSTTY_MODE_SYNCHRONIZED_OUTPUT,
            value: false,
        };
        self.set(TerminalOption::MODE, &off)
            .expect("turning synchronized output off");
        // Changing a mode from here does not report it.
        // SAFETY: the library is not running.
        unsafe { (*self.hold).active = false };
    }

    /// Finding text on the screen and in the scrollback.
    pub fn search(&mut self) -> Search<'_> {
        Search { terminal: self }
    }

    /// Selecting text with the pointer and reading it back.
    pub fn selection(&mut self) -> Selection<'_> {
        Selection { terminal: self }
    }

    pub(crate) fn raw(&self) -> ffi::GhosttyTerminal {
        self.raw
    }

    pub(crate) fn selected(&self) -> Option<ffi::GhosttySelection> {
        let mut selection = ffi::GhosttySelection::default();
        present(self.get_into(TerminalData::SELECTION, &mut selection)).then_some(selection)
    }

    /// `selection` must come from the terminal as it is now. `None` clears it.
    pub(crate) fn select(&mut self, selection: Option<&ffi::GhosttySelection>) {
        let option = TerminalOption::SELECTION;
        match selection {
            Some(selection) => self.set(option, selection),
            None => self.unset(option),
        }
        .expect("setting the selection");
    }

    pub fn cols(&self) -> u16 {
        self.get(TerminalData::COLS)
    }

    pub fn rows(&self) -> u16 {
        self.get(TerminalData::ROWS)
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
        let screen: ffi::GhosttyTerminalScreen = self.get(TerminalData::ACTIVE_SCREEN);
        InputModes {
            bracketed_paste: self.mode(ffi::GHOSTTY_MODE_BRACKETED_PASTE),
            focus_reporting: self.mode(ffi::GHOSTTY_MODE_FOCUS_EVENT),
            mouse_tracking: self
                .first_enabled(&mouse_tracking)
                .unwrap_or(MouseTracking::None),
            mouse_format: self.first_enabled(&formats).unwrap_or(MouseFormat::X10),
            alternate_screen: screen == ffi::GHOSTTY_TERMINAL_SCREEN_ALTERNATE,
            alternate_scroll: self.mode(ffi::GHOSTTY_MODE_MOUSE_ALTERNATE_SCROLL),
            kitty_keyboard_flags: self.get(TerminalData::KITTY_KEYBOARD_FLAGS),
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
        self.get(TerminalData::VIEWPORT_ACTIVE)
    }

    pub fn scrollbar(&self) -> Scrollbar {
        let scrollbar: ffi::GhosttyTerminalScrollbar = self.get(TerminalData::SCROLLBAR);
        Scrollbar {
            total: scrollbar.total,
            offset: scrollbar.offset,
            visible: scrollbar.len,
        }
    }

    /// The title the program set, or an empty string.
    pub fn title(&self) -> String {
        String::from_utf8_lossy(&self.string(TerminalData::TITLE)).into_owned()
    }

    /// The directory the shell last reported (OSC 7), with the host it named.
    pub fn working_directory(&self) -> Option<WorkingDirectory> {
        working_directory::decode(&self.string(TerminalData::PWD))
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
        self.read(TerminalData::MODE, &mut config);
        config.value
    }

    fn watch_render_holds(&mut self) -> Result<(), Error> {
        let callback: unsafe extern "C" fn(ffi::GhosttyTerminal, *mut c_void, bool) =
            on_render_hold;
        // Pointer options take the pointer itself, not a pointer to it.
        for (option, value) in [
            (
                ffi::GHOSTTY_TERMINAL_OPT_USERDATA,
                self.hold.cast_const().cast(),
            ),
            (
                ffi::GHOSTTY_TERMINAL_OPT_RENDER_HOLD,
                callback as *const c_void,
            ),
        ] {
            // SAFETY: both pointers stay valid as long as the terminal.
            check(unsafe { ffi::ghostty_terminal_set(self.raw, option, value) })?;
        }
        Ok(())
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

    fn set<T>(&mut self, option: TerminalOption<T>, value: &T) -> Result<(), Error> {
        let value = ptr::from_ref(value).cast::<c_void>();
        // SAFETY: the selector fixes `T`, and the library copies the value.
        check(unsafe { ffi::ghostty_terminal_set(self.raw, option.raw(), value) })
    }

    fn unset<T>(&mut self, option: TerminalOption<T>) -> Result<(), Error> {
        // SAFETY: NULL clears an option.
        check(unsafe { ffi::ghostty_terminal_set(self.raw, option.raw(), ptr::null()) })
    }

    fn read<T>(&self, data: TerminalData<T>, out: &mut T) {
        expect(self.get_into(data, out));
    }

    fn get_into<T>(&self, data: TerminalData<T>, out: &mut T) -> ffi::GhosttyResult {
        let out = ptr::from_mut(out).cast();
        // SAFETY: the selector fixes `T`.
        unsafe { ffi::ghostty_terminal_get(self.raw, data.raw(), out) }
    }

    fn get<T: Default>(&self, data: TerminalData<T>) -> T {
        let mut value = T::default();
        self.read(data, &mut value);
        value
    }

    fn string(&self, data: TerminalData<ffi::GhosttyString>) -> Vec<u8> {
        let mut string = ffi::GhosttyString {
            ptr: ptr::null(),
            len: 0,
        };
        self.read(data, &mut string);
        if string.len == 0 {
            return Vec::new();
        }
        // SAFETY: borrowed until the next mutation, and copied right here.
        unsafe { std::slice::from_raw_parts(string.ptr, string.len) }.to_vec()
    }
}

impl Drop for Terminal {
    fn drop(&mut self) {
        // SAFETY: the handle is live, and freeing it ends the only other use of
        // `hold`, which came from `Box::into_raw`.
        unsafe {
            ffi::ghostty_terminal_free(self.raw);
            drop(Box::from_raw(self.hold));
        }
    }
}
