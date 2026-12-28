//! The cell grid: which font, how big a cell is, and where cells fall on the
//! device's pixels.

use std::sync::Arc;

use gpui::{
    font, hsla, px, Font, FontFallbacks, FontFeatures, FontStyle, FontWeight, Pixels, ShapedLine,
    Size, TextRun, WindowTextSystem,
};

/// The app's default terminal font size.
const DEFAULT_FONT_SIZE: f32 = 13.;

#[cfg(target_os = "macos")]
const PLATFORM_MONOSPACE: &str = "Menlo";
#[cfg(target_os = "windows")]
const PLATFORM_MONOSPACE: &str = "Consolas";
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
const PLATFORM_MONOSPACE: &str = "DejaVu Sans Mono";

/// Measured as a run, so that hinting of any one glyph cannot skew the cell.
const SAMPLE: &str = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

/// The font a view asked for. An empty family or a size of zero, which is what
/// an unset prop holds, means the default.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct FontSpec {
    /// A CSS font list, such as `"JetBrains Mono", monospace`.
    pub family: String,
    pub size: f32,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Metrics {
    pub font: Font,
    pub font_size: Pixels,
    /// Not rounded: columns are placed at multiples of it and only quad edges
    /// are snapped, so error does not accumulate across a line.
    pub cell_width: Pixels,
    /// A whole number of device pixels.
    pub line_height: Pixels,
    /// From the top of a row.
    pub baseline: Pixels,
    pub scale: f32,
}

impl Metrics {
    pub fn measure(spec: &FontSpec, scale: f32, text: &WindowTextSystem) -> Metrics {
        let font = resolve_font(&spec.family, &text.all_font_names());
        let font_size = px(if spec.size > 0. {
            spec.size
        } else {
            DEFAULT_FONT_SIZE
        });
        let sample = text.shape_line(
            SAMPLE.into(),
            font_size,
            &[TextRun {
                len: SAMPLE.len(),
                font: font.clone(),
                color: hsla(0., 0., 0., 1.),
                background_color: None,
                underline: None,
                strikethrough: None,
            }],
            None,
        );
        let ascent = f32::from(sample.ascent);
        let descent = f32::from(sample.descent).abs();
        let line_height = px(((ascent + descent) * scale).ceil().max(1.) / scale);
        let cell_width = px((f32::from(sample.width) / SAMPLE.len() as f32).max(1.));
        Metrics {
            font,
            font_size,
            cell_width,
            line_height,
            baseline: baseline(line_height, sample.ascent, sample.descent),
            scale,
        }
    }

    pub fn font_for(&self, bold: bool, italic: bool) -> Font {
        let mut font = self.font.clone();
        if bold {
            font.weight = FontWeight::BOLD;
        }
        if italic {
            font.style = FontStyle::Italic;
        }
        font
    }

    /// How far down to draw `line` in a row to put it on the row's baseline,
    /// which a fallback font's own ascent would miss.
    pub fn baseline_offset(&self, line: &ShapedLine) -> Pixels {
        self.baseline - baseline(self.line_height, line.ascent, line.descent)
    }

    /// The columns and rows that fit whole in `size`.
    pub fn whole_cells(&self, size: Size<Pixels>) -> (u16, u16) {
        // A box sized to an exact number of cells must not lose one to rounding.
        let count = |length: Pixels, cell: Pixels| (length / cell + 0.001) as u16;
        (
            count(size.width, self.cell_width),
            count(size.height, self.line_height),
        )
    }

    /// The thickness of a light line, in device pixels.
    pub fn stroke(&self) -> i32 {
        (f32::from(self.cell_width) * self.scale / 8.)
            .round()
            .max(1.) as i32
    }
}

/// Where GPUI puts the baseline of a line of `line_height`.
pub fn baseline(line_height: Pixels, ascent: Pixels, descent: Pixels) -> Pixels {
    (line_height - ascent - descent) / 2. + ascent
}

/// The first installed family of a CSS font list, with the other installed ones
/// as fallbacks for the glyphs it lacks.
fn resolve_font(list: &str, installed: &[String]) -> Font {
    let mut families: Vec<String> = Vec::new();
    for name in list.split(',') {
        let name = name.trim().trim_matches(['"', '\'']);
        let name = match name {
            "monospace" | "ui-monospace" => PLATFORM_MONOSPACE,
            name => name,
        };
        let installed = installed
            .iter()
            .find(|family| family.eq_ignore_ascii_case(name));
        if let Some(family) = installed {
            if !families.contains(family) {
                families.push(family.clone());
            }
        }
    }
    let mut families = families.into_iter();
    let mut resolved = font(
        families
            .next()
            .unwrap_or_else(|| PLATFORM_MONOSPACE.to_string()),
    );
    // Ligatures would merge cells.
    resolved.features = FontFeatures(Arc::new(vec![("calt".into(), 0), ("liga".into(), 0)]));
    let fallbacks: Vec<String> = families.collect();
    if !fallbacks.is_empty() {
        resolved.fallbacks = Some(FontFallbacks::from_fonts(fallbacks));
    }
    resolved
}

#[cfg(test)]
mod tests {
    use super::*;

    fn installed() -> Vec<String> {
        ["JetBrains Mono", "Menlo", "DejaVu Sans Mono", "Consolas"]
            .map(String::from)
            .to_vec()
    }

    #[test]
    fn a_font_list_resolves_to_its_installed_families() {
        let font = resolve_font(
            "\"Missing\", 'jetbrains mono', Nope, monospace",
            &installed(),
        );

        assert_eq!(font.family.as_ref(), "JetBrains Mono");
        assert_eq!(
            font.fallbacks.unwrap().fallback_list(),
            [PLATFORM_MONOSPACE]
        );
    }

    #[test]
    fn an_unusable_font_list_falls_back_to_the_platform_font() {
        for list in ["", "Nope, Missing"] {
            let font = resolve_font(list, &installed());
            assert_eq!(font.family.as_ref(), PLATFORM_MONOSPACE, "{list:?}");
        }
    }
}
