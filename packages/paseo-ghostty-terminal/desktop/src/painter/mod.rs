//! Turns a [`Screen`] into pixels: [`Painter::prepare`] lays out the rows that
//! changed, and [`Prepared::paint`] draws them.

mod draw;
mod metrics;
mod row;
mod sprites;

use std::rc::Rc;
use std::sync::Arc;

use gpui::Window;
use paseo_ghostty_vt::{Cursor, CursorStyle, Rgb};

pub use metrics::{FontSpec, Metrics};

use crate::screen::{Row, Screen};
use row::{RowLayout, RowShaper};

/// Keeps the layouts of the rows it has painted.
#[derive(Default)]
pub struct Painter {
    font: FontSpec,
    metrics: Option<Rc<Metrics>>,
    /// By line. A layout holds for as long as its row is the same allocation.
    rows: Vec<(Arc<Row>, Rc<RowLayout>)>,
    /// The terminal's background when `rows` were laid out: inverse and faint
    /// text take their color from it.
    background: Option<Rgb>,
}

/// One frame, ready to draw.
#[derive(Clone)]
pub struct Prepared {
    screen: Arc<Screen>,
    metrics: Rc<Metrics>,
    rows: Vec<Rc<RowLayout>>,
}

/// How the cursor is drawn.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CursorShape {
    Block,
    Bar,
    Underline,
    Hollow,
}

/// The cursor to draw, and whether it blinks meanwhile.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CursorMark {
    pub shape: CursorShape,
    pub blinks: bool,
}

/// `None` when there is no cursor to draw.
pub fn cursor_mark(cursor: &Cursor, focused: bool) -> Option<CursorMark> {
    if !cursor.visible || cursor.position.is_none() {
        return None;
    }
    if !focused {
        return Some(CursorMark {
            shape: CursorShape::Hollow,
            blinks: false,
        });
    }
    let shape = match cursor.style {
        CursorStyle::Block => CursorShape::Block,
        CursorStyle::Bar => CursorShape::Bar,
        CursorStyle::Underline => CursorShape::Underline,
        CursorStyle::HollowBlock => CursorShape::Hollow,
    };
    Some(CursorMark {
        shape,
        blinks: cursor.blinking,
    })
}

impl Prepared {
    pub fn cursor(&self) -> Cursor {
        self.screen.cursor
    }

    /// What this frame shows.
    #[cfg(test)]
    pub fn screen(&self) -> &Screen {
        &self.screen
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

    pub fn prepare(&mut self, screen: &Arc<Screen>, window: &Window) -> Prepared {
        let scale = window.scale_factor();
        let text_system = window.text_system();
        let metrics = match &self.metrics {
            Some(metrics) if metrics.scale == scale => metrics.clone(),
            _ => {
                self.rows.clear();
                let metrics = Rc::new(Metrics::measure(&self.font, scale, text_system));
                self.metrics.insert(metrics).clone()
            }
        };
        if self.background != Some(screen.background) {
            self.rows.clear();
            self.background = Some(screen.background);
        }

        let shaper = RowShaper {
            metrics: &metrics,
            text_system,
            default_background: screen.background,
        };
        let previous = std::mem::take(&mut self.rows);
        self.rows = screen
            .rows
            .iter()
            .enumerate()
            .map(|(line, row)| {
                let same = |cached: &&(Arc<Row>, Rc<RowLayout>)| Arc::ptr_eq(&cached.0, row);
                // In place unless the screen scrolled.
                let cached = previous
                    .get(line)
                    .filter(same)
                    .or_else(|| previous.iter().find(same));
                let layout = match cached {
                    Some((_, layout)) => layout.clone(),
                    None => Rc::new(shaper.layout(row)),
                };
                (row.clone(), layout)
            })
            .collect();

        Prepared {
            screen: screen.clone(),
            metrics,
            rows: self.rows.iter().map(|(_, layout)| layout.clone()).collect(),
        }
    }
}

#[cfg(test)]
mod tests;
