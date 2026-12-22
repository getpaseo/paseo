//! A terminal view in a test window. The renderer's node is stood in for by a
//! focusable `div` that calls the view's controller as the renderer does.

use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Arc;

use gpui::{
    canvas, div, point, px, size, ClipboardItem, Context, Entity, FocusHandle, InteractiveElement,
    IntoElement, KeyUpEvent, Keystroke, Modifiers, ParentElement, Pixels, Render, ScrollDelta,
    ScrollEvent, Size, Styled, TestAppContext, VisualTestContext, Window,
};
use react_native_gpui::extensions::input::EditCommand;
use react_native_gpui::extensions::InteractiveComponent;

use super::*;
use crate::painter::FontSpec;
use crate::session::tests::options;
use crate::session::SessionRegistry;
use crate::surface::{TerminalSurface, WAKE_INTERVAL};
use crate::view::TerminalView;

struct Node {
    controller: Rc<Controller>,
    surface: Entity<TerminalSurface>,
    focus: FocusHandle,
    size: Size<Pixels>,
    /// Holds the surface's connection to the controller, as the node does.
    _view: TerminalView,
}

impl Render for Node {
    fn render(&mut self, _window: &mut Window, _cx: &mut Context<Self>) -> impl IntoElement {
        let focus = self.focus.clone();
        let [down, up, paint] = [(); 3].map(|()| self.controller.clone());
        div()
            .w(self.size.width)
            .h(self.size.height)
            .track_focus(&self.focus)
            .on_key_down(move |event, window, cx| {
                if down.claims_keystroke(&event.keystroke, cx) {
                    down.on_key_down(event, window, cx);
                    cx.stop_propagation();
                }
            })
            .on_key_up(move |event, window, cx| {
                up.on_key_up(event, window, cx);
            })
            .child(self.surface.clone())
            .child(
                canvas(
                    |_, _, _| (),
                    move |bounds, _, window, cx| paint.handle_input(bounds, &focus, window, cx),
                )
                .absolute()
                .top_0()
                .left_0()
                .size_full(),
            )
    }
}

struct Terminal<'a> {
    session: Arc<TerminalSession>,
    controller: Rc<Controller>,
    node: Entity<Node>,
    outputs: Rc<RefCell<Vec<Output>>>,
    cx: &'a mut VisualTestContext,
}

/// A focused terminal on a Linux node, and what it has said since it mounted.
fn mount(cx: &mut TestAppContext) -> Terminal<'_> {
    let registry = Arc::<SessionRegistry>::default();
    registry.create("a", options()).unwrap();
    let session = registry.get("a").unwrap();
    let outputs = Rc::<RefCell<Vec<Output>>>::default();
    let said = outputs.clone();
    let mut view = TerminalView::new(
        Platform::Linux,
        Rc::new(move |output| said.borrow_mut().push(output)),
    );
    let controller = view.controller().clone();
    let served = controller.clone();
    let (node, cx) = cx.add_window_view(|_, cx| {
        let surface = view
            .show(&registry, "a", true, FontSpec::default(), cx)
            .clone();
        Node {
            controller: served,
            surface,
            focus: cx.focus_handle(),
            size: size(px(400.), px(300.)),
            _view: view,
        }
    });
    let mut terminal = Terminal {
        session,
        controller,
        node,
        outputs,
        cx,
    };
    terminal.cx.update(|window, _| window.activate_window());
    terminal.focus();
    terminal
}

impl Terminal<'_> {
    fn settle(&mut self) {
        self.cx.run_until_parked();
        self.cx.executor().advance_clock(WAKE_INTERVAL);
        self.cx.run_until_parked();
    }

    fn focus(&mut self) {
        let controller = self.controller.clone();
        self.cx.update(|window, cx| controller.focus(window, cx));
        self.settle();
    }

    /// The program writes `output`.
    fn program(&mut self, output: &str) {
        self.session.write(output.as_bytes());
        self.settle();
    }

    fn press(&mut self, keystrokes: &str) -> String {
        self.cx.simulate_keystrokes(keystrokes);
        self.settle();
        self.input()
    }

    /// Presses and releases `keystroke`, returning what both sent.
    fn tap(&mut self, keystroke: &'static str) -> String {
        self.cx.simulate_keystrokes(keystroke);
        self.cx.simulate_event(KeyUpEvent {
            keystroke: Keystroke::parse(keystroke).unwrap(),
        });
        self.settle();
        self.input()
    }

    /// What has been sent to the program since this was last asked.
    fn input(&mut self) -> String {
        self.writes().concat()
    }

    /// Like [`Self::input`], one entry for each write.
    fn writes(&mut self) -> Vec<String> {
        let mut writes = Vec::new();
        self.outputs.borrow_mut().retain(|output| match output {
            Output::Input(data) => {
                writes.push(data.clone());
                false
            }
            Output::Resize { .. } => true,
        });
        writes
    }

    fn resizes(&mut self) -> Vec<(u16, u16)> {
        let mut resizes = Vec::new();
        self.outputs.borrow_mut().retain(|output| match output {
            Output::Resize { cols, rows } => {
                resizes.push((*cols, *rows));
                false
            }
            Output::Input(_) => true,
        });
        resizes
    }

    fn copy(&mut self) -> Option<String> {
        self.cx.read_from_clipboard().and_then(|item| item.text())
    }

    fn clipboard(&mut self, text: &str) {
        self.cx
            .write_to_clipboard(ClipboardItem::new_string(text.to_string()));
    }

    fn edit(&mut self, command: EditCommand) -> bool {
        let controller = self.controller.clone();
        let handled = self
            .cx
            .update(|window, cx| controller.on_edit_command(command, window, cx));
        self.settle();
        handled
    }

    fn scroll(&mut self, delta: ScrollDelta, modifiers: Modifiers) {
        self.scroll_at(px(5.), delta, modifiers);
    }

    /// Turns the wheel `x` from the left of the first row.
    fn scroll_at(&mut self, x: Pixels, delta: ScrollDelta, modifiers: Modifiers) {
        self.cx.simulate_event(ScrollEvent {
            position: point(x, px(5.)),
            delta,
            modifiers,
            ..ScrollEvent::default()
        });
        self.settle();
    }

    /// Widens the node and the terminal well past 95 columns.
    fn widen(&mut self) {
        self.session.resize(200, 24).unwrap();
        let node = self.node.clone();
        node.update(self.cx, |node, cx| {
            node.size = size(px(1600.), px(300.));
            cx.notify();
        });
        self.settle();
    }

    /// The first line the viewport shows.
    fn top_line(&mut self) -> String {
        let screen = self.session.screen().unwrap();
        (0..80)
            .filter_map(|column| screen.rows[0].cell(column))
            .map(|cell| cell.text.to_string())
            .collect::<String>()
            .trim_end()
            .to_string()
    }

    fn fill_scrollback(&mut self) {
        let lines: String = (0..60).map(|line| format!("\r\nline {line}")).collect();
        self.program(&lines);
    }
}

fn lines(y: f32) -> ScrollDelta {
    ScrollDelta::Lines(point(0., y))
}

#[gpui::test]
fn the_grid_that_fits_is_reported_when_it_changes(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);
    let resizes = terminal.resizes();
    assert_eq!(resizes.len(), 1, "{resizes:?}");
    let (cols, rows) = resizes[0];
    assert!(cols > 20 && rows > 10, "{cols}x{rows}");

    // Output repaints the view without moving it.
    terminal.program("hello");
    assert_eq!(terminal.resizes(), []);

    let node = terminal.node.clone();
    node.update(terminal.cx, |node, cx| {
        node.size = size(px(200.), px(300.));
        cx.notify();
    });
    terminal.settle();
    let narrower = terminal.resizes();
    assert_eq!(narrower.len(), 1, "{narrower:?}");
    assert!(narrower[0].0 < cols);
    assert_eq!(narrower[0].1, rows);
}

#[gpui::test]
fn a_node_too_small_for_a_cell_reports_nothing(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);
    terminal.resizes();

    let node = terminal.node.clone();
    node.update(terminal.cx, |node, cx| {
        node.size = size(px(0.), px(0.));
        cx.notify();
    });
    terminal.settle();

    assert_eq!(terminal.resizes(), []);
}

#[gpui::test]
fn claimed_keys_reach_the_program_once(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);

    assert_eq!(terminal.press("l s enter"), "ls\r");
    assert_eq!(terminal.press("tab ctrl-c ctrl-w"), "\t\x03\x17");
    assert!(cx_takes_text(&mut terminal));
}

fn cx_takes_text(terminal: &mut Terminal) -> bool {
    let controller = terminal.controller.clone();
    terminal.cx.update(|_, cx| controller.takes_text(cx))
}

#[gpui::test]
fn text_typed_by_an_input_method_reaches_the_program(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);

    terminal.cx.simulate_input("é中");
    terminal.settle();

    assert_eq!(terminal.input(), "é中");
}

#[gpui::test]
fn pasted_newlines_follow_the_programs_paste_mode(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);
    terminal.clipboard("one\r\ntwo\n");

    assert_eq!(terminal.press("ctrl-v"), "one\rtwo\r");

    terminal.program("\x1b[?2004h");
    assert_eq!(
        terminal.press("ctrl-shift-v"),
        "\x1b[200~one\ntwo\n\x1b[201~"
    );
    assert!(terminal.edit(EditCommand::Paste));
    assert_eq!(terminal.input(), "\x1b[200~one\ntwo\n\x1b[201~");
}

#[gpui::test]
fn an_empty_clipboard_pastes_nothing(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);
    terminal.program("\x1b[?2004h");

    assert_eq!(terminal.press("ctrl-v"), "");
}

#[gpui::test]
fn control_c_copies_a_selection_and_otherwise_interrupts(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);
    terminal.program("selected");
    assert!(!terminal.edit(EditCommand::Copy));
    assert_eq!(terminal.press("ctrl-shift-c"), "");
    assert_eq!(terminal.copy(), None);

    terminal.session.select_all();

    assert_eq!(terminal.press("ctrl-c"), "");
    assert_eq!(terminal.copy().as_deref(), Some("selected"));
    terminal.clipboard("");
    assert!(terminal.edit(EditCommand::Copy));
    assert_eq!(terminal.copy().as_deref(), Some("selected"));
}

#[gpui::test]
fn control_c_stays_the_interrupt_byte_under_the_kitty_protocol(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);
    terminal.program("\x1b[>31u");

    // Releases reach this program for the keys it saw pressed.
    assert_eq!(terminal.tap("a"), "\x1b[97;;97u\x1b[97;1:3u");
    assert_eq!(terminal.tap("ctrl-c"), "\x03");
}

#[gpui::test]
fn select_all_from_the_menu_selects_nothing_yet(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);
    terminal.program("text");

    assert!(terminal.edit(EditCommand::SelectAll));

    assert_eq!(terminal.press("ctrl-c"), "\x03");
}

#[gpui::test]
fn focus_is_reported_to_a_program_that_asks(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);
    let controller = terminal.controller.clone();
    terminal.program("\x1b[?1004h");
    assert_eq!(terminal.input(), "");

    terminal.cx.update(|window, cx| controller.blur(window, cx));
    terminal.settle();
    assert_eq!(terminal.input(), "\x1b[O");

    terminal.focus();
    assert_eq!(terminal.input(), "\x1b[I");
}

#[gpui::test]
fn the_wheel_scrolls_back_and_typing_returns(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);
    terminal.fill_scrollback();
    let bottom = terminal.top_line();

    terminal.scroll(lines(3.), Modifiers::default());

    assert_ne!(terminal.top_line(), bottom);
    assert_eq!(terminal.input(), "");
    terminal.press("x");
    assert_eq!(terminal.top_line(), bottom);
}

#[gpui::test]
fn output_leaves_a_scrolled_viewport_where_it_is(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);
    terminal.fill_scrollback();
    terminal.scroll(lines(3.), Modifiers::default());
    let scrolled = terminal.top_line();

    terminal.program("\r\nmore");

    assert_eq!(terminal.top_line(), scrolled);
}

#[gpui::test]
fn the_wheel_moves_through_an_alternate_screen_with_arrows(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);
    terminal.program("\x1b[?1049h");

    // Each event is one write.
    terminal.scroll(lines(3.), Modifiers::default());
    assert_eq!(terminal.writes(), ["\x1b[A\x1b[A\x1b[A"]);
    terminal.program("\x1b[?1h");
    terminal.scroll(lines(-2.), Modifiers::default());
    assert_eq!(terminal.writes(), ["\x1bOB\x1bOB"]);
    terminal.program("\x1b[?1007l");
    terminal.scroll(lines(3.), Modifiers::default());
    assert!(terminal.writes().is_empty());
}

#[gpui::test]
fn the_wheel_is_reported_to_a_program_that_tracks_the_mouse(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);
    terminal.fill_scrollback();
    terminal.program("\x1b[?1000h\x1b[?1006h");
    let bottom = terminal.top_line();

    terminal.scroll(lines(2.), Modifiers::default());

    assert_eq!(terminal.input(), "\x1b[<64;1;1M\x1b[<64;1;1M");
    assert_eq!(terminal.top_line(), bottom);

    // Shift scrolls past the program.
    terminal.scroll(lines(2.), Modifiers::shift());
    assert_eq!(terminal.input(), "");
    assert_ne!(terminal.top_line(), bottom);
}

#[gpui::test]
fn sgr_mouse_reports_reach_past_column_95(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);
    terminal.widen();
    terminal.program("\x1b[?1000h\x1b[?1006h");

    terminal.scroll_at(px(1400.), lines(1.), Modifiers::default());

    let report = terminal.input();
    let column: u16 = report
        .strip_prefix("\x1b[<64;")
        .and_then(|rest| rest.strip_suffix(";1M"))
        .unwrap_or_else(|| panic!("not a wheel report: {report:?}"))
        .parse()
        .unwrap();
    assert!(column > 95, "{column}");
}

#[gpui::test]
fn a_legacy_mouse_report_past_column_95_is_dropped(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);
    terminal.widen();
    terminal.program("\x1b[?1000h");

    terminal.scroll(lines(1.), Modifiers::default());
    assert_eq!(terminal.input(), "\x1b[M`!!");

    terminal.scroll_at(px(1400.), lines(1.), Modifiers::default());
    assert_eq!(terminal.input(), "");
}

#[gpui::test]
fn an_app_shortcut_is_not_sent(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);
    terminal.controller.set_shortcuts(vec![AppShortcut {
        code: "KeyK".to_string(),
        ctrl: true,
        ..AppShortcut::default()
    }]);
    let controller = terminal.controller.clone();
    let claims = |terminal: &mut Terminal, source: &'static str| {
        let keystroke = Keystroke::parse(source).unwrap();
        terminal
            .cx
            .update(|_, cx| controller.claims_keystroke(&keystroke, cx))
    };

    assert!(!claims(&mut terminal, "ctrl-k"));
    assert!(claims(&mut terminal, "ctrl-j"));
    assert_eq!(terminal.press("ctrl-k"), "");
}
