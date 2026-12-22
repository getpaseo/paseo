//! The GPUI view of one session.

use std::sync::Arc;
use std::time::Duration;

use gpui::{div, rgb, Context, IntoElement, Render, Styled, Task, Window};

use crate::session::{SessionRegistry, Viewer};

/// The shortest time between two repaints of a view, however fast output arrives.
pub const WAKE_INTERVAL: Duration = Duration::from_millis(4);

/// Paints only the background so far; text comes with the painter.
pub struct TerminalSurface {
    viewer: Viewer,
    _wakeups: Task<()>,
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
                let updated = surface.update(cx, |surface: &mut TerminalSurface, cx| {
                    if surface.viewer.claim_repaint() {
                        cx.notify();
                    }
                });
                if updated.is_err() {
                    break;
                }
            }
        });
        TerminalSurface {
            viewer,
            _wakeups: task,
        }
    }

    pub fn session_id(&self) -> &str {
        self.viewer.session_id()
    }

    pub fn set_presented(&self, presented: bool) {
        self.viewer.set_presented(presented);
    }
}

impl Render for TerminalSurface {
    fn render(&mut self, _window: &mut Window, _cx: &mut Context<Self>) -> impl IntoElement {
        let surface = div().size_full();
        match self.viewer.background() {
            Some(color) => surface.bg(rgb(u32::from_be_bytes([0, color.r, color.g, color.b]))),
            None => surface,
        }
    }
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;
    use std::rc::Rc;

    use gpui::{AppContext, Entity, TestAppContext};

    use super::*;
    use crate::session::tests::options;

    /// A surface on session "a", settled, and a count of its repaints since.
    fn surface(
        presented: bool,
        cx: &mut TestAppContext,
    ) -> (
        Arc<SessionRegistry>,
        Entity<TerminalSurface>,
        Rc<Cell<usize>>,
    ) {
        let registry = Arc::<SessionRegistry>::default();
        registry.create("a", options()).unwrap();
        let surface =
            cx.update(|cx| cx.new(|cx| TerminalSurface::new(&registry, "a", presented, cx)));
        settle(cx);
        let repaints = Rc::new(Cell::new(0));
        let count = repaints.clone();
        cx.update(|cx| {
            cx.observe(&surface, move |_, _| count.set(count.get() + 1))
                .detach();
        });
        (registry, surface, repaints)
    }

    fn settle(cx: &mut TestAppContext) {
        cx.run_until_parked();
        cx.executor().advance_clock(WAKE_INTERVAL);
        cx.run_until_parked();
    }

    #[gpui::test]
    fn a_burst_of_output_repaints_once_per_interval(cx: &mut TestAppContext) {
        let (registry, _surface, repaints) = surface(true, cx);
        let session = registry.get("a").unwrap();

        for _ in 0..50 {
            session.write(b"x");
            cx.run_until_parked();
        }
        assert_eq!(repaints.get(), 0);
        settle(cx);
        assert_eq!(repaints.get(), 1);

        session.write(b"y");
        settle(cx);
        assert_eq!(repaints.get(), 2);
    }

    #[gpui::test]
    fn a_hidden_surface_does_not_repaint_until_it_is_shown(cx: &mut TestAppContext) {
        let (registry, surface, repaints) = surface(false, cx);
        let session = registry.get("a").unwrap();

        for _ in 0..50 {
            session.write(b"x");
            settle(cx);
        }
        assert_eq!(repaints.get(), 0);

        cx.update(|cx| surface.read(cx).set_presented(true));
        settle(cx);

        assert_eq!(repaints.get(), 1);
        // Caught up, so showing it again has nothing to add.
        cx.update(|cx| {
            let surface = surface.read(cx);
            surface.set_presented(false);
            surface.set_presented(true);
        });
        settle(cx);
        assert_eq!(repaints.get(), 1);
    }

    #[gpui::test]
    fn a_wakeup_still_pending_when_the_view_hides_does_not_repaint_it(cx: &mut TestAppContext) {
        let (registry, surface, repaints) = surface(true, cx);

        registry.get("a").unwrap().write(b"x");
        cx.run_until_parked();
        cx.update(|cx| surface.read(cx).set_presented(false));
        settle(cx);
        assert_eq!(repaints.get(), 0);

        cx.update(|cx| surface.read(cx).set_presented(true));
        settle(cx);
        assert_eq!(repaints.get(), 1);
    }
}
