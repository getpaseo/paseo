use gpui::{TestAppContext, VisualTestContext};
use paseo_ghostty_vt::{CursorPosition, CursorStyle, Palette, Terminal, Underline};

use super::row::{DecorationKind, Fill, RowLayout};
use super::sprites::Shape;
use super::*;
use crate::session::tests::options;

/// A terminal and the painter showing it.
struct Fixture<'a> {
    terminal: Terminal,
    screen: Option<Arc<Screen>>,
    painter: Painter,
    cx: &'a mut VisualTestContext,
}

impl<'a> Fixture<'a> {
    fn new(cx: &'a mut TestAppContext) -> Self {
        Fixture {
            terminal: Terminal::new(options()).unwrap(),
            screen: None,
            painter: Painter::default(),
            cx: cx.add_empty_window(),
        }
    }

    fn prepare(&mut self, output: &str) -> Vec<Rc<RowLayout>> {
        self.terminal.write(output.as_bytes());
        let prepared = self.painted(Highlight::default());
        prepared.rows.into_iter().map(|row| row.layout).collect()
    }

    fn painted(&mut self, highlight: Highlight) -> Prepared {
        let has_selection = self.terminal.selection().is_active();
        let matches = self.terminal.search().results().viewport;
        let mut frame = self.terminal.frame().unwrap();
        let previous = self.screen.as_ref();
        let screen = Screen::capture(
            &mut frame,
            previous,
            highlight,
            has_selection,
            Some(&matches),
        );
        self.screen = Some(screen.clone());
        let painter = &mut self.painter;
        self.cx.update(|window, _| painter.prepare(&screen, window))
    }

    fn first_row(&mut self, output: &str) -> Rc<RowLayout> {
        self.prepare(output).remove(0)
    }
}

/// The lines whose layout is not the one any line had before.
fn relaid(before: &[Rc<RowLayout>], after: &[Rc<RowLayout>]) -> Vec<usize> {
    (0..after.len())
        .filter(|line| !before.iter().any(|old| Rc::ptr_eq(old, &after[*line])))
        .collect()
}

/// The shaped runs of a row as (column, text).
fn runs(row: &RowLayout) -> Vec<(u16, &str)> {
    row.text
        .iter()
        .map(|text| (text.column, text.line.text.as_ref()))
        .collect()
}

#[gpui::test]
fn only_changed_rows_are_laid_out_again(cx: &mut TestAppContext) {
    let mut fixture = Fixture::new(cx);
    let first = fixture.prepare("one\r\ntwo\r\nthree");

    let second = fixture.prepare("\x1b[2;1HTWO");

    assert_eq!(relaid(&first, &second), [1]);
}

#[gpui::test]
fn scrolled_rows_keep_their_layouts(cx: &mut TestAppContext) {
    let mut fixture = Fixture::new(cx);
    let lines: Vec<String> = (0..24).map(|line| format!("line {line}")).collect();
    let first = fixture.prepare(&lines.join("\r\n"));

    let second = fixture.prepare("\r\nnext");

    assert_eq!(relaid(&first, &second), [23]);
    assert!(Rc::ptr_eq(&second[0], &first[1]));
}

#[gpui::test]
fn a_new_font_or_background_lays_out_every_row_again(cx: &mut TestAppContext) {
    let mut fixture = Fixture::new(cx);
    let first = fixture.prepare("text");

    assert!(fixture.painter.set_font(FontSpec {
        family: String::new(),
        size: 20.,
    }));
    let resized = fixture.prepare("");
    assert_eq!(relaid(&first, &resized).len(), 24);

    let palette = Palette {
        background: Rgb { r: 9, g: 9, b: 9 },
        ..Palette::default()
    };
    fixture.terminal.set_palette(&palette).unwrap();
    let themed = fixture.prepare("");
    assert_eq!(relaid(&resized, &themed).len(), 24);
}

#[gpui::test]
fn fills_merge_along_a_row_and_never_across_rows(cx: &mut TestAppContext) {
    let mut fixture = Fixture::new(cx);
    let red = Palette::default().ansi[1];
    let green = Palette::default().ansi[2];

    let rows = fixture.prepare("\x1b[41mab\x1b[1mc\x1b[42md\r\n\x1b[41mabc");

    assert_eq!(
        rows[0].backgrounds,
        [
            Fill {
                columns: 0..3,
                color: red
            },
            Fill {
                columns: 3..4,
                color: green
            },
        ]
    );
    assert_eq!(
        rows[1].backgrounds,
        [Fill {
            columns: 0..3,
            color: red
        }]
    );
}

#[gpui::test]
fn narrow_text_shapes_in_runs_of_one_style(cx: &mut TestAppContext) {
    let mut fixture = Fixture::new(cx);

    let row = fixture.first_row("hello world \x1b[1mbold\x1b[0m   ");

    assert_eq!(runs(&row), [(0, "hello world"), (12, "bold")]);
}

#[gpui::test]
fn wide_characters_and_clusters_are_shaped_at_their_own_column(cx: &mut TestAppContext) {
    let mut fixture = Fixture::new(cx);

    let row = fixture.first_row("ab日c👩🏽\u{200d}💻de\u{301}f");

    assert_eq!(
        runs(&row),
        [
            (0, "ab"),
            (2, "日"),
            (4, "c"),
            (5, "👩🏽\u{200d}💻"),
            (7, "d"),
            (8, "e\u{301}"),
            (9, "f"),
        ]
    );
}

#[gpui::test]
fn box_and_block_characters_are_not_shaped(cx: &mut TestAppContext) {
    let mut fixture = Fixture::new(cx);

    let row = fixture.first_row("a│█b");

    let sprites: Vec<(u16, Shape)> = row
        .sprites
        .iter()
        .map(|sprite| (sprite.column, sprite.shape))
        .collect();
    let shape = |glyph| Shape::of(glyph).unwrap();
    assert_eq!(sprites, [(1, shape('│')), (2, shape('█'))]);
    assert_eq!(runs(&row), [(0, "a"), (3, "b")]);
}

#[gpui::test]
fn decorations_merge_per_kind(cx: &mut TestAppContext) {
    let mut fixture = Fixture::new(cx);

    let row = fixture.first_row("\x1b[4;9;53mab\x1b[24mc\x1b[0;4:3md");

    let decorations: Vec<_> = row
        .decorations
        .iter()
        .map(|decoration| (decoration.kind, decoration.columns.clone()))
        .collect();
    assert_eq!(
        decorations,
        [
            (DecorationKind::Underline(Underline::Single), 0..2),
            (DecorationKind::Strikethrough, 0..3),
            (DecorationKind::Overline, 0..3),
            (DecorationKind::Underline(Underline::Curly), 3..4),
        ]
    );
}

#[gpui::test]
fn inverse_faint_and_invisible_change_what_is_drawn(cx: &mut TestAppContext) {
    let mut fixture = Fixture::new(cx);

    // Struck through, because a prepared line keeps its colors to itself and a
    // line through it takes the same one.
    let row =
        fixture.first_row("\x1b[9;38;2;200;100;0;48;2;0;100;200m\x1b[7mi\x1b[27;2mf\x1b[22;8mh");

    let inked: Vec<_> = row
        .backgrounds
        .iter()
        .map(|fill| (fill.columns.clone(), fill.color))
        .collect();
    let (ink, paper) = (
        Rgb {
            r: 200,
            g: 100,
            b: 0,
        },
        Rgb {
            r: 0,
            g: 100,
            b: 200,
        },
    );
    assert_eq!(inked, [(0..1, ink), (1..3, paper)]);
    // Invisible text keeps its fill and has no glyph.
    assert_eq!(runs(&row), [(0, "i"), (1, "f")]);
    let halfway = Rgb {
        r: 100,
        g: 100,
        b: 100,
    };
    let colors: Vec<_> = row
        .decorations
        .iter()
        .map(|decoration| (decoration.columns.clone(), decoration.color))
        .collect();
    assert_eq!(colors, [(0..1, paper), (1..2, halfway)]);
}

#[test]
fn the_cursor_mark_follows_the_program_and_focus() {
    let mut terminal = Terminal::new(options()).unwrap();
    let mut cursor = |output: &str| {
        terminal.write(output.as_bytes());
        terminal.frame().unwrap().cursor()
    };
    let position = CursorPosition {
        column: 2,
        row: 0,
        on_wide_tail: false,
    };
    let steady = |style| {
        Some(CursorMark {
            style,
            position,
            blinks: false,
        })
    };
    cursor("ab");

    for (decscusr, style) in [
        ("\x1b[2 q", CursorStyle::Block),
        ("\x1b[4 q", CursorStyle::Underline),
        ("\x1b[6 q", CursorStyle::Bar),
    ] {
        let program = cursor(decscusr);
        assert_eq!(cursor_mark(&program, true), steady(style));
        assert_eq!(
            cursor_mark(&program, false),
            steady(CursorStyle::HollowBlock)
        );
    }

    let blinking = cursor("\x1b[5 q");
    assert_eq!(
        cursor_mark(&blinking, true),
        Some(CursorMark {
            style: CursorStyle::Bar,
            position,
            blinks: true,
        })
    );
    assert_eq!(
        cursor_mark(&blinking, false),
        steady(CursorStyle::HollowBlock)
    );

    let hidden = cursor("\x1b[?25l");
    assert_eq!(cursor_mark(&hidden, true), None);
    assert_eq!(cursor_mark(&hidden, false), None);
}

#[gpui::test]
fn a_selection_is_painted_without_shaping_its_rows_again(cx: &mut TestAppContext) {
    let mut fixture = Fixture::new(cx);
    let ink = Rgb { r: 1, g: 2, b: 3 };
    let highlight = Highlight {
        background: 0x3300_0000,
        foreground: Some(ink),
        ..Highlight::default()
    };
    fixture
        .terminal
        .write("a│ \x1b[4mb\x1b[0m\r\n漢字".as_bytes());
    let unselected = fixture.painted(highlight).rows;
    let rows: Vec<Rc<RowLayout>> = unselected.into_iter().map(|row| row.layout).collect();

    fixture.terminal.selection().select_all();
    let selected = fixture.painted(highlight);

    assert_eq!(
        selected.selection_quads().collect::<Vec<_>>(),
        [(0..80, 0), (0..4, 1)]
    );
    for (line, row) in selected.rows.iter().enumerate() {
        assert!(Rc::ptr_eq(&row.layout, &rows[line]), "line {line}");
        assert_eq!(row.selected.is_some(), line < 2, "line {line}");
    }
    let recolored = selected.rows[0].selected.as_ref().unwrap();
    assert_eq!(runs(recolored), runs(&rows[0]));
    assert_eq!(recolored.sprites[0].column, rows[0].sprites[0].column);
    assert_eq!(recolored.sprites[0].color, ink);
    assert_eq!(recolored.decorations[0].color, ink);

    // Selecting again finds the layouts already made.
    fixture.terminal.selection().clear();
    let cleared = fixture.painted(highlight);
    assert_eq!(cleared.selection_quads().count(), 0);
    fixture.terminal.selection().select_all();
    let again = fixture.painted(highlight);
    assert!(Rc::ptr_eq(
        again.rows[0].selected.as_ref().unwrap(),
        recolored
    ));
}

#[gpui::test]
fn matches_are_highlighted_without_shaping_their_rows_again(cx: &mut TestAppContext) {
    let mut fixture = Fixture::new(cx);
    let before = fixture.prepare("hay needle\r\n漢字 needle");

    fixture.terminal.search().set_query("needle").unwrap();
    let found = fixture.painted(Highlight::default());

    assert_eq!(found.screen.matches.len(), 2);
    for (line, row) in found.rows.iter().enumerate() {
        assert!(Rc::ptr_eq(&row.layout, &before[line]), "line {line}");
    }
}
