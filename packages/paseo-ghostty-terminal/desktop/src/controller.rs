//! Carries one node's keyboard, clipboard, wheel and focus to its session, and
//! says what to tell JS.

use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::sync::Arc;

use gpui::{
    App, Bounds, ClipboardItem, Entity, FocusHandle, KeyDownEvent, KeyUpEvent, Keystroke,
    Modifiers, Pixels, WeakEntity, Window,
};
use react_native_gpui::extensions::input::EditCommand;
use react_native_gpui::extensions::InteractiveComponent;

use crate::input::{AppShortcut, Intent, Platform, TerminalInput, INTERRUPT};
use crate::session::TerminalSession;
pub use crate::surface::LineLink;
use crate::surface::{SurfaceEvent, TerminalSurface, TextInput};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Output {
    /// For the program.
    Input(String),
    /// The grid that fits the node, when it changes.
    Resize { cols: u16, rows: u16 },
    /// Whether anything is selected, when that changes.
    Selection(bool),
    /// The pointer is over a line it has not told of before.
    LinkLine {
        line: i32,
        text: String,
        /// The OSC 8 links in `text`.
        hyperlinks: Vec<LineLink>,
    },
    /// A link was clicked.
    LinkActivate {
        line: i32,
        offset: i32,
        /// Open it beside what is shown.
        side: bool,
    },
}

pub type Emit = Rc<dyn Fn(Output)>;

/// What the context menu offers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MenuCommand {
    Copy,
    Paste,
    SelectAll,
}

impl MenuCommand {
    /// The Edit menu's command that does the same.
    pub fn edit(self) -> EditCommand {
        match self {
            MenuCommand::Copy => EditCommand::Copy,
            MenuCommand::Paste => EditCommand::Paste,
            MenuCommand::SelectAll => EditCommand::SelectAll,
        }
    }
}

pub struct Controller {
    emit: Emit,
    input: RefCell<TerminalInput>,
    target: RefCell<Option<Target>>,
    /// The node's, known once it has painted.
    focus: RefCell<Option<FocusHandle>>,
    /// JS asked for focus before there was a node to give it to.
    focus_requested: Cell<bool>,
    grid: Cell<Option<(u16, u16)>>,
    /// The last [`Output::Selection`].
    selected: Cell<bool>,
}

struct Target {
    surface: WeakEntity<TerminalSurface>,
    session: Arc<TerminalSession>,
}

impl Controller {
    pub fn new(platform: Platform, emit: Emit) -> Controller {
        Controller {
            emit,
            input: RefCell::new(TerminalInput::new(platform)),
            target: RefCell::default(),
            focus: RefCell::default(),
            focus_requested: Cell::new(false),
            grid: Cell::new(None),
            selected: Cell::new(false),
        }
    }

    /// Serves `surface` from now on.
    pub fn attach(&self, surface: &Entity<TerminalSurface>, cx: &App) {
        self.target.replace(Some(Target {
            surface: surface.downgrade(),
            session: surface.read(cx).session().clone(),
        }));
        // The new session has not heard what fits.
        self.grid.set(None);
        self.report_selection(false);
    }

    pub fn set_shortcuts(&self, shortcuts: Vec<AppShortcut>) {
        self.input.borrow_mut().set_shortcuts(shortcuts);
    }

    fn report_selection(&self, selected: bool) {
        if self.selected.replace(selected) != selected {
            (self.emit)(Output::Selection(selected));
        }
    }

    pub fn surface_event(&self, event: &SurfaceEvent) {
        let Some(session) = self.session() else {
            return;
        };
        match event {
            SurfaceEvent::Focused(focused) => {
                if !focused {
                    // Their releases go elsewhere.
                    self.input.borrow_mut().forget_held();
                }
                let report = session.read(|terminal| terminal.encode_focus(*focused));
                self.send(report.unwrap_or_default());
            }
            SurfaceEvent::Wheel(wheel) => {
                let bytes = self.input.borrow_mut().wheel(&session, wheel);
                self.send(bytes);
            }
            SurfaceEvent::Mouse(mouse) => {
                let bytes = self.input.borrow_mut().mouse(&session, mouse);
                self.send(bytes);
            }
            SurfaceEvent::Selection(selected) => self.report_selection(*selected),
            SurfaceEvent::Text { text, key } => {
                let bytes = session.read(|terminal| {
                    let mut input = self.input.borrow_mut();
                    input.committed(terminal, text, key.as_ref())
                });
                self.type_bytes(&session, bytes.unwrap_or_default());
            }
            SurfaceEvent::LinkLine(line) => (self.emit)(Output::LinkLine {
                line: line.id,
                text: line.text.clone(),
                hyperlinks: line.hyperlinks.clone(),
            }),
            SurfaceEvent::LinkClick {
                line,
                offset,
                modifiers,
            } => {
                let side = self.input.borrow().opens_link(*modifiers);
                // A press that selected something was not for the link.
                if let Some(side) = side.filter(|_| session.selected_text().is_none()) {
                    (self.emit)(Output::LinkActivate {
                        line: *line,
                        offset: *offset,
                        side,
                    });
                }
            }
        }
    }

    pub fn focus(&self, window: &mut Window, cx: &mut App) {
        match &*self.focus.borrow() {
            Some(focus) => window.focus(focus, cx),
            None => self.focus_requested.set(true),
        }
    }

    pub fn blur(&self, window: &mut Window, cx: &mut App) {
        self.focus_requested.set(false);
        let focused = self.focus.borrow().as_ref().map(|f| f.is_focused(window));
        if focused == Some(true) {
            window.blur(cx);
        }
    }

    /// Sends `text` to the program as pasted.
    pub fn paste(&self, text: &str) {
        let Some(session) = self.session() else {
            return;
        };
        if text.is_empty() {
            return;
        }
        if let Some(bytes) = session.read(|terminal| terminal.encode_paste(text)) {
            self.type_bytes(&session, bytes);
        }
    }

    /// Carries out a command of the Edit menu or the context menu. Returns
    /// whether it did anything.
    pub fn run(&self, command: EditCommand, cx: &mut App) -> bool {
        match command {
            EditCommand::Paste => {
                self.paste_clipboard(cx);
                true
            }
            EditCommand::Copy => self.copy_selection(cx),
            // A terminal cannot remove text, so cutting only copies.
            EditCommand::Cut => {
                self.copy_selection(cx);
                true
            }
            EditCommand::SelectAll => {
                self.select_all();
                true
            }
            _ => false,
        }
    }

    /// The commands a context menu opened with `modifiers` offers, and whether
    /// each can be chosen now. `None` when the press belonged to a program that
    /// tracks the mouse.
    pub fn menu(&self, modifiers: Modifiers) -> Option<[(MenuCommand, bool); 3]> {
        let session = self.session()?;
        let input = self.input.borrow();
        if session.read(|terminal| input.program_has_mouse(terminal, modifiers))? {
            return None;
        }
        Some([
            (MenuCommand::Copy, session.selected_text().is_some()),
            (MenuCommand::Paste, true),
            (MenuCommand::SelectAll, true),
        ])
    }

    /// The links of hovered line `line`, as pairs of UTF-16 offsets.
    pub fn set_links(&self, line: i32, spans: &[i32], cx: &mut App) {
        if let Some(surface) = self.surface() {
            surface.update(cx, |surface, cx| surface.set_links(line, spans, cx));
        }
    }

    pub fn select_all(&self) {
        if let Some(session) = self.session() {
            session.select(|selection| selection.select_all());
        }
    }

    pub fn paste_clipboard(&self, cx: &App) {
        if let Some(text) = cx.read_from_clipboard().and_then(|item| item.text()) {
            self.paste(&text);
        }
    }

    /// Returns whether there was a selection to copy.
    pub fn copy_selection(&self, cx: &App) -> bool {
        let text = self.session().and_then(|session| session.selected_text());
        let Some(text) = text else {
            return false;
        };
        cx.write_to_clipboard(ClipboardItem::new_string(text));
        true
    }

    fn key_down(&self, keystroke: &Keystroke, repeat: bool, cx: &App) {
        let Some(intent) = self.input.borrow().intent(keystroke) else {
            return;
        };
        let Some(session) = self.session() else {
            return;
        };
        match intent {
            Intent::Paste => self.paste_clipboard(cx),
            Intent::Copy => {
                self.copy_selection(cx);
            }
            Intent::CopyOrInterrupt => {
                if !self.copy_selection(cx) {
                    self.type_bytes(&session, INTERRUPT.to_vec());
                }
            }
            Intent::Send(bytes) => self.type_bytes(&session, bytes.to_vec()),
            Intent::Encode => {
                let bytes = session
                    .read(|terminal| self.input.borrow_mut().press(terminal, keystroke, repeat));
                self.type_bytes(&session, bytes.unwrap_or_default());
            }
        }
    }

    /// Returns whether the release was the program's.
    fn key_up(&self, keystroke: &Keystroke) -> bool {
        let Some(session) = self.session() else {
            return false;
        };
        let release = session
            .read(|terminal| self.input.borrow_mut().release(terminal, keystroke))
            .flatten();
        match release {
            Some(bytes) => {
                self.send(bytes);
                true
            }
            None => false,
        }
    }

    /// Sends what the user typed, returning to where its output will appear and
    /// dropping the selection, so that Ctrl+C interrupts again.
    fn type_bytes(&self, session: &TerminalSession, bytes: Vec<u8>) {
        if !bytes.is_empty() {
            session.scroll_to_bottom();
            session.clear_selection();
        }
        self.send(bytes);
    }

    fn send(&self, bytes: Vec<u8>) {
        if bytes.is_empty() {
            return;
        }
        // Input is a string all the way to the daemon, which writes its UTF-8 to
        // the pty. A legacy (X10) mouse report past column or row 95 has a byte
        // that no string can carry, so it is dropped: moving the pointer to fit
        // would scroll whatever is there instead. SGR reports (`?1006h`) are
        // ASCII at any position.
        if let Ok(data) = String::from_utf8(bytes) {
            (self.emit)(Output::Input(data));
        }
    }

    fn session(&self) -> Option<Arc<TerminalSession>> {
        self.target
            .borrow()
            .as_ref()
            .map(|target| target.session.clone())
    }

    fn surface(&self) -> Option<Entity<TerminalSurface>> {
        self.target.borrow().as_ref()?.surface.upgrade()
    }
}

impl InteractiveComponent for Controller {
    fn claims_keystroke(&self, keystroke: &Keystroke, cx: &App) -> bool {
        let composing = self
            .surface()
            .is_some_and(|surface| surface.read(cx).composing().is_some());
        self.input.borrow().claims(keystroke, composing)
    }

    fn takes_text(&self, _cx: &App) -> bool {
        true
    }

    fn on_key_down(&self, event: &KeyDownEvent, _window: &mut Window, cx: &mut App) {
        self.key_down(&event.keystroke, event.is_held, cx);
    }

    fn on_key_up(&self, event: &KeyUpEvent, _window: &mut Window, _cx: &mut App) -> bool {
        self.key_up(&event.keystroke)
    }

    /// The Edit menu's commands.
    fn on_edit_command(&self, command: EditCommand, _window: &mut Window, cx: &mut App) -> bool {
        self.run(command, cx)
    }

    fn handle_input(
        &self,
        bounds: Bounds<Pixels>,
        focus: &FocusHandle,
        window: &mut Window,
        cx: &mut App,
    ) {
        self.focus.replace(Some(focus.clone()));
        if self.focus_requested.take() {
            let focus = focus.clone();
            window.defer(cx, move |window, cx| window.focus(&focus, cx));
        }
        let Some(surface) = self.surface() else {
            return;
        };
        let grid = surface.update(cx, |surface, cx| {
            surface.track_focus(focus, window, cx);
            surface.grid(bounds, window)
        });
        if let Some((cols, rows)) = grid {
            if self.grid.replace(grid) != grid {
                (self.emit)(Output::Resize { cols, rows });
            }
        }
        window.handle_input(focus, TextInput::new(bounds, surface), cx);
    }
}

#[cfg(test)]
mod tests;
