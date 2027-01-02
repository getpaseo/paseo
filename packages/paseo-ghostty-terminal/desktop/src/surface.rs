//! The GPUI view of one session: when to repaint it, and what happens to it. The
//! painter decides how it looks.

mod ime;
mod link;

use std::cell::Cell;
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;

use gpui::{
    canvas, div, size, App, Bounds, Context, DispatchPhase, Entity, EventEmitter, FocusHandle,
    Hitbox, HitboxBehavior, InteractiveElement, IntoElement, Keystroke, Modifiers, MouseDownEvent,
    MouseExitEvent, MouseMoveEvent, MouseUpEvent, ParentElement, Pixels, Point, Render,
    ScrollEvent, Styled, Subscription, Task, Window,
};
use paseo_ghostty_vt::{CursorPosition, MouseButton};

use crate::input::{Action, Mouse, Wheel};
use crate::painter::{cursor_mark, FontSpec, Painter, Prepared};
use crate::session::{HoldId, SessionRegistry, TerminalSession, Viewer};
use ime::Ime;
pub use ime::TextInput;
use link::{ActiveLink, LinkHover};
pub use link::{HoveredLine, LineLink};

/// The shortest time between two repaints of a view, however fast output arrives.
pub const WAKE_INTERVAL: Duration = Duration::from_millis(4);
/// How long a program's unfinished frame (DEC 2026) is held back, so that one
/// that crashed mid-frame cannot freeze the view.
pub const SYNC_TIMEOUT: Duration = Duration::from_secs(1);
/// How long the cursor stays on, and then off.
pub const BLINK_INTERVAL: Duration = Duration::from_millis(600);
/// How often a drag past the top or bottom scrolls another row.
pub const AUTOSCROLL_INTERVAL: Duration = Duration::from_millis(50);

#[derive(Clone, Debug)]
pub enum SurfaceEvent {
    /// Whether the terminal now has the keyboard: its node has focus in the
    /// active window.
    Focused(bool),
    Wheel(Wheel),
    Mouse(Mouse),
    /// Whether the frame last painted has anything selected.
    Selection(bool),
    /// Typed by the platform's input method.
    Text {
        text: String,
        /// The press it may have been typed for.
        key: Option<Keystroke>,
    },
    /// The pointer came to a line it has not told of before.
    LinkLine(HoveredLine),
    /// The left button went down and came up on one link.
    LinkClick {
        line: i32,
        offset: i32,
        modifiers: Modifiers,
    },
}

pub struct TerminalSurface {
    viewer: Viewer,
    presented: bool,
    painter: Painter,
    /// The last frame laid out, painted again while the view is hidden.
    frame: Option<Prepared>,
    /// Where the grid was last painted.
    bounds: Rc<Cell<Bounds<Pixels>>>,
    /// The timeout on the unfinished frame the view is waiting for.
    hold: Option<Hold>,
    blink: Blink,
    focus: Option<Focus>,
    /// The last [`SurfaceEvent::Focused`] sent.
    focused: bool,
    /// The mouse button that went down on the grid and has not come up.
    pressed: Option<Pressed>,
    /// The last [`SurfaceEvent::Selection`] sent.
    has_selection: bool,
    /// Where the pointer is while it is over the grid.
    pointer: Option<Point<Pixels>>,
    links: LinkHover,
    ime: Ime,
    /// The cell the platform was last told an input method types into.
    anchor: Rc<Cell<Option<Bounds<Pixels>>>>,
    _wakeups: Task<()>,
}

struct Pressed {
    button: MouseButton,
    /// Where the pointer last was.
    at: Point<Pixels>,
    modifiers: Modifiers,
    /// The link the left button went down on, as `(line, offset)`.
    link: Option<(i32, i32)>,
    /// Where the first move with no button found the pointer since the press.
    unheld_at: Option<Point<Pixels>>,
    /// Runs while the left button is down.
    _autoscroll: Option<Task<()>>,
}

struct Hold {
    id: HoldId,
    _timeout: Task<()>,
}

struct Blink {
    on: bool,
    /// Where the cursor was when this blink started.
    at: Option<CursorPosition>,
    /// Runs only while there is a blinking cursor to see.
    timer: Option<Task<()>>,
}

struct Focus {
    handle: FocusHandle,
    _changes: [Subscription; 4],
}

impl EventEmitter<SurfaceEvent> for TerminalSurface {}

impl TerminalSurface {
    pub fn new(
        registry: &Arc<SessionRegistry>,
        session_id: &str,
        presented: bool,
        cx: &mut Context<Self>,
    ) -> Self {
        let (viewer, wakeups) = registry.attach(session_id, presented);
        let task = cx.spawn(async move |surface, cx| {
            while wakeups.recv().await.is_ok() {
                cx.background_executor().timer(WAKE_INTERVAL).await;
                // The repaint below covers anything that arrived meanwhile.
                let _ = wakeups.try_recv();
                if surface.update(cx, TerminalSurface::wake).is_err() {
                    break;
                }
            }
        });
        TerminalSurface {
            viewer,
            presented,
            painter: Painter::default(),
            frame: None,
            bounds: Rc::default(),
            hold: None,
            blink: Blink {
                on: true,
                at: None,
                timer: None,
            },
            focus: None,
            focused: false,
            pressed: None,
            has_selection: false,
            pointer: None,
            links: LinkHover::default(),
            ime: Ime::default(),
            anchor: Rc::default(),
            _wakeups: task,
        }
    }

    pub fn session_id(&self) -> &str {
        self.viewer.session_id()
    }

    pub fn session(&self) -> &Arc<TerminalSession> {
        self.viewer.session()
    }

    /// The size of a cell of the grid last painted.
    #[cfg(test)]
    pub fn cell(&self) -> gpui::Size<Pixels> {
        let metrics = self.frame.as_ref().expect("a painted frame").metrics();
        size(metrics.cell_width, metrics.line_height)
    }

    /// The text an input method is composing here.
    pub fn composing(&self) -> Option<&str> {
        self.ime.composing()
    }

    pub fn set_presented(&mut self, presented: bool) {
        self.presented = presented;
        self.viewer.set_presented(presented);
        if !presented {
            self.ime.cancel();
            self.blink.stop();
            self.hold = None;
            self.pointer = None;
            self.links.leave();
            // A hidden view hears no release. The button stays held until the
            // pointer comes back without it, but nothing scrolls meanwhile.
            if let Some(pressed) = &mut self.pressed {
                pressed._autoscroll = None;
            }
        }
    }

    pub fn set_font(&mut self, font: FontSpec, cx: &mut Context<Self>) {
        if self.painter.set_font(font) {
            cx.notify();
        }
    }

    /// The columns and rows that fit whole in `bounds`, or `None` if not one
    /// cell does.
    pub fn grid(&mut self, bounds: Bounds<Pixels>, window: &Window) -> Option<(u16, u16)> {
        let (cols, rows) = self.painter.metrics(window).whole_cells(bounds.size);
        (cols > 0 && rows > 0).then_some((cols, rows))
    }

    /// Follows `handle`: the terminal has the keyboard while it does.
    pub fn track_focus(
        &mut self,
        handle: &FocusHandle,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self
            .focus
            .as_ref()
            .is_some_and(|focus| focus.handle == *handle)
        {
            return;
        }
        let surface = cx.weak_entity();
        let focused = handle.clone();
        let presses = cx.intercept_keystrokes(move |event, window, cx| {
            if focused.is_focused(window) {
                // Gone with the view, which is about to drop this too.
                let _ = surface.update(cx, |surface, _| surface.ime.pressed(&event.keystroke));
            }
        });
        let changes = [
            cx.on_focus(handle, window, Self::focus_changed),
            cx.on_blur(handle, window, Self::focus_changed),
            cx.observe_window_activation(window, Self::focus_changed),
            presses,
        ];
        self.focus = Some(Focus {
            handle: handle.clone(),
            _changes: changes,
        });
        // This is called while painting, when a view cannot mark itself dirty.
        // The handle may already have focus, which no subscription will report.
        cx.defer_in(window, Self::focus_changed);
    }

    fn has_keyboard(&self, window: &Window) -> bool {
        window.is_window_active()
            && self
                .focus
                .as_ref()
                .is_some_and(|focus| focus.handle.is_focused(window))
    }

    fn focus_changed(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let focused = self.has_keyboard(window);
        if focused != self.focused {
            self.focused = focused;
            cx.emit(SurfaceEvent::Focused(focused));
        }
        if !focused {
            self.ime.cancel();
        }
        cx.notify();
    }

    /// A window position as the grid has it, and the cells it is measured in.
    /// `None` before there is a grid.
    fn mouse(
        &self,
        action: Action,
        position: Point<Pixels>,
        modifiers: Modifiers,
        window: &Window,
    ) -> Option<Mouse> {
        let metrics = self.frame.as_ref()?.metrics();
        let origin = self.bounds.get().origin;
        Some(Mouse {
            action,
            modifiers,
            position: Point {
                x: position.x - origin.x,
                y: position.y - origin.y,
            },
            cell: size(metrics.cell_width, metrics.line_height),
            scale: window.scale_factor(),
        })
    }

    /// The `(column, row)` of the grid at a window position, which may be past
    /// the last of either.
    fn cell_at(&self, position: Point<Pixels>) -> Option<(u16, u16)> {
        let metrics = self.frame.as_ref()?.metrics();
        let origin = self.bounds.get().origin;
        let column = (position.x - origin.x) / metrics.cell_width;
        let row = (position.y - origin.y) / metrics.line_height;
        (column >= 0. && row >= 0.).then_some((column as u16, row as u16))
    }

    fn active_link(&self) -> Option<ActiveLink> {
        self.links.active(self.frame.as_ref()?.lines())
    }

    /// Looks for a link where the pointer is, after it or the screen changed.
    fn follow_link(&mut self, cx: &mut Context<Self>) {
        let cell = self.pointer.and_then(|position| self.cell_at(position));
        let (Some(cell), Some(frame)) = (cell, &self.frame) else {
            self.links.leave();
            return;
        };
        let session = self.viewer.session();
        let hovered = self.links.follow(cell, frame.screen(), |column, row| {
            session.painted_line(column, row)
        });
        if let Some(line) = hovered {
            cx.emit(SurfaceEvent::LinkLine(line));
        }
    }

    fn point_at(&mut self, pointer: Option<Point<Pixels>>, cx: &mut Context<Self>) {
        let before = self.active_link();
        self.pointer = pointer;
        self.follow_link(cx);
        if self.active_link() != before {
            cx.notify();
        }
    }

    /// The links of hovered line `line`, as pairs of UTF-16 offsets.
    pub fn set_links(&mut self, line: i32, spans: &[i32], cx: &mut Context<Self>) {
        self.links.set(line, spans);
        cx.notify();
    }

    fn scrolled(&mut self, event: &ScrollEvent, window: &mut Window, cx: &mut Context<Self>) {
        let Some(Mouse {
            position,
            cell,
            scale,
            ..
        }) = self.mouse(Action::Move, event.position, event.modifiers, window)
        else {
            return;
        };
        cx.emit(SurfaceEvent::Wheel(Wheel {
            delta: event.delta,
            modifiers: event.modifiers,
            position,
            cell,
            scale,
        }));
        // Nothing around the terminal scrolls with it.
        cx.stop_propagation();
    }

    fn mouse_down(&mut self, event: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let Some(button) = button(event.button) else {
            return;
        };
        let action = Action::Down {
            button,
            clicks: event.click_count,
        };
        let Some(mouse) = self.mouse(action, event.position, event.modifiers, window) else {
            return;
        };
        // One button is followed at a time, so another press ends this one.
        if let Some(held) = &self.pressed {
            let (at, modifiers) = (held.at, held.modifiers);
            self.release(at, modifiers, window, cx);
        }
        // Core focuses the node for a left press only.
        if let Some(focus) = &self.focus {
            window.focus(&focus.handle, cx);
        }
        let autoscroll = (button == MouseButton::Left).then(|| Self::autoscroll(window, cx));
        self.point_at(Some(event.position), cx);
        let link = self
            .active_link()
            .filter(|_| button == MouseButton::Left)
            .map(|link| (link.line, link.offset));
        self.pressed = Some(Pressed {
            button,
            at: event.position,
            modifiers: event.modifiers,
            link,
            unheld_at: None,
            _autoscroll: autoscroll,
        });
        cx.emit(SurfaceEvent::Mouse(mouse));
    }

    /// `over` says whether the pointer is over the grid and nothing covers it.
    fn mouse_moved(
        &mut self,
        event: &MouseMoveEvent,
        over: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.point_at(over.then_some(event.position), cx);
        let left_cell = self
            .pressed
            .as_ref()
            .is_some_and(|held| self.cell_at(held.at) != self.cell_at(event.position));
        match &mut self.pressed {
            // The release went to another window or a menu, unless this is the
            // renderer: after a layout it replays where it last saw the pointer
            // with no button, which stays put while one is held. Only a pointer
            // that moves on from there has let go.
            Some(pressed) if event.pressed_button.is_none() => {
                if *pressed.unheld_at.get_or_insert(event.position) == event.position {
                    return;
                }
                self.release(event.position, event.modifiers, window, cx);
            }
            Some(pressed) => {
                // Now it is a drag, which opens nothing.
                if left_cell {
                    pressed.link = None;
                }
                pressed.at = event.position;
                pressed.modifiers = event.modifiers;
            }
            None if !over => return,
            None => {}
        }
        if let Some(mouse) = self.mouse(Action::Move, event.position, event.modifiers, window) {
            cx.emit(SurfaceEvent::Mouse(mouse));
        }
    }

    fn mouse_up(&mut self, event: &MouseUpEvent, window: &mut Window, cx: &mut Context<Self>) {
        let Some(pressed) = &self.pressed else {
            return;
        };
        if Some(pressed.button) != button(event.button) {
            return;
        }
        let link = pressed.link;
        // Told of after the release, so that what it selected is in place.
        self.release(event.position, event.modifiers, window, cx);
        self.point_at(Some(event.position), cx);
        let released_on = self.active_link().map(|link| (link.line, link.offset));
        if let Some((line, offset)) = link.filter(|_| link == released_on) {
            cx.emit(SurfaceEvent::LinkClick {
                line,
                offset,
                modifiers: event.modifiers,
            });
        }
    }

    fn release(
        &mut self,
        position: Point<Pixels>,
        modifiers: Modifiers,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(Pressed { button, .. }) = self.pressed.take() else {
            return;
        };
        if let Some(mouse) = self.mouse(Action::Up { button }, position, modifiers, window) {
            cx.emit(SurfaceEvent::Mouse(mouse));
        }
    }

    fn autoscroll(window: &mut Window, cx: &mut Context<Self>) -> Task<()> {
        cx.spawn_in(window, async move |surface, cx| loop {
            cx.background_executor().timer(AUTOSCROLL_INTERVAL).await;
            let ticked = surface.update_in(cx, |surface, window, cx| {
                let Some(pressed) = &surface.pressed else {
                    return;
                };
                let (at, modifiers) = (pressed.at, pressed.modifiers);
                if let Some(mouse) = surface.mouse(Action::Autoscroll, at, modifiers, window) {
                    cx.emit(SurfaceEvent::Mouse(mouse));
                }
            });
            if ticked.is_err() {
                break;
            }
        })
    }

    fn wake(&mut self, cx: &mut Context<Self>) {
        if !self.viewer.claim_repaint() {
            return;
        }
        let held = self.viewer.render_hold();
        // Nothing new can show while the same hold lasts.
        if held.is_some() && held == self.hold.as_ref().map(|hold| hold.id) {
            return;
        }
        self.hold = held.map(|id| Hold::time(id, cx));
        cx.notify();
    }
}

fn button(button: gpui::MouseButton) -> Option<MouseButton> {
    match button {
        gpui::MouseButton::Left => Some(MouseButton::Left),
        gpui::MouseButton::Middle => Some(MouseButton::Middle),
        gpui::MouseButton::Right => Some(MouseButton::Right),
        gpui::MouseButton::Navigate(_) => None,
    }
}

/// Follows a drag and its release wherever the pointer goes in the window, the
/// pointer's motion while it is over the grid, and its leaving the window.
/// Called while painting, for one frame.
fn follow_pointer(surface: Entity<TerminalSurface>, hitbox: Hitbox, window: &mut Window) {
    let moved = surface.clone();
    window.on_mouse_event(move |event: &MouseMoveEvent, phase, window, cx: &mut App| {
        if phase == DispatchPhase::Capture {
            let over = hitbox.is_hovered(window);
            moved.update(cx, |surface, cx| {
                surface.mouse_moved(event, over, window, cx);
            });
        }
    });
    let left = surface.clone();
    window.on_mouse_event(move |_: &MouseExitEvent, phase, _, cx: &mut App| {
        if phase == DispatchPhase::Capture {
            left.update(cx, |surface, cx| surface.point_at(None, cx));
        }
    });
    window.on_mouse_event(move |event: &MouseUpEvent, phase, window, cx: &mut App| {
        if phase == DispatchPhase::Capture {
            surface.update(cx, |surface, cx| surface.mouse_up(event, window, cx));
        }
    });
}

impl Hold {
    /// Releases hold `id` after [`SYNC_TIMEOUT`], unless dropped first.
    fn time(id: HoldId, cx: &mut Context<TerminalSurface>) -> Hold {
        let timeout = cx.spawn(async move |surface, cx| {
            cx.background_executor().timer(SYNC_TIMEOUT).await;
            let _ = surface.update(cx, |surface, _| {
                surface.viewer.release_render_hold(id);
            });
        });
        Hold {
            id,
            _timeout: timeout,
        }
    }
}

impl Blink {
    fn stop(&mut self) {
        self.on = true;
        self.timer = None;
    }

    /// Blinks the cursor at `at`, showing it first whenever it moves.
    fn run(&mut self, at: Option<CursorPosition>, cx: &mut Context<TerminalSurface>) {
        if self.timer.is_some() && self.at == at {
            return;
        }
        self.at = at;
        self.on = true;
        self.timer = Some(cx.spawn(async move |surface, cx| loop {
            cx.background_executor().timer(BLINK_INTERVAL).await;
            let toggled = surface.update(cx, |surface, cx| {
                surface.blink.on = !surface.blink.on;
                cx.notify();
            });
            if toggled.is_err() {
                break;
            }
        }));
    }
}

#[cfg(test)]
thread_local! {
    static LAST_CURSOR_STYLE: Cell<Option<gpui::CursorStyle>> = const { Cell::new(None) };
}

fn pointer_cursor_style(has_link: bool) -> gpui::CursorStyle {
    if has_link {
        gpui::CursorStyle::PointingHand
    } else {
        gpui::CursorStyle::IBeam
    }
}

fn set_cursor_style(style: gpui::CursorStyle, hitbox: &Hitbox, window: &mut Window) {
    #[cfg(test)]
    LAST_CURSOR_STYLE.with(|slot| slot.set(Some(style)));
    window.set_cursor_style(style, hitbox);
}

impl Render for TerminalSurface {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if self.presented {
            self.frame = self
                .viewer
                .screen()
                .map(|screen| self.painter.prepare(&screen, window));
        }
        let has_selection = self.frame.as_ref().is_some_and(Prepared::has_selection);
        if std::mem::replace(&mut self.has_selection, has_selection) != has_selection {
            cx.emit(SurfaceEvent::Selection(has_selection));
        }
        self.ime.cancel_if_erased(self.viewer.session().erased());
        if self.presented {
            self.follow_link(cx);
        }
        let link = self.active_link();
        let surface = div()
            .size_full()
            .on_scroll(cx.listener(Self::scrolled))
            .on_any_mouse_down(cx.listener(Self::mouse_down));
        let Some(frame) = self.frame.clone() else {
            self.ime.cancel();
            self.blink.stop();
            return surface;
        };

        let cursor = frame.cursor();
        let has_keyboard = self.has_keyboard(window);
        let mark = cursor_mark(&cursor, has_keyboard);
        if self.presented && mark.is_some_and(|mark| mark.blinks) {
            self.blink.run(cursor.position, cx);
        } else {
            self.blink.stop();
        }
        let composing = self.ime.composing().map(str::to_owned);
        // What is being composed stands where the cursor would.
        let mark = mark.filter(|mark| composing.is_none() && (!mark.blinks || self.blink.on));
        let anchor = self.anchor.clone();
        let bounds = self.bounds.clone();
        let surface_entity = cx.entity();

        surface.child(
            canvas(
                |bounds, window, _| window.insert_hitbox(bounds, HitboxBehavior::Normal),
                move |painted, hitbox, window, cx| {
                    bounds.set(painted);
                    let underlined = link.as_ref().map_or(&[][..], |link| &link.cells);
                    frame.paint(painted, underlined, mark, window, cx);
                    set_cursor_style(pointer_cursor_style(link.is_some()), &hitbox, window);
                    let text = composing.as_deref().unwrap_or_default();
                    let preedit = frame.preedit(text, painted, window);
                    preedit.paint(window, cx);
                    let cell = has_keyboard.then(|| preedit.cell_at(0));
                    if anchor.replace(cell) != cell && cell.is_some() {
                        window.invalidate_character_coordinates();
                    }
                    follow_pointer(surface_entity, hitbox, window);
                },
            )
            .size_full(),
        )
    }
}

#[cfg(test)]
mod tests;
