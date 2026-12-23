//! The GPUI view of one session: when to repaint it, and what happens to it. The
//! painter decides how it looks.

use std::cell::Cell;
use std::ops::Range;
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;

use gpui::{
    canvas, div, size, Bounds, Context, EntityInputHandler, EventEmitter, FocusHandle,
    InteractiveElement, IntoElement, ParentElement, Pixels, Point, Render, ScrollEvent, Styled,
    Subscription, Task, UTF16Selection, Window,
};
use paseo_ghostty_vt::CursorPosition;

use crate::input::Wheel;
use crate::painter::{cursor_mark, FontSpec, Painter, Prepared};
use crate::session::{HoldId, SessionRegistry, TerminalSession, Viewer};

/// The shortest time between two repaints of a view, however fast output arrives.
pub const WAKE_INTERVAL: Duration = Duration::from_millis(4);
/// How long a program's unfinished frame (DEC 2026) is held back, so that one
/// that crashed mid-frame cannot freeze the view.
pub const SYNC_TIMEOUT: Duration = Duration::from_secs(1);
/// How long the cursor stays on, and then off.
pub const BLINK_INTERVAL: Duration = Duration::from_millis(600);

#[derive(Clone, Debug)]
pub enum SurfaceEvent {
    /// Whether the terminal now has the keyboard: its node has focus in the
    /// active window.
    Focused(bool),
    Wheel(Wheel),
    /// Typed through the platform's input method, not as a key press.
    Text(String),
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
    _wakeups: Task<()>,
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
    _changes: [Subscription; 3],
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
            _wakeups: task,
        }
    }

    pub fn session_id(&self) -> &str {
        self.viewer.session_id()
    }

    pub fn session(&self) -> &Arc<TerminalSession> {
        self.viewer.session()
    }

    pub fn set_presented(&mut self, presented: bool) {
        self.presented = presented;
        self.viewer.set_presented(presented);
        if !presented {
            self.blink.stop();
            self.hold = None;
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
        let metrics = self.painter.metrics(window);
        // A box sized to an exact number of cells must not lose one to rounding.
        let count = |length: Pixels, cell: Pixels| (length / cell + 0.001) as u16;
        let cols = count(bounds.size.width, metrics.cell_width);
        let rows = count(bounds.size.height, metrics.line_height);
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
        let changes = [
            cx.on_focus(handle, window, Self::focus_changed),
            cx.on_blur(handle, window, Self::focus_changed),
            cx.observe_window_activation(window, Self::focus_changed),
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
        cx.notify();
    }

    fn scrolled(&mut self, event: &ScrollEvent, window: &mut Window, cx: &mut Context<Self>) {
        let Some(frame) = &self.frame else {
            return;
        };
        let metrics = frame.metrics();
        let origin = self.bounds.get().origin;
        cx.emit(SurfaceEvent::Wheel(Wheel {
            delta: event.delta,
            modifiers: event.modifiers,
            position: Point {
                x: event.position.x - origin.x,
                y: event.position.y - origin.y,
            },
            cell: size(metrics.cell_width, metrics.line_height),
            scale: window.scale_factor(),
        }));
        // Nothing around the terminal scrolls with it.
        cx.stop_propagation();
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

/// The input method's view of the terminal: somewhere to type, with nothing to
/// read back. Text being composed is not shown.
impl EntityInputHandler for TerminalSurface {
    fn text_for_range(
        &mut self,
        _range: Range<usize>,
        _adjusted: &mut Option<Range<usize>>,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<String> {
        None
    }

    fn selected_text_range(
        &mut self,
        _ignore_disabled_input: bool,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<UTF16Selection> {
        Some(UTF16Selection {
            range: 0..0,
            reversed: false,
        })
    }

    fn marked_text_range(
        &self,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<Range<usize>> {
        None
    }

    fn unmark_text(&mut self, _window: &mut Window, _cx: &mut Context<Self>) {}

    fn replace_text_in_range(
        &mut self,
        _range: Option<Range<usize>>,
        text: &str,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        cx.emit(SurfaceEvent::Text(text.to_string()));
    }

    fn replace_and_mark_text_in_range(
        &mut self,
        _range: Option<Range<usize>>,
        _text: &str,
        _selected: Option<Range<usize>>,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) {
    }

    fn bounds_for_range(
        &mut self,
        _range: Range<usize>,
        _element_bounds: Bounds<Pixels>,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<Bounds<Pixels>> {
        None
    }

    fn character_index_for_point(
        &mut self,
        _point: Point<Pixels>,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<usize> {
        None
    }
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

impl Render for TerminalSurface {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if self.presented {
            self.frame = self
                .viewer
                .screen()
                .map(|screen| self.painter.prepare(&screen, window));
        }
        let surface = div().size_full().on_scroll(cx.listener(Self::scrolled));
        let Some(frame) = self.frame.clone() else {
            self.blink.stop();
            return surface;
        };

        let cursor = frame.cursor();
        let mark = cursor_mark(&cursor, self.has_keyboard(window));
        if self.presented && mark.is_some_and(|mark| mark.blinks) {
            self.blink.run(cursor.position, cx);
        } else {
            self.blink.stop();
        }
        let mark = mark.filter(|mark| !mark.blinks || self.blink.on);
        let bounds = self.bounds.clone();

        surface.child(
            canvas(
                |_, _, _| (),
                move |painted, _, window, cx| {
                    bounds.set(painted);
                    frame.paint(painted, mark, window, cx);
                },
            )
            .size_full(),
        )
    }
}

#[cfg(test)]
mod tests;
