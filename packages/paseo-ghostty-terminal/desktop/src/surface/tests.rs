use std::cell::Cell;
use std::ops::Range;
use std::rc::Rc;

use gpui::{
    rgb, solid_background, AppContext, Entity, Hsla, InteractiveElement, TestAppContext,
    VisualTestContext,
};
use paseo_ghostty_vt::{Palette, Rgb};

use super::*;
use crate::screen::Highlight;
use crate::session::tests::create;
use crate::session::FindStep;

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
    create(&registry, "a");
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

/// A surface drawn in a window, settled, and a count of its repaints since.
fn mounted(
    cx: &mut TestAppContext,
) -> (
    Arc<SessionRegistry>,
    Entity<TerminalSurface>,
    Rc<Cell<usize>>,
    &mut VisualTestContext,
) {
    let registry = Arc::<SessionRegistry>::default();
    create(&registry, "a");
    let (surface, cx) = cx.add_window_view(|_, cx| TerminalSurface::new(&registry, "a", true, cx));
    settle(cx);
    let repaints = repaints(&surface, cx);
    (registry, surface, repaints, cx)
}

/// Frames are told apart by the color of their first cell.
const RED: u32 = 0xc80000;
const GREEN: u32 = 0x00c800;

/// Output that fills the first cell with `color`.
fn mark(color: u32) -> Vec<u8> {
    let [_, r, g, b] = color.to_be_bytes();
    format!("\x1b[H\x1b[48;2;{r};{g};{b}m \x1b[0m").into_bytes()
}

/// [`mark`] as a synchronized frame that has begun and not ended.
fn unfinished(color: u32) -> Vec<u8> {
    [b"\x1b[?2026h".to_vec(), mark(color)].concat()
}

/// The marked frame among the rectangles the window last painted.
fn painted(cx: &mut VisualTestContext) -> Option<u32> {
    let quads = cx.update(|window, _| window.painted_quads());
    [RED, GREEN].into_iter().find(|color| {
        let fill = solid_background(rgb(*color));
        quads.iter().any(|quad| quad.background == fill)
    })
}

#[gpui::test]
fn an_unfinished_frame_is_held_until_it_ends(cx: &mut TestAppContext) {
    let (registry, _surface, repaints, cx) = mounted(cx);
    let session = registry.get("a").unwrap();
    session.write(&mark(RED));
    settle(cx);

    session.write(&unfinished(GREEN));
    settle(cx);
    session.write(b" more");
    settle(cx);
    // Once for the old frame, and once as the hold began.
    assert_eq!(repaints.get(), 2);
    assert_eq!(painted(cx), Some(RED));

    session.write(b"\x1b[?2026l");
    settle(cx);
    assert_eq!(repaints.get(), 3);
    assert_eq!(painted(cx), Some(GREEN));

    advance(cx, SYNC_TIMEOUT);
    settle(cx);
    assert_eq!(repaints.get(), 3);
}

#[gpui::test]
fn a_frame_that_never_ends_is_painted_after_a_timeout(cx: &mut TestAppContext) {
    let (registry, _surface, repaints, cx) = mounted(cx);
    let session = registry.get("a").unwrap();

    session.write(&unfinished(RED));
    settle(cx);
    assert_eq!(painted(cx), None);
    advance(cx, SYNC_TIMEOUT);
    settle(cx);
    assert_eq!(repaints.get(), 2);
    assert_eq!(painted(cx), Some(RED));

    // The released frame is painted as it arrives.
    session.write(&mark(GREEN));
    settle(cx);
    assert_eq!(painted(cx), Some(GREEN));
}

#[gpui::test]
fn a_frame_that_follows_an_expired_one_is_held_in_its_turn(cx: &mut TestAppContext) {
    let (registry, _surface, _repaints, cx) = mounted(cx);
    let session = registry.get("a").unwrap();
    session.write(&unfinished(RED));
    settle(cx);
    advance(cx, SYNC_TIMEOUT);
    settle(cx);

    // That frame ends and the next one begins in the same write.
    session.write(&[b"\x1b[?2026l".to_vec(), unfinished(GREEN)].concat());
    settle(cx);
    assert_eq!(painted(cx), Some(RED));

    advance(cx, SYNC_TIMEOUT);
    settle(cx);
    assert_eq!(painted(cx), Some(GREEN));
}

#[gpui::test]
fn a_replaced_terminal_gets_its_own_timeout(cx: &mut TestAppContext) {
    let (registry, _surface, _repaints, cx) = mounted(cx);
    let soon = Duration::from_millis(100);
    registry.get("a").unwrap().write(&unfinished(RED));
    settle(cx);
    advance(cx, SYNC_TIMEOUT - soon);

    // Replaced, and the new terminal mid-frame, before the view wakes.
    registry.destroy("a");
    create(&registry, "a");
    registry.get("a").unwrap().write(&unfinished(GREEN));
    settle(cx);

    advance(cx, soon);
    settle(cx);
    assert_eq!(painted(cx), None);
    advance(cx, SYNC_TIMEOUT);
    settle(cx);
    assert_eq!(painted(cx), Some(GREEN));
}

#[gpui::test]
fn a_frame_held_while_the_view_hides_is_painted_when_it_shows(cx: &mut TestAppContext) {
    let (registry, surface, repaints, cx) = mounted(cx);
    registry.get("a").unwrap().write(&unfinished(RED));
    settle(cx);
    assert_eq!(repaints.get(), 1);

    present(&surface, false, cx);
    advance(cx, SYNC_TIMEOUT);
    settle(cx);
    assert_eq!(repaints.get(), 1);

    present(&surface, true, cx);
    settle(cx);
    advance(cx, SYNC_TIMEOUT);
    settle(cx);
    assert_eq!(painted(cx), Some(RED));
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
    create(&registry, "a");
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

/// Whether a few blink intervals repaint the surface.
fn blinks(repaints: &Cell<usize>, cx: &mut VisualTestContext) -> bool {
    cx.run_until_parked();
    let before = repaints.get();
    for _ in 0..4 {
        advance(cx, BLINK_INTERVAL);
    }
    repaints.get() > before
}

#[gpui::test]
fn a_blinking_cursor_repaints_on_its_interval(cx: &mut TestAppContext) {
    let (_surface, _handle, repaints, cx) = focused_surface("\x1b[1 q", cx);

    for _ in 0..3 {
        advance(cx, BLINK_INTERVAL);
    }

    assert_eq!(repaints.get(), 3);
}

#[gpui::test]
fn a_cursor_with_nothing_to_blink_for_costs_nothing(cx: &mut TestAppContext) {
    let (surface, handle, repaints, cx) = focused_surface("\x1b[1 q", cx);

    cx.update(|window, cx| window.blur(cx));
    assert!(!blinks(&repaints, cx), "unfocused");
    cx.update(|window, cx| handle.focus(window, cx));
    assert!(blinks(&repaints, cx));

    cx.deactivate_window();
    assert!(!blinks(&repaints, cx), "inactive window");
    cx.update(|window, _| window.activate_window());
    assert!(blinks(&repaints, cx));

    present(&surface, false, cx);
    assert!(!blinks(&repaints, cx), "hidden");
}

#[gpui::test]
fn a_steady_or_hidden_cursor_does_not_blink(cx: &mut TestAppContext) {
    for output in ["\x1b[2 q", "\x1b[1 q\x1b[?25l"] {
        let (_surface, _handle, repaints, cx) = focused_surface(output, cx);
        assert!(!blinks(&repaints, cx), "{output:?}");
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
        let (_surface, _handle, _repaints, cx) = focused_surface(&format!("{rich}{cursor}"), cx);
        cx.update(|window, cx| window.blur(cx));
        cx.run_until_parked();
        assert!(!cx.update(|window, _| window.painted_quads()).is_empty());
    }
}

/// The outlines of `color` the window last painted, as lines and columns.
fn outlines(
    surface: &Entity<TerminalSurface>,
    color: u32,
    cx: &mut VisualTestContext,
) -> Vec<(usize, Range<u16>)> {
    let cell = surface.read_with(cx, |surface, _| surface.cell());
    let (quads, scale) = cx.update(|window, _| (window.painted_quads(), window.scale_factor()));
    let width = f32::from(cell.width) * scale;
    let height = f32::from(cell.height) * scale;
    let color = Hsla::from(rgb(color));
    let mut outlines: Vec<(usize, Range<u16>)> = quads
        .iter()
        .filter(|quad| quad.border_color == color && quad.border_widths.top.0 > 0.0)
        .map(|quad| {
            let left = quad.bounds.origin.x.0;
            let right = left + quad.bounds.size.width.0;
            let line = (quad.bounds.origin.y.0 / height).round() as usize;
            let columns = (left / width).round() as u16..(right / width).round() as u16;
            (line, columns)
        })
        .collect();
    outlines.sort_by_key(|(line, columns)| (*line, columns.start));
    // GPUI paints one outline in several pieces with the same bounds.
    outlines.dedup();
    outlines
}

/// Searches session "a" and waits for the current match to be chosen.
fn find(registry: &SessionRegistry, query: &str, cx: &mut VisualTestContext) {
    let (sender, reports) = std::sync::mpsc::channel();
    let session = registry.get("a").unwrap();
    session
        .find(query, FindStep::Current, move |report| {
            let _ = sender.send(report);
        })
        .expect("a search");
    while reports
        .recv_timeout(Duration::from_secs(10))
        .expect("a report")
        .current
        .is_none()
    {}
    settle(cx);
}

fn rgb_of(color: u32) -> Rgb {
    let [_, r, g, b] = color.to_be_bytes();
    Rgb { r, g, b }
}

#[gpui::test]
fn matches_are_outlined_in_the_colors_of_each_theme(cx: &mut TestAppContext) {
    const DARK: (u32, u32) = (0xe5c07b, 0x61afef);
    const LIGHT: (u32, u32) = (0xb58900, 0x268bd2);
    let highlight = |(found, current): (u32, u32)| Highlight {
        found: rgb_of(found),
        current: rgb_of(current),
        ..Highlight::default()
    };
    let (registry, surface, _repaints, cx) = mounted(cx);
    let session = registry.get("a").unwrap();
    session
        .set_theme(&Palette::default(), highlight(DARK))
        .unwrap();
    // A match that wraps, then one after wide characters.
    let wrapped = format!("{}needle\r\n漢字needle", "a".repeat(77));
    session.write(wrapped.as_bytes());

    find(&registry, "needle", cx);

    assert_eq!(
        outlines(&surface, DARK.0, cx),
        [(0, 77..80), (1, 0..3)],
        "the other match"
    );
    assert_eq!(
        outlines(&surface, DARK.1, cx),
        [(2, 4..10)],
        "the current match"
    );

    session
        .set_theme(&Palette::default(), highlight(LIGHT))
        .unwrap();
    settle(cx);
    assert_eq!(outlines(&surface, LIGHT.0, cx), [(0, 77..80), (1, 0..3)]);
    assert_eq!(outlines(&surface, LIGHT.1, cx), [(2, 4..10)]);
    assert_eq!(outlines(&surface, DARK.1, cx), []);

    // A wide character is outlined across both its columns.
    find(&registry, "字", cx);
    assert_eq!(outlines(&surface, LIGHT.1, cx), [(2, 2..4)]);

    session.end_find();
    settle(cx);
    assert_eq!(outlines(&surface, LIGHT.0, cx), []);
    assert_eq!(outlines(&surface, LIGHT.1, cx), []);
}

fn last_cursor_style() -> Option<gpui::CursorStyle> {
    LAST_CURSOR_STYLE.with(Cell::get)
}

fn repaint_cursor(
    surface: &Entity<TerminalSurface>,
    cx: &mut VisualTestContext,
) -> Option<gpui::CursorStyle> {
    LAST_CURSOR_STYLE.with(|slot| slot.set(None));
    surface.update(cx, |_, cx| cx.notify());
    cx.run_until_parked();
    last_cursor_style()
}

#[gpui::test]
fn pointer_cursor_is_ibeam_over_grid_and_pointing_hand_over_link(cx: &mut TestAppContext) {
    let (registry, surface, _repaints, cx) = mounted(cx);
    let hovered_line = Rc::new(Cell::new(None));
    let hovered_slot = hovered_line.clone();
    cx.update(|_, cx| {
        cx.subscribe(&surface, move |_, event, _| {
            if let SurfaceEvent::LinkLine(line) = event {
                hovered_slot.set(Some(line.id));
            }
        })
        .detach();
    });
    let session = registry.get("a").unwrap();
    session.write(b"visit https://paseo.sh today");
    settle(cx);

    let (origin, cell_width, line_height) = surface.read_with(cx, |surface, _| {
        let bounds = surface.bounds.get();
        let metrics = surface.cell();
        (bounds.origin, metrics.width, metrics.height)
    });
    let point_at_cell = |col: f32, row: f32| {
        gpui::point(
            origin.x + cell_width * (col + 0.5),
            origin.y + line_height * (row + 0.5),
        )
    };

    surface.update(cx, |surface, cx| {
        surface.point_at(Some(point_at_cell(0.0, 0.0)), cx);
    });
    assert_eq!(repaint_cursor(&surface, cx), Some(gpui::CursorStyle::IBeam));

    surface.update(cx, |surface, cx| {
        surface.point_at(Some(point_at_cell(6.0, 0.0)), cx);
    });
    let line_id = hovered_line.get().expect("line reported on hover");
    surface.update(cx, |surface, cx| {
        surface.set_links(line_id, &[6, 22], cx);
    });
    assert_eq!(
        repaint_cursor(&surface, cx),
        Some(gpui::CursorStyle::PointingHand)
    );

    surface.update(cx, |surface, cx| {
        surface.point_at(Some(point_at_cell(0.0, 0.0)), cx);
    });
    assert_eq!(repaint_cursor(&surface, cx), Some(gpui::CursorStyle::IBeam));

    surface.update(cx, |surface, cx| {
        surface.point_at(None, cx);
    });
    assert_eq!(repaint_cursor(&surface, cx), Some(gpui::CursorStyle::IBeam));
}
