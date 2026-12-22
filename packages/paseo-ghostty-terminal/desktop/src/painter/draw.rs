//! Draws a prepared frame. Every edge of a fill is snapped to a device pixel
//! from the same column or line number, so neighbors share it exactly.

use std::ops::Range;

use gpui::{
    fill, point, px, size, App, Bounds, ContentMask, Hsla, PathBuilder, Pixels, Point, ShapedLine,
    TextAlign, UnderlineStyle, Window,
};
use paseo_ghostty_vt::{CellWidth, Underline};

use super::metrics::{baseline, Metrics};
use super::row::{color, Decoration, DecorationKind, RowLayout};
use super::sprites::{is_sprite, sprites, Corner, Rect, Sprite};
use super::{CursorShape, Prepared};

impl Prepared {
    pub fn paint(
        &self,
        bounds: Bounds<Pixels>,
        cursor: Option<CursorShape>,
        window: &mut Window,
        cx: &mut App,
    ) {
        let grid = Grid {
            origin: bounds.origin,
            metrics: &self.metrics,
        };
        window.with_content_mask(Some(ContentMask { bounds }), |window| {
            window.paint_quad(fill(bounds, color(self.screen.background)));
            // All fills first, so none covers a glyph overhanging from above.
            for (line, row) in self.rows.iter().enumerate() {
                for background in &row.backgrounds {
                    let rect = grid.cells(background.columns.clone(), line);
                    window.paint_quad(fill(grid.bounds(rect), color(background.color)));
                }
            }
            for (line, row) in self.rows.iter().enumerate() {
                grid.paint_row(row, line, window, cx);
            }
            if let Some(shape) = cursor {
                self.paint_cursor(&grid, shape, window, cx);
            }
        });
    }

    fn paint_cursor(&self, grid: &Grid, shape: CursorShape, window: &mut Window, cx: &mut App) {
        let screen = &self.screen;
        let Some(position) = screen.cursor.position else {
            return;
        };
        let line = usize::from(position.row);
        let column = position.column - u16::from(position.on_wide_tail);
        let Some(cell) = screen.rows.get(line).and_then(|row| row.cell(column)) else {
            return;
        };
        let width = if cell.width == CellWidth::Wide { 2 } else { 1 };
        let area = grid.cells(column..column + width, line);
        let stroke = grid.metrics.stroke();
        let cursor_color = color(screen.cursor_color.unwrap_or(screen.foreground));
        let mut paint = |rect: Rect| window.paint_quad(fill(grid.bounds(rect), cursor_color));
        match shape {
            CursorShape::Block => paint(area),
            CursorShape::Bar => paint(Rect {
                x1: area.x0 + stroke,
                ..area
            }),
            CursorShape::Underline => paint(Rect {
                y0: area.y1 - 2 * stroke,
                ..area
            }),
            CursorShape::Hollow => {
                paint(Rect {
                    y1: area.y0 + stroke,
                    ..area
                });
                paint(Rect {
                    y0: area.y1 - stroke,
                    ..area
                });
                paint(Rect {
                    x1: area.x0 + stroke,
                    ..area
                });
                paint(Rect {
                    x0: area.x1 - stroke,
                    ..area
                });
            }
        }
        if shape != CursorShape::Block || cell.style.invisible || cell.text.is_empty() {
            return;
        }
        // The character under a block cursor, in the background color.
        let mask = ContentMask {
            bounds: grid.bounds(area),
        };
        let mut characters = cell.text.chars();
        match (characters.next(), characters.next()) {
            (Some(glyph), None) if is_sprite(glyph) => {
                grid.paint_sprite(glyph, column, line, color(screen.background), window);
            }
            _ => {
                let shaper = super::row::RowShaper {
                    metrics: grid.metrics,
                    text_system: window.text_system(),
                    default_background: screen.background,
                };
                let glyph = shaper.glyph(&cell, screen.background);
                window.with_content_mask(Some(mask), |window| {
                    grid.paint_text(&glyph, column, line, window, cx);
                });
            }
        }
    }
}

/// Where cells fall. `x` and `y` are in device pixels.
pub(super) struct Grid<'a> {
    pub origin: Point<Pixels>,
    pub metrics: &'a Metrics,
}

impl Grid<'_> {
    fn x(&self, column: u16) -> i32 {
        let x = self.origin.x + self.metrics.cell_width * f32::from(column);
        (f32::from(x) * self.metrics.scale).round() as i32
    }

    fn y(&self, line: usize) -> i32 {
        let y = self.origin.y + self.metrics.line_height * line as f32;
        (f32::from(y) * self.metrics.scale).round() as i32
    }

    pub fn cells(&self, columns: Range<u16>, line: usize) -> Rect {
        Rect {
            x0: self.x(columns.start),
            y0: self.y(line),
            x1: self.x(columns.end),
            y1: self.y(line + 1),
        }
    }

    fn length(&self, device: i32) -> Pixels {
        px(device as f32 / self.metrics.scale)
    }

    fn bounds(&self, rect: Rect) -> Bounds<Pixels> {
        Bounds::new(
            point(self.length(rect.x0), self.length(rect.y0)),
            size(
                self.length(rect.x1 - rect.x0),
                self.length(rect.y1 - rect.y0),
            ),
        )
    }

    fn paint_row(&self, row: &RowLayout, line: usize, window: &mut Window, cx: &mut App) {
        for sprite in &row.sprites {
            self.paint_sprite(
                sprite.glyph,
                sprite.column,
                line,
                color(sprite.color),
                window,
            );
        }
        for text in &row.text {
            self.paint_text(&text.line, text.column, line, window, cx);
        }
        for decoration in &row.decorations {
            self.paint_decoration(decoration, line, window);
        }
    }

    fn paint_text(
        &self,
        text: &ShapedLine,
        column: u16,
        line: usize,
        window: &mut Window,
        cx: &mut App,
    ) {
        let metrics = self.metrics;
        // A fallback font has its own ascent; keep it on the row's baseline.
        let drop = metrics.baseline - baseline(metrics.line_height, text.ascent, text.descent);
        let origin = point(
            self.origin.x + metrics.cell_width * f32::from(column),
            self.length(self.y(line)) + drop,
        );
        // Painting fails only for a glyph that cannot be rasterized; leave the
        // rest of the frame.
        let _ = text.paint(
            origin,
            metrics.line_height,
            TextAlign::Left,
            None,
            window,
            cx,
        );
    }

    fn paint_sprite(
        &self,
        glyph: char,
        column: u16,
        line: usize,
        color: Hsla,
        window: &mut Window,
    ) {
        let cell = self.cells(column..column + 1, line);
        let place = |rect: Rect| {
            self.bounds(Rect {
                x0: cell.x0 + rect.x0,
                y0: cell.y0 + rect.y0,
                x1: cell.x0 + rect.x1,
                y1: cell.y0 + rect.y1,
            })
        };
        let stroke = self.metrics.stroke();
        for sprite in sprites(glyph, cell.x1 - cell.x0, cell.y1 - cell.y0, stroke) {
            match sprite {
                Sprite::Fill { rect, alpha } => {
                    window.paint_quad(fill(place(rect), color.opacity(alpha)));
                }
                Sprite::Arc {
                    rect,
                    corner,
                    thickness,
                } => {
                    self.paint_arc(place(rect), corner, self.length(thickness), color, window);
                }
            }
        }
    }

    /// The straight parts are quads, like the lines they join; only the quarter
    /// circle between them is a path.
    fn paint_arc(
        &self,
        area: Bounds<Pixels>,
        corner: Corner,
        width: Pixels,
        color: Hsla,
        window: &mut Window,
    ) {
        let half = width / 2.;
        let (left, right) = (area.left(), area.right());
        let (top, bottom) = (area.top(), area.bottom());
        // Where the center lines of the two sides meet, and where each leaves.
        let (meet, end) = match corner {
            Corner::TopLeft => (point(left + half, top + half), point(right, bottom)),
            Corner::TopRight => (point(right - half, top + half), point(left, bottom)),
            Corner::BottomRight => (point(right - half, bottom - half), point(left, top)),
            Corner::BottomLeft => (point(left + half, bottom - half), point(right, top)),
        };
        let toward = |to: Pixels, from: Pixels| if to > from { 1. } else { -1. };
        let (dx, dy) = (toward(end.x, meet.x), toward(end.y, meet.y));
        let radius = (end.x - meet.x).abs().min((end.y - meet.y).abs());
        let (turn_x, turn_y) = (meet.x + radius * dx, meet.y + radius * dy);

        let mut line = |from: Point<Pixels>, to: Point<Pixels>| {
            let bounds = Bounds::from_corners(from.min(&to), from.max(&to));
            window.paint_quad(fill(bounds, color));
        };
        line(point(meet.x - half, turn_y), point(meet.x + half, end.y));
        line(point(turn_x, meet.y - half), point(end.x, meet.y + half));

        // A cubic this far along its tangents is within 0.03% of a circle.
        let pull = radius * (1. - 0.5523);
        let mut path = PathBuilder::stroke(width);
        path.move_to(point(meet.x, turn_y));
        path.cubic_bezier_to(
            point(turn_x, meet.y),
            point(meet.x, meet.y + pull * dy),
            point(meet.x + pull * dx, meet.y),
        );
        if let Ok(path) = path.build() {
            window.paint_path(path, color);
        }
    }

    fn paint_decoration(&self, decoration: &Decoration, line: usize, window: &mut Window) {
        let area = self.cells(decoration.columns.clone(), line);
        let stroke = self.metrics.stroke();
        let color = color(decoration.color);
        let baseline =
            area.y0 + (f32::from(self.metrics.baseline) * self.metrics.scale).round() as i32;
        // Under the baseline, as far as the cell has room for `height`.
        let below = |height: i32| (baseline + stroke).min(area.y1 - height);
        let mut paint = |x0: i32, x1: i32, y: i32| {
            let rect = Rect {
                x0,
                y0: y,
                x1,
                y1: y + stroke,
            };
            window.paint_quad(fill(self.bounds(rect), color));
        };
        // Dashes are placed from the left of the grid, so that runs of
        // different colors stay in step.
        let mut dashes = |on: i32, period: i32, y: i32| {
            let left = self.x(0);
            let mut x = left + (area.x0 - left) / period * period;
            while x < area.x1 {
                let (x0, x1) = (x.max(area.x0), (x + on).min(area.x1));
                if x0 < x1 {
                    paint(x0, x1, y);
                }
                x += period;
            }
        };
        match decoration.kind {
            DecorationKind::Overline => paint(area.x0, area.x1, area.y0),
            DecorationKind::Strikethrough => {
                paint(area.x0, area.x1, area.y0 + (area.y1 - area.y0 - stroke) / 2);
            }
            DecorationKind::Underline(Underline::None) => {}
            DecorationKind::Underline(Underline::Single) => {
                paint(area.x0, area.x1, below(stroke));
            }
            DecorationKind::Underline(Underline::Double) => {
                let y = below(3 * stroke);
                paint(area.x0, area.x1, y);
                paint(area.x0, area.x1, y + 2 * stroke);
            }
            DecorationKind::Underline(Underline::Dotted) => {
                dashes(stroke, 2 * stroke, below(stroke));
            }
            DecorationKind::Underline(Underline::Dashed) => {
                dashes(3 * stroke, 5 * stroke, below(stroke));
            }
            DecorationKind::Underline(Underline::Curly) => {
                // GPUI's wave is three strokes tall.
                let origin = point(self.length(area.x0), self.length(below(3 * stroke)));
                let style = UnderlineStyle {
                    thickness: self.length(stroke),
                    color: Some(color),
                    wavy: true,
                };
                window.paint_underline(origin, self.length(area.x1 - area.x0), &style);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use gpui::font;

    use super::*;

    #[test]
    fn neighboring_cells_share_their_edges_at_any_scale() {
        for scale in [1_f32, 1.25, 1.5, 2.] {
            let metrics = Metrics {
                font: font("Menlo"),
                font_size: px(13.),
                cell_width: px(7.8),
                line_height: px((17. * scale).ceil() / scale),
                baseline: px(13.),
                scale,
            };
            let grid = Grid {
                origin: point(px(10.4), px(3.3)),
                metrics: &metrics,
            };
            let heights: Vec<i32> = (0..50)
                .map(|line| {
                    let (cell, below) = (grid.cells(0..1, line), grid.cells(0..1, line + 1));
                    assert_eq!(cell.y1, below.y0);
                    cell.y1 - cell.y0
                })
                .collect();
            assert!(
                heights.iter().all(|height| *height == heights[0]),
                "{scale}"
            );
            for column in 0..200 {
                let cell = grid.cells(column..column + 1, 0);
                assert_eq!(cell.x1, grid.cells(column + 1..column + 2, 0).x0);
            }
        }
    }
}
