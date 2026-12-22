use std::cell::Cell;
use std::rc::Rc;

use gpui::{AppContext, Entity, InteractiveElement, TestAppContext, VisualTestContext};

use super::*;
use crate::session::tests::options;

/// Counts the repaints of `surface` from now.
fn repaints(surface: &Entity<TerminalSurface>, cx: &mut TestAppContext) -> Rc<Cell<usize>> {
    let repaints = Rc::new(Cell::new(0));
    let count = repaints.clone();
    cx.update(|cx| {
        cx.observe(surface, move |_, _| count.set(count.get() + 1))
            .detach();
    });
    repaints
}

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
    let surface = cx.update(|cx| cx.new(|cx| TerminalSurface::new(&registry, "a", presented, cx)));
    settle(cx);
    let repaints = repaints(&surface, cx);
    (registry, surface, repaints)
}

fn settle(cx: &mut TestAppContext) {
    cx.run_until_parked();
    cx.executor().advance_clock(WAKE_INTERVAL);
    cx.run_until_parked();
}

fn advance(cx: &mut TestAppContext, duration: Duration) {
    cx.executor().advance_clock(duration);
    cx.run_until_parked();
}

fn present(surface: &Entity<TerminalSurface>, presented: bool, cx: &mut TestAppContext) {
    surface.update(cx, |surface, _| surface.set_presented(presented));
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

    present(&surface, true, cx);
    settle(cx);

    assert_eq!(repaints.get(), 1);
    // Caught up, so showing it again has nothing to add.
    present(&surface, false, cx);
    present(&surface, true, cx);
    settle(cx);
    assert_eq!(repaints.get(), 1);
}

#[gpui::test]
fn a_wakeup_still_pending_when_the_view_hides_does_not_repaint_it(cx: &mut TestAppContext) {
    let (registry, surface, repaints) = surface(true, cx);

    registry.get("a").unwrap().write(b"x");
    cx.run_until_parked();
    present(&surface, false, cx);
    settle(cx);
    assert_eq!(repaints.get(), 0);

    present(&surface, true, cx);
    settle(cx);
    assert_eq!(repaints.get(), 1);
}

#[gpui::test]
fn an_unfinished_frame_is_held_until_it_ends(cx: &mut TestAppContext) {
    let (registry, _surface, repaints) = surface(true, cx);
    let session = registry.get("a").unwrap();

    session.write(b"\x1b[?2026hhalf");
    settle(cx);
    session.write(b" more");
    settle(cx);
    assert_eq!(repaints.get(), 0);

    session.write(b" done\x1b[?2026l");
    settle(cx);
    assert_eq!(repaints.get(), 1);

    advance(cx, SYNC_TIMEOUT);
    assert_eq!(repaints.get(), 1);
}

#[gpui::test]
fn a_frame_that_never_ends_is_painted_after_a_timeout(cx: &mut TestAppContext) {
    let (registry, surface, repaints) = surface(true, cx);
    let session = registry.get("a").unwrap();

    session.write(b"\x1b[?2026hstuck");
    settle(cx);
    advance(cx, SYNC_TIMEOUT);
    assert_eq!(repaints.get(), 1);
    let painted = surface.read_with(cx, |surface, _| surface.screen().unwrap());
    assert_eq!(painted.rows[0].cell(0).unwrap().text, "s");

    // The hold does not start over while that frame lasts.
    session.write(b"!");
    settle(cx);
    assert_eq!(repaints.get(), 2);
}

#[gpui::test]
fn a_frame_held_while_the_view_hides_is_painted_when_it_shows(cx: &mut TestAppContext) {
    let (registry, surface, repaints) = surface(true, cx);

    registry.get("a").unwrap().write(b"\x1b[?2026hstuck");
    settle(cx);
    present(&surface, false, cx);
    advance(cx, SYNC_TIMEOUT);
    assert_eq!(repaints.get(), 0);

    present(&surface, true, cx);
    settle(cx);
    advance(cx, SYNC_TIMEOUT);
    assert_eq!(repaints.get(), 1);
}

/// Puts a surface in a focusable element, as the host component's node does.
struct Node {
    surface: Entity<TerminalSurface>,
    focus: FocusHandle,
}

impl Render for Node {
    fn render(&mut self, _window: &mut Window, _cx: &mut Context<Self>) -> impl IntoElement {
        let surface = self.surface.clone();
        let focus = self.focus.clone();
        div()
            .size_full()
            .track_focus(&self.focus)
            .child(self.surface.clone())
            .child(canvas(
                |_, _, _| (),
                move |_, _, window, cx| {
                    surface.update(cx, |surface, cx| surface.track_focus(&focus, window, cx));
                },
            ))
    }
}

/// A surface in an active window, showing `output` and holding the keyboard.
fn focused_surface<'a>(
    output: &str,
    cx: &'a mut TestAppContext,
) -> (
    Entity<TerminalSurface>,
    FocusHandle,
    Rc<Cell<usize>>,
    &'a mut VisualTestContext,
) {
    let registry = Arc::<SessionRegistry>::default();
    registry.create("a", options()).unwrap();
    registry.get("a").unwrap().write(output.as_bytes());
    let (node, cx) = cx.add_window_view(|_, cx| Node {
        surface: cx.new(|cx| TerminalSurface::new(&registry, "a", true, cx)),
        focus: cx.focus_handle(),
    });
    let (surface, handle) =
        node.read_with(cx, |node, _| (node.surface.clone(), node.focus.clone()));
    cx.update(|window, cx| {
        window.activate_window();
        handle.focus(window, cx);
    });
    settle(cx);
    let repaints = repaints(&surface, cx);
    (surface, handle, repaints, cx)
}

fn blinks(surface: &Entity<TerminalSurface>, cx: &mut VisualTestContext) -> bool {
    surface.read_with(cx, |surface, _| surface.blink.timer.is_some())
}

#[gpui::test]
fn a_blinking_cursor_repaints_on_its_interval(cx: &mut TestAppContext) {
    let (surface, _handle, repaints, cx) = focused_surface("\x1b[1 q", cx);
    assert!(blinks(&surface, cx));

    for _ in 0..3 {
        advance(cx, BLINK_INTERVAL);
    }

    assert_eq!(repaints.get(), 3);
}

#[gpui::test]
fn a_cursor_with_nothing_to_blink_for_costs_nothing(cx: &mut TestAppContext) {
    let (surface, handle, repaints, cx) = focused_surface("\x1b[1 q", cx);

    let idle = |cx: &mut VisualTestContext| {
        cx.run_until_parked();
        let before = repaints.get();
        advance(cx, BLINK_INTERVAL * 4);
        !blinks(&surface, cx) && repaints.get() == before
    };

    cx.update(|window, cx| window.blur(cx));
    assert!(idle(cx), "unfocused");
    cx.update(|window, cx| handle.focus(window, cx));
    cx.run_until_parked();
    assert!(blinks(&surface, cx));

    cx.deactivate_window();
    assert!(idle(cx), "inactive window");
    cx.update(|window, _| window.activate_window());
    cx.run_until_parked();
    assert!(blinks(&surface, cx));

    present(&surface, false, cx);
    assert!(idle(cx), "hidden");
}

#[gpui::test]
fn a_steady_or_hidden_cursor_does_not_blink(cx: &mut TestAppContext) {
    for output in ["\x1b[2 q", "\x1b[1 q\x1b[?25l"] {
        let (surface, _handle, _repaints, cx) = focused_surface(output, cx);
        assert!(!blinks(&surface, cx), "{output:?}");
    }
}

/// Draws every kind of cell and cursor once, to catch a panic in the painter.
#[gpui::test]
fn every_attribute_and_cursor_paints(cx: &mut TestAppContext) {
    let rich = "\x1b[1;3;4mabc\x1b[0;2;7;9;53mdef\x1b[0m 日本 👩🏽\u{200d}💻\r\n\
        \x1b[4:2md\x1b[4:3mc\x1b[4:4mo\x1b[4:5ma\x1b[0m\r\n\
        ┌─┬─┐╭╮╰╯▀▄█▌▐░▒▓▖▚\r\n日";
    for cursor in [
        "\x1b[2 q",
        "\x1b[4 q",
        "\x1b[6 q",
        "\x1b[2 q\x1b[1;1H",
        "\x1b[4;1H",
    ] {
        let (surface, _handle, _repaints, cx) = focused_surface(&format!("{rich}{cursor}"), cx);
        cx.update(|window, cx| window.blur(cx));
        cx.run_until_parked();
        assert!(surface.read_with(cx, |surface, _| surface.frame.is_some()));
    }
}
