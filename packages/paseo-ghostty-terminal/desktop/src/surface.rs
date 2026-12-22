//! The GPUI view of one session: when to repaint it. The painter decides how.

use std::sync::Arc;
use std::time::Duration;

use gpui::{
    canvas, div, Context, FocusHandle, IntoElement, ParentElement, Render, Styled, Subscription,
    Task, Window,
};
use paseo_ghostty_vt::CursorPosition;

use crate::painter::{cursor_mark, FontSpec, Painter, Prepared};
use crate::session::{SessionRegistry, Viewer};

/// The shortest time between two repaints of a view, however fast output arrives.
pub const WAKE_INTERVAL: Duration = Duration::from_millis(4);
/// How long a program's unfinished frame (DEC 2026) is held back, so that one
/// that crashed mid-frame cannot freeze the view.
pub const SYNC_TIMEOUT: Duration = Duration::from_secs(1);
/// How long the cursor stays on, and then off.
pub const BLINK_INTERVAL: Duration = Duration::from_millis(600);

pub struct TerminalSurface {
    viewer: Viewer,
    presented: bool,
    painter: Painter,
    /// The last frame laid out, painted again while the view is hidden.
    frame: Option<Prepared>,
    /// The timeout on the unfinished frame the view is waiting for.
    hold: Option<Hold>,
    blink: Blink,
    focus: Option<Focus>,
    _wakeups: Task<()>,
}

struct Hold {
    number: u64,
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
    _changes: [Subscription; 2],
}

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
            hold: None,
            blink: Blink {
                on: true,
                at: None,
                timer: None,
            },
            focus: None,
            _wakeups: task,
        }
    }

    pub fn session_id(&self) -> &str {
        self.viewer.session_id()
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

    /// Draws the cursor as focused while `handle` has the keyboard.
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
            cx.on_focus(handle, window, |_, _, cx| cx.notify()),
            cx.on_blur(handle, window, |_, _, cx| cx.notify()),
        ];
        self.focus = Some(Focus {
            handle: handle.clone(),
            _changes: changes,
        });
        // This is called while painting, when a view cannot mark itself dirty.
        cx.defer_in(window, |_, _, cx| cx.notify());
    }

    fn wake(&mut self, cx: &mut Context<Self>) {
        if !self.viewer.claim_repaint() {
            return;
        }
        let held = self.viewer.render_hold();
        // Nothing new can show while the same hold lasts.
        if held.is_some() && held == self.hold.as_ref().map(|hold| hold.number) {
            return;
        }
        self.hold = held.map(|number| Hold::time(number, cx));
        cx.notify();
    }
}

impl Hold {
    /// Releases hold `number` after [`SYNC_TIMEOUT`], unless dropped first.
    fn time(number: u64, cx: &mut Context<TerminalSurface>) -> Hold {
        let timeout = cx.spawn(async move |surface, cx| {
            cx.background_executor().timer(SYNC_TIMEOUT).await;
            let _ = surface.update(cx, |surface, _| {
                surface.hold = None;
                surface.viewer.release_render_hold(number);
            });
        });
        Hold {
            number,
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
        let Some(frame) = self.frame.clone() else {
            self.blink.stop();
            return div().size_full();
        };

        let focused = window.is_window_active()
            && self
                .focus
                .as_ref()
                .is_some_and(|focus| focus.handle.is_focused(window));
        let cursor = frame.cursor();
        let mark = cursor_mark(&cursor, focused);
        if self.presented && mark.is_some_and(|mark| mark.blinks) {
            self.blink.run(cursor.position, cx);
        } else {
            self.blink.stop();
        }
        let shape = mark
            .filter(|mark| !mark.blinks || self.blink.on)
            .map(|mark| mark.shape);

        div().size_full().child(
            canvas(
                |_, _, _| (),
                move |bounds, _, window, cx| frame.paint(bounds, shape, window, cx),
            )
            .size_full(),
        )
    }
}

#[cfg(test)]
mod tests;
