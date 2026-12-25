//! Input methods and dead keys over a mounted terminal. The test stands in for
//! the platform: it shows the window the key presses a platform would, and calls
//! the view as its input method would.

use gpui::{Bounds, EntityInputHandler, InputHandler, KeyDownEvent, UTF16Selection};

use super::*;
use crate::input::AppShortcut;
use crate::surface::TextInput;

fn key(name: &str, types: Option<&str>) -> Keystroke {
    Keystroke {
        key: name.to_string(),
        key_char: types.map(str::to_string),
        modifiers: Modifiers::default(),
    }
}

fn option(name: &str, types: &str) -> Keystroke {
    Keystroke {
        modifiers: Modifiers::alt(),
        ..key(name, Some(types))
    }
}

impl Terminal<'_> {
    fn surface(&mut self) -> Entity<TerminalSurface> {
        self.node.read_with(self.cx, |node, _| node.surface.clone())
    }

    fn input_method<T>(
        &mut self,
        call: impl FnOnce(&mut TerminalSurface, &mut Window, &mut Context<TerminalSurface>) -> T,
    ) -> T {
        let surface = self.surface();
        let result = surface.update_in(self.cx, call);
        self.settle();
        result
    }

    /// The input method shows `text` as being composed.
    fn mark(&mut self, text: &str) {
        self.input_method(|surface, window, cx| {
            surface.replace_and_mark_text_in_range(None, text, None, window, cx)
        });
    }

    /// [`Self::mark`], seen to have taken.
    fn compose(&mut self, text: &str) {
        self.mark(text);
        assert_eq!(self.composing().as_deref(), Some(text));
    }

    /// The input method types `text`.
    fn commit(&mut self, text: &str) {
        self.input_method(|surface, window, cx| {
            surface.replace_text_in_range(None, text, window, cx)
        });
    }

    /// The text being composed, as the input method reads it back.
    fn composing(&mut self) -> Option<String> {
        self.input_method(|surface, window, cx| {
            let range = surface.marked_text_range(window, cx)?;
            surface.text_for_range(range, &mut None, window, cx)
        })
    }

    /// A press the platform types as text unless the terminal claims it.
    fn strike(&mut self, keystroke: Keystroke) -> String {
        self.cx
            .update(|window, cx| window.dispatch_keystroke(keystroke, cx));
        self.settle();
        self.input()
    }

    /// A press the window hears of that types nothing by itself: the input
    /// method takes it, or it is a dead key.
    fn press_down(&mut self, keystroke: Keystroke, is_held: bool) -> String {
        self.cx.simulate_event(KeyDownEvent {
            keystroke,
            is_held,
            prefer_character_input: false,
        });
        self.settle();
        self.input()
    }

    fn release_key(&mut self, keystroke: Keystroke) -> String {
        self.cx.simulate_event(KeyUpEvent { keystroke });
        self.settle();
        self.input()
    }

    fn claims(&mut self, keystroke: &Keystroke) -> bool {
        let controller = self.controller.clone();
        self.cx
            .update(|_, cx| controller.claims_keystroke(keystroke, cx))
    }

    /// Where the candidate window goes for `offset` into the composition.
    fn candidates(&mut self, offset: usize) -> Bounds<Pixels> {
        self.input_method(|surface, window, cx| {
            surface.bounds_for_range(offset..offset, Bounds::default(), window, cx)
        })
        .expect("a cursor cell")
    }

    /// Delivers the next frame and counts what waited for it. Where GPUI asks an
    /// input method about its candidates, it does so there.
    fn next_frame(&mut self) -> usize {
        self.cx.update(|window, cx| window.simulate_next_frame(cx))
    }

    /// The cell `column` cells across and `row` down, in the window.
    fn cell_at(&mut self, column: u16, row: u16) -> Bounds<Pixels> {
        let surface = self.surface();
        let cell = surface.read_with(self.cx, |surface, _| surface.cell());
        Bounds::new(
            point(cell.width * f32::from(column), cell.height * f32::from(row)),
            cell,
        )
    }
}

#[gpui::test]
fn the_input_method_reads_only_what_it_is_composing(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);
    terminal.program("scrollback is not a document");
    let read = |terminal: &mut Terminal| {
        terminal.input_method(|surface, window, cx| {
            let selected = surface.selected_text_range(false, window, cx);
            let marked = surface.marked_text_range(window, cx);
            let mut adjusted = None;
            let text = surface.text_for_range(0..9, &mut adjusted, window, cx);
            (
                selected.map(|selection| selection.range),
                marked,
                text,
                adjusted,
            )
        })
    };
    assert_eq!(read(&mut terminal), (Some(0..0), None, None, None));

    terminal.mark("にほ");

    assert_eq!(
        read(&mut terminal),
        (Some(2..2), Some(0..2), Some("にほ".to_string()), Some(0..2))
    );
    let selected = terminal.input_method(|surface, window, cx| {
        surface.replace_and_mark_text_in_range(None, "にほん", Some(1..2), window, cx);
        surface.selected_text_range(false, window, cx)
    });
    assert_eq!(
        selected.map(|UTF16Selection { range, .. }| range),
        Some(1..2)
    );
    assert_eq!(terminal.input(), "");
}

#[gpui::test]
fn a_linux_dead_key_composes_to_one_character(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);

    assert_eq!(terminal.press_down(key("dead_acute", None), false), "");
    terminal.mark("´");
    assert_eq!(terminal.composing().as_deref(), Some("´"));
    assert_eq!(terminal.input(), "");

    // The platform names the key that completes it after what it composed.
    assert_eq!(terminal.strike(key("eacute", Some("é"))), "é");
    assert_eq!(terminal.composing(), None);
    assert_eq!(terminal.release_key(key("e", Some("e"))), "");
}

#[gpui::test]
fn a_compose_key_sequence_sends_only_what_it_composes(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);

    // GPUI has nothing to show for the first steps, and names them no character.
    for step in ["multi_key", "'"] {
        terminal.mark("");
        assert_eq!(terminal.press_down(key(step, None), false), "");
    }

    assert_eq!(terminal.strike(key("eacute", Some("é"))), "é");
}

#[gpui::test]
fn a_mac_option_dead_key_composes_instead_of_sending_alt(cx: &mut TestAppContext) {
    let mut terminal = mount_on(Platform::Mac, cx);

    for (dead, accent, composed) in [(option("e", "´"), "´", "é"), (option("`", "`"), "`", "à")]
    {
        assert!(!terminal.claims(&dead));
        assert_eq!(terminal.press_down(dead, false), "");
        terminal.mark(accent);
        // The next key goes to AppKit alone, which commits.
        terminal.commit(composed);

        assert_eq!(terminal.input(), composed);
        assert_eq!(terminal.composing(), None);
    }
}

#[gpui::test]
fn a_mac_text_key_is_encoded_from_what_appkit_types(cx: &mut TestAppContext) {
    let mut terminal = mount_on(Platform::Mac, cx);
    let shifted = Keystroke {
        modifiers: Modifiers::shift(),
        ..key("a", Some("A"))
    };
    for keystroke in [
        key("a", Some("a")),
        option("b", "∫"),
        key("space", Some(" ")),
    ] {
        assert!(!terminal.claims(&keystroke), "{keystroke:?}");
    }

    for (keystroke, sent) in [
        (key("a", Some("a")), "a"),
        (shifted, "A"),
        (key("space", Some(" ")), " "),
        // Option is still Alt where the layout has no dead key.
        (option("b", "∫"), "\x1bb"),
    ] {
        assert_eq!(terminal.strike(keystroke.clone()), sent);
        assert_eq!(terminal.release_key(keystroke), "");
    }
    // Caps Lock is only in what AppKit typed.
    assert_eq!(terminal.press_down(key("q", Some("q")), false), "");
    terminal.commit("Q");
    assert_eq!(terminal.input(), "Q");

    terminal.program("\x1b[>31u");
    assert_eq!(terminal.strike(key("a", Some("a"))), "\x1b[97;;97u");
    assert_eq!(terminal.release_key(key("a", Some("a"))), "\x1b[97;1:3u");
}

#[gpui::test]
fn a_held_key_repeats_on_linux(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);
    let held = key("e", Some("e"));

    assert_eq!(terminal.strike(held.clone()), "e");
    assert_eq!(terminal.press_down(held.clone(), true), "e");
    assert_eq!(terminal.press_down(held.clone(), true), "e");

    terminal.program("\x1b[>11u");
    assert_eq!(terminal.press_down(held, true), "\x1b[101;1:2u");
}

#[gpui::test]
fn a_held_key_repeats_on_a_mac(cx: &mut TestAppContext) {
    let mut terminal = mount_on(Platform::Mac, cx);
    let held = key("e", Some("e"));
    assert_eq!(terminal.strike(held.clone()), "e");

    // With press and hold off, AppKit's view inserts each repeat itself.
    for _ in 0..2 {
        assert_eq!(terminal.press_down(held.clone(), true), "");
        terminal.commit("e");
        assert_eq!(terminal.input(), "e");
    }

    terminal.program("\x1b[>11u");
    terminal.press_down(held.clone(), true);
    terminal.commit("e");
    assert_eq!(terminal.input(), "\x1b[101;1:2u");
}

#[gpui::test]
fn a_key_released_elsewhere_is_pressed_again(cx: &mut TestAppContext) {
    let mut terminal = mount_on(Platform::Mac, cx);
    terminal.program("\x1b[>11u");
    assert_eq!(terminal.strike(key("a", Some("a"))), "\x1b[97u");

    let controller = terminal.controller.clone();
    terminal.cx.update(|window, cx| controller.blur(window, cx));
    terminal.settle();
    terminal.focus();

    assert_eq!(terminal.strike(key("a", Some("a"))), "\x1b[97u");
}

#[gpui::test]
fn a_held_key_never_opens_the_accent_picker(cx: &mut TestAppContext) {
    let mut terminal = mount_on(Platform::Mac, cx);
    let surface = terminal.surface();

    let mut input = TextInput::new(Bounds::default(), surface);

    assert!(!input.apple_press_and_hold_enabled());
}

#[gpui::test]
fn a_composition_changes_until_it_is_committed_once(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);
    for preedit in ["に", "にほ", "にほんご", "日本語"] {
        terminal.mark(preedit);
        assert_eq!(terminal.composing().as_deref(), Some(preedit));
    }
    assert_eq!(terminal.input(), "");

    terminal.commit("日本語");

    assert_eq!(terminal.input(), "日本語");
    assert_eq!(terminal.composing(), None);
}

#[gpui::test]
fn a_cancelled_composition_sends_nothing(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);
    let cancels: [fn(&mut Terminal); 3] = [
        |terminal| terminal.input_method(|surface, window, cx| surface.unmark_text(window, cx)),
        |terminal| terminal.mark(""),
        |terminal| terminal.commit(""),
    ];
    for cancel in cancels {
        terminal.compose("にほ");
        cancel(&mut terminal);

        assert_eq!(terminal.composing(), None);
        assert_eq!(terminal.input(), "");
    }
}

#[gpui::test]
fn keys_are_the_input_methods_while_it_composes(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);
    let editing = [
        key("enter", None),
        key("backspace", None),
        key("escape", None),
        key("tab", None),
        key("left", None),
        key("up", None),
        key("space", Some(" ")),
        key("a", Some("a")),
    ];
    terminal.mark("にほ");

    for keystroke in &editing {
        assert!(!terminal.claims(keystroke), "{keystroke:?}");
    }
    for keystroke in editing[..6].iter().cloned() {
        assert_eq!(terminal.press_down(keystroke, false), "");
    }
    assert_eq!(terminal.composing().as_deref(), Some("にほ"));
    // A chord the input method passed on is still the program's.
    assert_eq!(terminal.press("ctrl-c"), "\x03");

    terminal.commit("");
    assert_eq!(
        terminal.press("enter backspace up escape"),
        "\r\x7f\x1b[A\x1b"
    );
}

#[gpui::test]
fn chords_keep_their_meaning_beside_the_input_method(cx: &mut TestAppContext) {
    let mut terminal = mount_on(Platform::Mac, cx);
    terminal.controller.set_shortcuts(vec![AppShortcut {
        code: "KeyK".to_string(),
        meta: true,
        ..AppShortcut::default()
    }]);

    assert!(!terminal.claims(&Keystroke::parse("cmd-k").unwrap()));
    assert_eq!(terminal.press("cmd-k"), "");
    assert_eq!(terminal.press("ctrl-c ctrl-[ alt-left"), "\x03\x1b\x1bb");

    terminal.program("\x1b[>5u");
    assert_eq!(terminal.press("ctrl-w"), "\x1b[119;5u");
}

#[gpui::test]
fn losing_the_terminal_drops_the_composition(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);
    let controller = terminal.controller.clone();

    terminal.compose("にほ");
    terminal.cx.update(|window, cx| controller.blur(window, cx));
    terminal.settle();
    assert_eq!(terminal.composing(), None);
    terminal.focus();

    terminal.compose("にほ");
    terminal.input_method(|surface, _, _| surface.set_presented(false));
    assert_eq!(terminal.composing(), None);
    terminal.input_method(|surface, _, cx| {
        surface.set_presented(true);
        cx.notify();
    });

    terminal.compose("にほ");
    terminal.session.clear();
    terminal.settle();
    assert_eq!(terminal.composing(), None);

    assert_eq!(terminal.input(), "");
}

#[gpui::test]
fn composing_returns_to_where_the_cursor_is(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);
    terminal.fill_scrollback();
    let bottom = terminal.top_line();
    terminal.scroll(lines(3.), Modifiers::default());

    terminal.mark("に");

    assert_eq!(terminal.top_line(), bottom);
}

#[gpui::test]
fn the_candidate_window_follows_the_cursor(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);
    let home = terminal.cell_at(0, 0);
    assert_eq!(terminal.candidates(0), home);
    terminal.next_frame();

    terminal.program("ab\r\ncde");

    // GPUI is told to ask again, and is answered with the new cell.
    assert_eq!(terminal.next_frame(), 1);
    let moved = terminal.cell_at(3, 1);
    assert_eq!(terminal.candidates(0), moved);

    // Output that leaves the cursor where it was does not ask.
    terminal.program("\x1b7\x1b[Hxy\x1b8");
    assert_eq!(terminal.next_frame(), 0);

    // A change to the composition does, and candidates for a later part of it
    // sit under that part.
    terminal.mark("abcd");
    assert_eq!(terminal.next_frame(), 1);
    let start = terminal.candidates(0);
    assert_eq!(start, moved);
    assert!(terminal.candidates(2).origin.x > start.origin.x);
    assert_eq!(terminal.candidates(2).origin.y, start.origin.y);
}

#[gpui::test]
fn a_composition_stays_inside_the_right_edge(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);
    let (cols, _) = terminal.resizes()[0];
    terminal.session.resize(cols, 24).unwrap();
    terminal.program(&format!("\x1b[1;{cols}H"));
    let last = terminal.cell_at(cols - 1, 0);
    assert_eq!(terminal.candidates(0), last);

    terminal.mark("abcdefgh");

    assert!(terminal.candidates(0).origin.x < last.origin.x);
    assert!(terminal.candidates(8).origin.x <= last.right() + px(0.5));
}

/// The rectangles of `color` the window painted on the cursor's row, as the
/// cells each starts at and is wide.
fn painted_on_first_row(terminal: &mut Terminal, color: u32) -> Vec<(f32, f32, f32)> {
    let cell = terminal.cell_at(0, 0).size;
    let fill = gpui::solid_background(gpui::rgb(color));
    terminal.cx.update(|window, _| {
        let scale = window.scale_factor();
        window
            .painted_quads()
            .iter()
            .filter(|quad| quad.background == fill)
            .map(|quad| {
                let x = quad.bounds.origin.x.0 / scale;
                let y = quad.bounds.origin.y.0 / scale;
                let width = quad.bounds.size.width.0 / scale;
                let height = quad.bounds.size.height.0 / scale;
                (
                    (x / f32::from(cell.width)).round(),
                    (width / f32::from(cell.width)).round(),
                    y + height,
                )
            })
            .filter(|(_, _, bottom)| *bottom <= f32::from(cell.height) + 0.5)
            .collect()
    })
}

#[gpui::test]
fn the_composition_is_underlined_over_the_cursor(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);
    terminal.program("$ ");
    let screen = terminal.session.screen().unwrap();
    let foreground = u32::from_be_bytes([
        0,
        screen.foreground.r,
        screen.foreground.g,
        screen.foreground.b,
    ]);
    let underlines = |terminal: &mut Terminal| {
        painted_on_first_row(terminal, foreground)
            .into_iter()
            .map(|(column, width, _)| (column, width))
            .filter(|(_, width)| *width > 1.)
            .collect::<Vec<_>>()
    };
    assert_eq!(underlines(&mut terminal), []);

    terminal.mark("abcd");

    let [(column, width)] = underlines(&mut terminal)[..] else {
        panic!("one underline");
    };
    assert_eq!(column, 2.);
    assert!(width >= 2., "{width}");
    // The terminal's own cells are as they were.
    assert_eq!(terminal.top_line(), "$");

    terminal.commit("abcd");
    assert_eq!(underlines(&mut terminal), []);
}
