//! Turns a [`Screen`] into pixels: [`Painter::prepare`] lays out the rows that
//! changed, and [`Prepared::paint`] draws them.

mod draw;
mod metrics;
mod preedit;
mod row;
mod sprites;

use std::rc::Rc;
use std::sync::Arc;

use gpui::Window;
use paseo_ghostty_vt::{Cursor, CursorPosition, CursorStyle, Rgb};

pub use metrics::{FontSpec, Metrics};

use crate::screen::{Highlight, Row, Screen};
#[cfg(test)]
pub use row::color;
use row::{RowLayout, RowShaper};

/// Keeps the layouts of the rows it has painted.
#[derive(Default)]
pub struct Painter {
    font: FontSpec,
    metrics: Option<Rc<Metrics>>,
    /// By line. A layout holds for as long as its row is the same allocation.
    rows: Vec<LaidOut>,
    /// The terminal's background when `rows` were laid out: inverse and faint
    /// text take their color from it.
    background: Option<Rgb>,
    highlight: Highlight,
}

#[derive(Clone)]
struct LaidOut {
    row: Arc<Row>,
    layout: Rc<RowLayout>,
    /// The row in the selected text's color, laid out once it is first selected.
    selected: Option<Rc<RowLayout>>,
}

/// One frame, ready to draw.
#[derive(Clone)]
pub struct Prepared {
    screen: Arc<Screen>,
    metrics: Rc<Metrics>,
    rows: Vec<LaidOut>,
}

/// The cursor to draw, and whether it blinks meanwhile.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CursorMark {
    pub style: CursorStyle,
    pub position: CursorPosition,
    pub blinks: bool,
}

/// `None` when there is no cursor to draw.
pub fn cursor_mark(cursor: &Cursor, focused: bool) -> Option<CursorMark> {
    let position = cursor.position.filter(|_| cursor.visible)?;
    // Without the keyboard it is an outline that holds still.
    let (style, blinks) = if focused {
        (cursor.style, cursor.blinking)
    } else {
        (CursorStyle::HollowBlock, false)
    };
    Some(CursorMark {
        style,
        position,
        blinks,
    })
}

/// The column of the cell the cursor is on: the first of a wide character's two.
fn cursor_column(position: CursorPosition) -> u16 {
    position.column - u16::from(position.on_wide_tail)
}

impl Prepared {
    pub fn cursor(&self) -> Cursor {
        self.screen.cursor
    }

    pub fn metrics(&self) -> &Metrics {
        &self.metrics
    }

    #[cfg(test)]
    pub fn layouts(&self) -> Vec<usize> {
        let layout = |row: &LaidOut| Rc::as_ptr(&row.layout) as usize;
        self.rows.iter().map(layout).collect()
    }

    pub fn screen(&self) -> &Arc<Screen> {
        &self.screen
    }

    /// The lines of the grid.
    pub fn lines(&self) -> usize {
        self.rows.len()
    }

    pub fn has_selection(&self) -> bool {
        self.screen.has_selection
    }
}

impl Painter {
    pub fn set_font(&mut self, font: FontSpec) -> bool {
        if self.font == font {
            return false;
        }
        self.font = font;
        self.metrics = None;
        true
    }

    /// The cell the font has on `window`.
    pub fn metrics(&mut self, window: &Window) -> Rc<Metrics> {
        let scale = window.scale_factor();
        match &self.metrics {
            Some(metrics) if metrics.scale == scale => metrics.clone(),
            _ => {
                self.rows.clear();
                let text_system = window.text_system();
                let metrics = Rc::new(Metrics::measure(&self.font, scale, text_system));
                self.metrics.insert(metrics).clone()
            }
        }
    }

    pub fn prepare(&mut self, screen: &Arc<Screen>, window: &Window) -> Prepared {
        let metrics = self.metrics(window);
        let text_system = window.text_system();
        if self.background != Some(screen.background) || self.highlight != screen.highlight {
            self.rows.clear();
            self.background = Some(screen.background);
            self.highlight = screen.highlight;
        }

        let shaper = RowShaper {
            metrics: &metrics,
            text_system,
            default_background: screen.background,
            recolor: None,
        };
        let recoloring = screen.highlight.foreground.map(|foreground| RowShaper {
            recolor: Some(foreground),
            ..shaper
        });
        let previous = std::mem::take(&mut self.rows);
        self.rows = screen
            .rows
            .iter()
            .zip(&screen.selected)
            .enumerate()
            .map(|(line, (row, selected))| {
                let same = |cached: &&LaidOut| Arc::ptr_eq(&cached.row, row);
                // In place unless the screen scrolled.
                let cached = previous
                    .get(line)
                    .filter(same)
                    .or_else(|| previous.iter().find(same));
                let mut laid_out = match cached {
                    Some(cached) => cached.clone(),
                    None => LaidOut {
                        row: row.clone(),
                        layout: Rc::new(shaper.layout(row)),
                        selected: None,
                    },
                };
                if let (Some(_), Some(recoloring), None) =
                    (selected, &recoloring, &laid_out.selected)
                {
                    laid_out.selected = Some(Rc::new(recoloring.layout(row)));
                }
                laid_out
            })
            .collect();

        Prepared {
            screen: screen.clone(),
            metrics,
            rows: self.rows.clone(),
        }
    }
}

#[cfg(test)]
mod tests;
