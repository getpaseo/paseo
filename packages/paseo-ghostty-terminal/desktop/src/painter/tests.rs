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
    // line through it takes the same one. High-contrast ink and paper keep both
    // inverse and faint above the minimum contrast floor so exact values hold.
    let row =
        fixture.first_row("\x1b[9;38;2;250;230;200;48;2;0;20;60m\x1b[7mi\x1b[27;2mf\x1b[22;8mh");

    let inked: Vec<_> = row
        .backgrounds
        .iter()
        .map(|fill| (fill.columns.clone(), fill.color))
        .collect();
    let (ink, paper) = (
        Rgb {
            r: 250,
            g: 230,
            b: 200,
        },
        Rgb { r: 0, g: 20, b: 60 },
    );
    assert_eq!(inked, [(0..1, ink), (1..3, paper)]);
    // Invisible text keeps its fill and has no glyph.
    assert_eq!(runs(&row), [(0, "i"), (1, "f")]);
    let halfway = Rgb {
        r: 125,
        g: 125,
        b: 130,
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

fn wcag_contrast(a: Rgb, b: Rgb) -> f64 {
    let luminance = |color: Rgb| {
        let linear = |channel: u8| {
            let srgb = f64::from(channel) / 255.0;
            if srgb <= 0.04045 {
                srgb / 12.92
            } else {
                ((srgb + 0.055) / 1.055).powf(2.4)
            }
        };
        0.2126 * linear(color.r) + 0.7152 * linear(color.g) + 0.0722 * linear(color.b)
    };
    let (l1, l2) = (luminance(a), luminance(b));
    if l1 < l2 {
        (l2 + 0.05) / (l1 + 0.05)
    } else {
        (l1 + 0.05) / (l2 + 0.05)
    }
}

fn light_palette() -> Palette {
    let mut ansi = Palette::default().ansi;
    ansi[0] = Rgb {
        r: 0x18,
        g: 0x18,
        b: 0x1b,
    };
    ansi[3] = Rgb {
        r: 0xca,
        g: 0x8a,
        b: 0x04,
    };
    ansi[7] = Rgb {
        r: 0xff,
        g: 0xff,
        b: 0xff,
    };
    ansi[15] = Rgb {
        r: 0xfa,
        g: 0xfa,
        b: 0xfa,
    };
    Palette {
        foreground: Rgb {
            r: 0x18,
            g: 0x18,
            b: 0x1b,
        },
        background: Rgb {
            r: 0xff,
            g: 0xff,
            b: 0xff,
        },
        ansi,
        ..Palette::default()
    }
}

fn dark_palette() -> Palette {
    let mut ansi = Palette::default().ansi;
    ansi[0] = Rgb {
        r: 0x14,
        g: 0x17,
        b: 0x16,
    };
    ansi[7] = Rgb {
        r: 0xd4,
        g: 0xd4,
        b: 0xd8,
    };
    ansi[15] = Rgb {
        r: 0xf0,
        g: 0xf0,
        b: 0xf2,
    };
    Palette {
        foreground: Rgb {
            r: 0xfa,
            g: 0xfa,
            b: 0xfa,
        },
        background: Rgb {
            r: 0x18,
            g: 0x1b,
            b: 0x1a,
        },
        ansi,
        ..Palette::default()
    }
}

#[gpui::test]
fn low_contrast_text_is_raised_to_wcag_aa_in_light_and_dark_themes(cx: &mut TestAppContext) {
    let mut fixture = Fixture::new(cx);
    let light = light_palette();
    fixture.terminal.set_palette(&light).unwrap();

    // Strikethrough exposes each cell's painted foreground color in `decorations`.
    let row =
        fixture.first_row("\x1b[9;37mWHITE TEXT\x1b[0m \x1b[9;97mB\x1b[0m \x1b[9;33mY\x1b[0m");
    assert_eq!(runs(&row), [(0, "WHITE TEXT"), (11, "B"), (13, "Y")]);
    let light_columns: Vec<_> = row
        .decorations
        .iter()
        .map(|decoration| decoration.columns.clone())
        .collect();
    assert_eq!(light_columns, [0..10, 11..12, 13..14]);
    for decoration in &row.decorations {
        let ratio = wcag_contrast(decoration.color, light.background);
        assert!(
            ratio >= 4.5,
            "light text {:?} on {:?} had contrast {ratio:.2}",
            decoration.color,
            light.background
        );
    }

    let dark = dark_palette();
    fixture.terminal.set_palette(&dark).unwrap();
    let rows = fixture.prepare("\r\n\x1b[9;30mK\x1b[0m\x1b[9;37mW\x1b[0m\x1b[9;97mB\x1b[0m");
    let colors: Vec<_> = rows[1]
        .decorations
        .iter()
        .map(|decoration| (decoration.columns.clone(), decoration.color))
        .collect();
    let dark_black_ratio = wcag_contrast(colors[0].1, dark.background);
    assert!(
        dark_black_ratio >= 4.5,
        "dark ANSI black {:?} on {:?} had contrast {dark_black_ratio:.2}",
        colors[0].1,
        dark.background
    );
    assert_eq!(colors[1], (1..2, dark.ansi[7]));
    assert_eq!(colors[2], (2..3, dark.ansi[15]));
}

#[gpui::test]
fn white_cell_backgrounds_and_box_block_powerline_glyphs_keep_palette_colors(
    cx: &mut TestAppContext,
) {
    let mut fixture = Fixture::new(cx);
    let light = light_palette();
    fixture.terminal.set_palette(&light).unwrap();

    let row = fixture.first_row("\x1b[9;30;47mA\x1b[0m\x1b[37m│█\x1b[9m\u{e0b0}\x1b[0m");
    assert_eq!(
        row.backgrounds,
        [Fill {
            columns: 0..1,
            color: light.ansi[7]
        }]
    );
    assert!(wcag_contrast(row.decorations[0].color, light.ansi[7]) >= 4.5);
    assert_eq!(row.sprites[0].color, light.ansi[7]);
    assert_eq!(row.sprites[1].color, light.ansi[7]);
    assert_eq!(row.decorations[1].color, light.ansi[7]);
}

#[gpui::test]
fn faint_low_contrast_text_uses_half_minimum_contrast(cx: &mut TestAppContext) {
    let mut fixture = Fixture::new(cx);
    let light = light_palette();
    fixture.terminal.set_palette(&light).unwrap();

    let row = fixture.first_row("\x1b[9;37mN\x1b[2mF\x1b[0m");
    let normal_ratio = wcag_contrast(row.decorations[0].color, light.background);
    let faint_ratio = wcag_contrast(row.decorations[1].color, light.background);

    assert!(normal_ratio >= 4.5, "normal ratio was {normal_ratio:.2}");
    assert!(faint_ratio >= 2.25, "faint ratio was {faint_ratio:.2}");
    assert!(
        faint_ratio < normal_ratio,
        "faint ({faint_ratio:.2}) should stay dimmer than normal ({normal_ratio:.2})"
    );
}
