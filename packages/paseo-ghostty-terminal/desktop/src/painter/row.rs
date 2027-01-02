//! Lays out one row: what to fill, which glyphs to shape and where. A layout
//! does not know which line it is on, so it survives scrolling.

use std::ops::Range;

use gpui::{rgb, Hsla, Pixels, ShapedLine, TextRun, WindowTextSystem};
use paseo_ghostty_vt::{CellWidth, Rgb, Underline};

use super::metrics::Metrics;
use super::sprites::Shape;
use crate::screen::{Row, ScreenCell};

/// Columns filled with one color.
#[derive(Debug, PartialEq)]
pub struct Fill {
    pub columns: Range<u16>,
    pub color: Rgb,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum DecorationKind {
    Underline(Underline),
    Strikethrough,
    Overline,
}

#[derive(Debug, PartialEq)]
pub struct Decoration {
    pub columns: Range<u16>,
    pub kind: DecorationKind,
    pub color: Rgb,
}

/// A cell drawn by [`super::sprites`] instead of the font.
#[derive(Debug, PartialEq)]
pub struct Sprite {
    pub column: u16,
    pub shape: Shape,
    pub color: Rgb,
}

/// Glyphs shaped together, starting at `column`.
#[derive(Debug)]
pub struct Text {
    pub column: u16,
    pub line: ShapedLine,
}

#[derive(Debug, Default)]
pub struct RowLayout {
    pub backgrounds: Vec<Fill>,
    pub sprites: Vec<Sprite>,
    pub text: Vec<Text>,
    pub decorations: Vec<Decoration>,
}

/// Minimum WCAG AA foreground-to-background contrast ratio for terminal text.
const MINIMUM_CONTRAST_RATIO: f64 = 4.5;

pub fn color(color: Rgb) -> Hsla {
    rgb(u32::from_be_bytes([0, color.r, color.g, color.b])).into()
}

fn relative_luminance(color: Rgb) -> f64 {
    let linear = |channel: u8| {
        let srgb = f64::from(channel) / 255.0;
        if srgb <= 0.04045 {
            srgb / 12.92
        } else {
            ((srgb + 0.055) / 1.055).powf(2.4)
        }
    };
    0.2126 * linear(color.r) + 0.7152 * linear(color.g) + 0.0722 * linear(color.b)
}

fn luminance_contrast_ratio(l1: f64, l2: f64) -> f64 {
    if l1 < l2 {
        (l2 + 0.05) / (l1 + 0.05)
    } else {
        (l1 + 0.05) / (l2 + 0.05)
    }
}

fn reduce_luminance(bg_luminance: f64, mut fg: Rgb, ratio: f64) -> Rgb {
    let mut cr = luminance_contrast_ratio(relative_luminance(fg), bg_luminance);
    while cr < ratio && (fg.r > 0 || fg.g > 0 || fg.b > 0) {
        fg.r = fg.r.saturating_sub((f64::from(fg.r) * 0.1).ceil() as u8);
        fg.g = fg.g.saturating_sub((f64::from(fg.g) * 0.1).ceil() as u8);
        fg.b = fg.b.saturating_sub((f64::from(fg.b) * 0.1).ceil() as u8);
        cr = luminance_contrast_ratio(relative_luminance(fg), bg_luminance);
    }
    fg
}

fn increase_luminance(bg_luminance: f64, mut fg: Rgb, ratio: f64) -> Rgb {
    let mut cr = luminance_contrast_ratio(relative_luminance(fg), bg_luminance);
    while cr < ratio && (fg.r < u8::MAX || fg.g < u8::MAX || fg.b < u8::MAX) {
        fg.r =
            fg.r.saturating_add((f64::from(u8::MAX - fg.r) * 0.1).ceil() as u8);
        fg.g =
            fg.g.saturating_add((f64::from(u8::MAX - fg.g) * 0.1).ceil() as u8);
        fg.b =
            fg.b.saturating_add((f64::from(u8::MAX - fg.b) * 0.1).ceil() as u8);
        cr = luminance_contrast_ratio(relative_luminance(fg), bg_luminance);
    }
    fg
}

/// Steps foreground luminance darker or lighter until it meets `ratio` against `bg`, matching
/// xterm.js's `ensureContrastRatio`.
fn ensure_contrast_ratio(bg: Rgb, fg: Rgb, ratio: f64) -> Rgb {
    let bg_luminance = relative_luminance(bg);
    let fg_luminance = relative_luminance(fg);
    if luminance_contrast_ratio(bg_luminance, fg_luminance) >= ratio {
        return fg;
    }

    let prefer_darker = fg_luminance < bg_luminance;
    let primary = if prefer_darker {
        reduce_luminance(bg_luminance, fg, ratio)
    } else {
        increase_luminance(bg_luminance, fg, ratio)
    };
    let primary_ratio = luminance_contrast_ratio(bg_luminance, relative_luminance(primary));
    if primary_ratio >= ratio {
        return primary;
    }

    let fallback = if prefer_darker {
        increase_luminance(bg_luminance, fg, ratio)
    } else {
        reduce_luminance(bg_luminance, fg, ratio)
    };
    let fallback_ratio = luminance_contrast_ratio(bg_luminance, relative_luminance(fallback));
    if primary_ratio > fallback_ratio {
        primary
    } else {
        fallback
    }
}

/// Powerline and box-drawing/block glyphs act like background shapes and keep exact palette colors,
/// matching xterm.js's `treatGlyphAsBackgroundColor`.
fn is_contrast_excluded_glyph(text: &str) -> bool {
    only_character(text)
        .is_some_and(|glyph| matches!(u32::from(glyph), 0x2500..=0x259F | 0xE0A4..=0xE0D6))
}

/// The text color and fill of a cell, with inverse, faint, and minimum contrast applied.
pub fn cell_colors(cell: &ScreenCell<'_>, default_background: Rgb) -> (Rgb, Option<Rgb>) {
    let mut text = cell.foreground;
    let mut fill = cell.background;
    if cell.style.inverse {
        text = fill.unwrap_or(default_background);
        fill = Some(cell.foreground);
    }
    let under = fill.unwrap_or(default_background);
    if cell.style.faint {
        let mix = |a: u8, b: u8| ((u16::from(a) + u16::from(b)) / 2) as u8;
        text = Rgb {
            r: mix(text.r, under.r),
            g: mix(text.g, under.g),
            b: mix(text.b, under.b),
        };
    }
    if !is_contrast_excluded_glyph(cell.text) {
        let ratio = if cell.style.faint {
            MINIMUM_CONTRAST_RATIO / 2.0
        } else {
            MINIMUM_CONTRAST_RATIO
        };
        text = ensure_contrast_ratio(under, text, ratio);
    }
    (text, fill)
}

/// What a cell puts on top of its fill.
pub enum Content<'a> {
    /// Nothing: an empty cell, a space or invisible text.
    Blank,
    /// Drawn by [`super::sprites`].
    Sprite(Shape),
    /// Drawn by the font.
    Text(&'a str),
}

impl<'a> Content<'a> {
    pub fn of(cell: &ScreenCell<'a>) -> Content<'a> {
        if cell.style.invisible {
            return Content::Blank;
        }
        match cell.text {
            "" | " " => Content::Blank,
            text => only_character(text)
                .and_then(Shape::of)
                .map_or(Content::Text(text), Content::Sprite),
        }
    }
}

fn only_character(text: &str) -> Option<char> {
    let mut characters = text.chars();
    characters.next().filter(|_| characters.next().is_none())
}

#[derive(Clone, Copy, PartialEq)]
struct TextStyle {
    bold: bool,
    italic: bool,
    color: Rgb,
}

fn text_style(cell: &ScreenCell<'_>, color: Rgb) -> TextStyle {
    TextStyle {
        bold: cell.style.bold,
        italic: cell.style.italic,
        color,
    }
}

/// Narrow single-character cells of one style, waiting to be shaped together.
struct Batch {
    column: u16,
    text: String,
    style: TextStyle,
}

pub struct RowShaper<'a> {
    pub metrics: &'a Metrics,
    pub text_system: &'a WindowTextSystem,
    pub default_background: Rgb,
    /// Draws every character in this color, whatever its own. Cells are still
    /// batched by their own, so the glyphs come out where they would without it.
    pub recolor: Option<Rgb>,
}

impl RowShaper<'_> {
    pub fn layout(&self, row: &Row) -> RowLayout {
        let mut layout = RowLayout::default();
        let mut batch: Option<Batch> = None;
        for cell in row.cells() {
            if matches!(cell.width, CellWidth::SpacerTail) {
                continue;
            }
            let columns = cell.columns();
            let (text_color, fill) = cell_colors(&cell, self.default_background);
            if let Some(fill) = fill {
                push_fill(&mut layout.backgrounds, columns.clone(), fill);
            }
            if cell.style.invisible {
                self.flush(batch.take(), &mut layout.text);
                continue;
            }
            self.decorate(&cell, columns, text_color, &mut layout.decorations);

            let style = text_style(&cell, text_color);
            match Content::of(&cell) {
                // A blank keeps a batch going, so words shape as one run.
                Content::Blank => {
                    if let Some(batch) = &mut batch {
                        batch.text.push(' ');
                    }
                }
                Content::Sprite(shape) => {
                    self.flush(batch.take(), &mut layout.text);
                    layout.sprites.push(Sprite {
                        column: cell.column,
                        shape,
                        color: self.recolor.unwrap_or(text_color),
                    });
                }
                Content::Text(text) => {
                    match only_character(text).filter(|_| cell.width == CellWidth::Narrow) {
                        Some(glyph) => match &mut batch {
                            Some(batch) if batch.style == style => batch.text.push(glyph),
                            _ => {
                                self.flush(batch.take(), &mut layout.text);
                                batch = Some(Batch {
                                    column: cell.column,
                                    text: glyph.to_string(),
                                    style,
                                });
                            }
                        },
                        // Wide characters and clusters sit at their own column,
                        // so whatever the font does with them moves nothing
                        // else.
                        None => {
                            self.flush(batch.take(), &mut layout.text);
                            layout.text.push(Text {
                                column: cell.column,
                                line: self.glyph(&cell, text_color),
                            });
                        }
                    }
                }
            }
        }
        self.flush(batch, &mut layout.text);
        layout
    }

    /// One cell's text shaped on its own.
    pub fn glyph(&self, cell: &ScreenCell<'_>, text_color: Rgb) -> ShapedLine {
        self.shape(cell.text.to_string(), text_style(cell, text_color), None)
    }

    fn decorate(
        &self,
        cell: &ScreenCell<'_>,
        columns: Range<u16>,
        text_color: Rgb,
        decorations: &mut Vec<Decoration>,
    ) {
        let style = cell.style;
        let text_color = self.recolor.unwrap_or(text_color);
        let underline = (style.underline != Underline::None).then(|| {
            let color = style.underline_color.unwrap_or(text_color);
            (DecorationKind::Underline(style.underline), color)
        });
        let strikethrough = style
            .strikethrough
            .then_some((DecorationKind::Strikethrough, text_color));
        let overline = style
            .overline
            .then_some((DecorationKind::Overline, text_color));
        for (kind, color) in [underline, strikethrough, overline].into_iter().flatten() {
            push_decoration(decorations, columns.clone(), kind, color);
        }
    }

    fn flush(&self, batch: Option<Batch>, text: &mut Vec<Text>) {
        let Some(mut batch) = batch else {
            return;
        };
        batch.text.truncate(batch.text.trim_end().len());
        let cell_width = self.metrics.cell_width;
        let line = self.shape(batch.text.clone(), batch.style, Some(cell_width));
        if on_grid(&line, &batch.text, cell_width) {
            text.push(Text {
                column: batch.column,
                line,
            });
            return;
        }
        // A ligature, a missing glyph or a narrow fallback font moved something.
        for (glyph, column) in batch.text.chars().zip(batch.column..) {
            if glyph != ' ' {
                text.push(Text {
                    column,
                    line: self.shape(glyph.to_string(), batch.style, None),
                });
            }
        }
    }

    fn shape(&self, text: String, style: TextStyle, force_width: Option<Pixels>) -> ShapedLine {
        let run = TextRun {
            len: text.len(),
            font: self.metrics.font_for(style.bold, style.italic),
            color: color(self.recolor.unwrap_or(style.color)),
            background_color: None,
            underline: None,
            strikethrough: None,
        };
        self.text_system
            .shape_line(text.into(), self.metrics.font_size, &[run], force_width)
    }
}

/// Whether every character of `text` came out as one glyph in its own cell.
fn on_grid(line: &ShapedLine, text: &str, cell_width: Pixels) -> bool {
    let mut glyphs = line.runs.iter().flat_map(|run| &run.glyphs);
    let mut characters = text.char_indices().enumerate();
    let in_place = characters.all(|(column, (index, _))| {
        glyphs.next().is_some_and(|glyph| {
            let off = glyph.position.x - cell_width * column as f32;
            glyph.index == index && f32::from(off).abs() <= 1.
        })
    });
    in_place && glyphs.next().is_none()
}

fn push_fill(fills: &mut Vec<Fill>, columns: Range<u16>, color: Rgb) {
    match fills.last_mut() {
        Some(last) if last.columns.end == columns.start && last.color == color => {
            last.columns.end = columns.end;
        }
        _ => fills.push(Fill { columns, color }),
    }
}

/// Extends the decoration of the same kind and color that ends where this one
/// starts, past any of other kinds.
pub fn push_decoration(
    decorations: &mut Vec<Decoration>,
    columns: Range<u16>,
    kind: DecorationKind,
    color: Rgb,
) {
    let open = decorations.iter_mut().rev().find(|decoration| {
        decoration.kind == kind
            && decoration.color == color
            && decoration.columns.end == columns.start
    });
    match open {
        Some(open) => open.columns.end = columns.end,
        None => decorations.push(Decoration {
            columns,
            kind,
            color,
        }),
    }
}
