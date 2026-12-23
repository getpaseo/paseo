//! Text an input method is composing, laid over the cells from the cursor on.
//! The grid under it is untouched.

use std::rc::Rc;

use gpui::{
    fill, point, size, App, Bounds, ContentMask, Pixels, ShapedLine, SharedString, TextAlign,
    TextRun, Window,
};

use super::draw::Grid;
use super::metrics::Metrics;
use super::row::color;
use super::sprites::Rect;
use super::Prepared;

pub struct Preedit {
    text: SharedString,
    line: ShapedLine,
    /// The cell it starts in. Left of the grid when it is wider than the grid,
    /// so that its end shows.
    column: i32,
    row: usize,
    /// The whole cells it covers.
    columns: i32,
    bounds: Bounds<Pixels>,
    metrics: Rc<Metrics>,
    foreground: gpui::Hsla,
    background: gpui::Hsla,
}

impl Prepared {
    /// Places `text` at the cursor of a grid painted in `bounds`, moved left as
    /// far as it takes to fit.
    pub fn preedit(&self, text: &str, bounds: Bounds<Pixels>, window: &Window) -> Preedit {
        let metrics = self.metrics.clone();
        let foreground = color(self.screen.foreground);
        // A shaped line holds no line breaks.
        let text = SharedString::from(text.replace(char::is_control, " "));
        let run = TextRun {
            len: text.len(),
            font: metrics.font.clone(),
            color: foreground,
            background_color: None,
            underline: None,
            strikethrough: None,
        };
        let line = window
            .text_system()
            .shape_line(text.clone(), metrics.font_size, &[run], None);
        // A program that draws its own cursor hides this one, but leaves it
        // where the text is typed.
        let (column, row) = match self.screen.cursor.position {
            Some(at) => (at.column - u16::from(at.on_wide_tail), usize::from(at.row)),
            None => (0, self.rows.len().saturating_sub(1)),
        };
        let columns = (line.width / metrics.cell_width - 0.01).ceil() as i32;
        let fit = (bounds.size.width / metrics.cell_width + 0.001) as i32;
        Preedit {
            text,
            line,
            column: i32::from(column).min(fit - columns),
            row,
            columns,
            bounds,
            metrics,
            foreground,
            background: color(self.screen.background),
        }
    }
}

impl Preedit {
    /// The cell at `offset` UTF-16 units into the text.
    pub fn cell_at(&self, offset: usize) -> Bounds<Pixels> {
        let mut units = 0;
        let index = self
            .text
            .char_indices()
            .find(|(_, character)| {
                units += character.len_utf16();
                units > offset
            })
            .map_or(self.text.len(), |(index, _)| index);
        let metrics = &self.metrics;
        let origin = point(
            self.bounds.origin.x
                + metrics.cell_width * self.column as f32
                + self.line.x_for_index(index),
            self.bounds.origin.y + metrics.line_height * self.row as f32,
        );
        Bounds::new(origin, size(metrics.cell_width, metrics.line_height))
    }

    pub fn paint(&self, window: &mut Window, cx: &mut App) {
        if self.columns == 0 {
            return;
        }
        let grid = Grid {
            origin: self.bounds.origin,
            metrics: &self.metrics,
        };
        let columns = self.column.max(0) as u16..(self.column + self.columns) as u16;
        let area = grid.cells(columns, self.row);
        let underline = Rect {
            y0: area.y1 - self.metrics.stroke(),
            ..area
        };
        let origin = point(
            self.cell_at(0).origin.x,
            grid.bounds(area).origin.y + self.metrics.baseline_offset(&self.line),
        );
        let mask = ContentMask {
            bounds: self.bounds,
        };
        window.with_content_mask(Some(mask), |window| {
            window.paint_quad(fill(grid.bounds(area), self.background));
            // Painting fails only for a glyph that cannot be rasterized.
            let _ = self.line.paint(
                origin,
                self.metrics.line_height,
                TextAlign::Left,
                None,
                window,
                cx,
            );
            window.paint_quad(fill(grid.bounds(underline), self.foreground));
        });
    }
}
