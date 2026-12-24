//! Links under the pointer of a mounted terminal. The test stands in for JS,
//! which is told the hovered line and answers with the links in it.

use gpui::{Modifiers, MouseButton, ScrollDelta};
use paseo_ghostty_vt::Palette;

use super::pointer::{at, past};
use super::*;
use crate::controller::LineLink;

const SHIFT: Modifiers = Modifiers {
    shift: true,
    control: false,
    alt: false,
    platform: false,
    function: false,
};
const CONTROL: Modifiers = Modifiers {
    control: true,
    shift: false,
    ..SHIFT
};
const COMMAND: Modifiers = Modifiers {
    platform: true,
    shift: false,
    ..SHIFT
};

struct Line {
    id: i32,
    text: String,
    hyperlinks: Vec<LineLink>,
}

/// An underline as `(row, first column, columns)`.
type Underline = (i32, i32, i32);

impl Terminal<'_> {
    fn hover(&mut self, column: u16, row: u16) {
        let position = at(self, column, row);
        self.move_to(position, None, Modifiers::default());
    }

    /// The lines JS was told of since this was last asked.
    fn lines(&mut self) -> Vec<Line> {
        let mut lines = Vec::new();
        self.outputs.borrow_mut().retain(|output| match output {
            Output::LinkLine {
                line,
                text,
                hyperlinks,
            } => {
                lines.push(Line {
                    id: *line,
                    text: text.clone(),
                    hyperlinks: hyperlinks.clone(),
                });
                false
            }
            _ => true,
        });
        lines
    }

    /// The links JS was asked to open, as `(line, offset, side)`.
    fn opened(&mut self) -> Vec<(i32, i32, bool)> {
        let mut opened = Vec::new();
        self.outputs.borrow_mut().retain(|output| match output {
            Output::LinkActivate { line, offset, side } => {
                opened.push((*line, *offset, *side));
                false
            }
            _ => true,
        });
        opened
    }

    /// JS answers with the links of `line`, as UTF-16 offsets into its text.
    fn found(&mut self, line: i32, links: &[(i32, i32)]) {
        let spans: Vec<i32> = links
            .iter()
            .flat_map(|&(start, end)| [start, end])
            .collect();
        let controller = self.controller.clone();
        self.cx
            .update(|_, cx| controller.set_links(line, &spans, cx));
        self.settle();
    }

    /// Hovers a cell and links `needle` in the line told of.
    fn link(&mut self, column: u16, row: u16, needle: &str) -> i32 {
        self.hover(column, row);
        let line = self.lines().pop().expect("a hovered line");
        let start = line.text[..line.text.find(needle).unwrap()]
            .encode_utf16()
            .count() as i32;
        let end = start + needle.encode_utf16().count() as i32;
        self.found(line.id, &[(start, end)]);
        line.id
    }

    fn underlines(&mut self) -> Vec<Underline> {
        let cell = self
            .node
            .read_with(self.cx, |node, cx| node.surface.read(cx).cell());
        let ink = gpui::solid_background(crate::painter::color(Palette::default().foreground));
        let (quads, scale) = self
            .cx
            .update(|window, _| (window.painted_quads(), window.scale_factor()));
        let (width, height) = (
            f32::from(cell.width) * scale,
            f32::from(cell.height) * scale,
        );
        let mut underlines: Vec<Underline> = quads
            .iter()
            .filter(|quad| quad.background == ink)
            .filter(|quad| quad.bounds.size.height.0 < height / 4.)
            .filter(|quad| quad.bounds.size.width.0 > width / 2.)
            .map(|quad| {
                (
                    (quad.bounds.origin.y.0 / height) as i32,
                    (quad.bounds.origin.x.0 / width).round() as i32,
                    (quad.bounds.size.width.0 / width).round() as i32,
                )
            })
            .collect();
        underlines.sort_unstable();
        underlines
    }
}

fn osc8(uri: &str, text: &str) -> String {
    format!("\x1b]8;;{uri}\x1b\\{text}\x1b]8;;\x1b\\")
}

#[gpui::test]
fn the_hovered_line_is_told_once_with_its_osc_8_links(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);
    terminal.program(&format!(
        "é 👩 {} end\r\nnext",
        osc8("https://a.example", "docs")
    ));

    terminal.hover(0, 0);
    let lines = terminal.lines();
    assert_eq!(lines.len(), 1);
    assert_eq!(lines[0].text, "é 👩 docs end");
    // Offsets count UTF-16 code units, as JS does.
    assert_eq!(
        lines[0].hyperlinks,
        [LineLink {
            uri: "https://a.example".to_string(),
            start: 5,
            end: 9
        }]
    );

    terminal.hover(7, 0);
    assert!(terminal.lines().is_empty());
    terminal.hover(0, 1);
    assert_eq!(terminal.lines()[0].text, "next");
}

#[gpui::test]
fn the_link_under_the_pointer_is_underlined_across_rows_and_wide_cells(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);
    terminal.session.resize(10, 6).unwrap();
    terminal.program("\x1b[?25lsee src/漢字file.ts here");

    terminal.hover(0, 0);
    let line = terminal.lines().pop().unwrap();
    // "src/漢字file.ts"
    terminal.found(line.id, &[(4, 17)]);
    assert!(terminal.underlines().is_empty(), "the pointer is beside it");

    terminal.hover(5, 0);
    // Columns 4..10 of the first row, the wide pair ending it, then the rest.
    assert_eq!(terminal.underlines(), [(0, 4, 6), (1, 0, 9)]);
    assert!(terminal.lines().is_empty(), "the line is the same");

    terminal.hover(2, 2);
    assert!(terminal.underlines().is_empty());
}

#[gpui::test]
fn leaving_the_grid_drops_the_link(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);
    terminal.program("\x1b[?25ladocs");
    terminal.link(1, 0, "docs");
    assert_eq!(terminal.underlines(), [(0, 1, 4)]);

    terminal.move_to(point(px(900.), px(5.)), None, Modifiers::default());

    assert!(terminal.underlines().is_empty());
}

#[gpui::test]
fn a_click_on_a_link_opens_it(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);
    terminal.program("go docs now");
    let line = terminal.link(4, 0, "docs");

    let on = at(&mut terminal, 4, 0);
    terminal.click(on, 1, Modifiers::default());
    assert_eq!(terminal.opened(), [(line, 3, false)]);
    terminal.click(on, 1, CONTROL);
    assert_eq!(terminal.opened(), [(line, 3, true)]);
    terminal.click(on, 1, SHIFT);
    assert_eq!(terminal.opened(), [(line, 3, false)]);

    let beside = at(&mut terminal, 1, 0);
    terminal.click(beside, 1, Modifiers::default());
    for button in [MouseButton::Right, MouseButton::Middle] {
        terminal.down(on, button, 1, Modifiers::default());
        terminal.up(on, button, Modifiers::default());
    }
    assert!(terminal.opened().is_empty());
}

#[gpui::test]
fn command_click_opens_to_the_side_on_macos_and_control_click_does_not_open(
    cx: &mut TestAppContext,
) {
    let mut terminal = mount_on(Platform::Mac, cx);
    terminal.program("docs");
    let line = terminal.link(1, 0, "docs");
    let on = at(&mut terminal, 1, 0);

    terminal.click(on, 1, COMMAND);
    assert_eq!(terminal.opened(), [(line, 0, true)]);
    // It asks for the context menu.
    terminal.click(on, 1, CONTROL);
    assert!(terminal.opened().is_empty());
}

#[gpui::test]
fn dragging_across_a_link_selects_it_instead(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);
    terminal.program("go docs now");
    terminal.link(4, 0, "docs");

    let (from, to) = (at(&mut terminal, 3, 0), past(&mut terminal, 6, 0));
    terminal.drag(from, to, Modifiers::default());

    assert_eq!(terminal.selected().as_deref(), Some("docs"));
    assert!(terminal.opened().is_empty());
}

#[gpui::test]
fn a_program_tracking_the_mouse_gets_the_click_and_the_link_still_opens(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);
    terminal.program("\x1b[?1000h\x1b[?1006hdocs");
    let line = terminal.link(1, 0, "docs");
    terminal.input();

    let on = at(&mut terminal, 1, 0);
    terminal.click(on, 1, Modifiers::default());

    assert_eq!(terminal.input(), "\x1b[<0;2;1M\x1b[<0;2;1m");
    assert_eq!(terminal.opened(), [(line, 0, false)]);
}

#[gpui::test]
fn a_drag_over_a_link_does_not_open_it_under_a_program_tracking_the_mouse(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);
    terminal.program("\x1b[?1002h\x1b[?1006hdocs");
    terminal.link(0, 0, "docs");

    let (from, to) = (at(&mut terminal, 0, 0), at(&mut terminal, 3, 0));
    terminal.drag(from, to, Modifiers::default());
    assert!(terminal.opened().is_empty());

    // Back on the cell it began on, the press has still been a drag.
    terminal.down(from, MouseButton::Left, 1, Modifiers::default());
    terminal.move_to(to, Some(MouseButton::Left), Modifiers::default());
    terminal.move_to(from, Some(MouseButton::Left), Modifiers::default());
    terminal.up(from, MouseButton::Left, Modifiers::default());
    assert!(terminal.opened().is_empty());
}

#[gpui::test]
fn output_that_changes_the_hovered_line_drops_its_links(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);
    terminal.program("\x1b[?25ldocs\r\nother");
    let line = terminal.link(1, 0, "docs");

    terminal.program("\x1b[2;1Helsewhere");
    assert_eq!(terminal.underlines(), [(0, 0, 4)]);
    assert!(terminal.lines().is_empty());

    // An unfinished frame (DEC 2026) is not on screen yet.
    terminal.program("\x1b[?2026h\x1b[1;1Hnews");
    assert_eq!(terminal.underlines(), [(0, 0, 4)]);
    assert!(terminal.lines().is_empty());

    terminal.program("\x1b[?2026l");
    assert!(terminal.underlines().is_empty());
    let changed = terminal.lines().pop().unwrap();
    assert_eq!(changed.text, "news");
    assert_ne!(changed.id, line);

    // An answer about the line that is gone changes nothing.
    terminal.found(line, &[(0, 4)]);
    assert!(terminal.underlines().is_empty());
    let on = at(&mut terminal, 1, 0);
    terminal.click(on, 1, Modifiers::default());
    assert!(terminal.opened().is_empty());
}

#[gpui::test]
fn scrolling_and_clearing_drop_the_link(cx: &mut TestAppContext) {
    let mut terminal = mount(cx);
    terminal.fill_scrollback();
    terminal.program("\x1b[?25l\x1b[Hdocs");
    terminal.link(1, 0, "docs");
    assert_eq!(terminal.underlines(), [(0, 0, 4)]);

    terminal.scroll(ScrollDelta::Lines(point(0., 3.)), Modifiers::default());
    assert!(terminal.underlines().is_empty());
    assert_ne!(terminal.lines().pop().unwrap().text, "docs");

    terminal.scroll(ScrollDelta::Lines(point(0., -3.)), Modifiers::default());
    terminal.link(2, 0, "docs");
    assert_eq!(terminal.underlines(), [(0, 0, 4)]);
    terminal.session.clear();
    terminal.settle();
    assert!(terminal.underlines().is_empty());
}
