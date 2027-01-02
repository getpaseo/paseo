//! Monochrome SVG construction, cache keying, and single/dual-pass paint planning.
//!
//! Colors are intentionally excluded from the SVG document and GPUI sprite-atlas key
//! so hover states, selection tints, and theme switches reuse the same `A8Unorm`
//! monochrome glyph mask with zero re-rasterization.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use gpui::{Hsla, SharedString, rgba};

use crate::icons::lookup_icon_body;

pub const DEFAULT_STROKE_WIDTH_Q: u32 = 200;

/// Which monochrome mask an SVG document represents.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum PassKind {
    /// Stroked outline plus any icon-internal `fill="currentColor"` accents.
    Stroke,
    /// Union of fill and stroke in one pass (used when `fill_color == stroke_color`).
    StrokeAndFill,
    /// Caller-requested fill only (`stroke="none"`, internal `fill="currentColor"` suppressed).
    Fill,
}

#[derive(Clone, Debug)]
pub struct CachedSvg {
    pub path: SharedString,
    pub bytes: Arc<[u8]>,
}

#[derive(Clone, Debug)]
pub struct PaintPass {
    pub svg: CachedSvg,
    pub color: Hsla,
}

#[derive(Clone, Debug, Default)]
pub struct RenderPlan {
    pub pass1: Option<PaintPass>,
    pub pass2: Option<PaintPass>,
}

impl RenderPlan {
    pub fn empty() -> Self {
        Self::default()
    }

    pub fn is_empty(&self) -> bool {
        self.pass1.is_none() && self.pass2.is_none()
    }
}

/// Converts a React Native Fabric ARGB color (`0xAARRGGBB`) to GPUI `Hsla`.
pub fn argb_to_hsla(argb: u32) -> Hsla {
    let packed_rgba = ((argb & 0x00ff_ffff) << 8) | (argb >> 24);
    rgba(packed_rgba).into()
}

/// Quantizes stroke width (in Lucide 24x24 viewBox units) to hundredths for stable caching.
pub fn quantize_stroke_width(stroke_width: f32) -> u32 {
    if !stroke_width.is_finite() || stroke_width < 0.0 {
        return DEFAULT_STROKE_WIDTH_Q;
    }
    (stroke_width.clamp(0.0, 24.0) * 100.0).round() as u32
}

/// Formats quantized hundredths concisely (`200` -> `"2"`, `150` -> `"1.5"`, `257` -> `"2.57"`).
pub fn format_stroke_width(sw_q: u32) -> String {
    let whole = sw_q / 100;
    let frac = sw_q % 100;
    if frac == 0 {
        whole.to_string()
    } else if frac % 10 == 0 {
        format!("{whole}.{}", frac / 10)
    } else {
        format!("{whole}.{frac:02}")
    }
}

/// Builds the cache key for GPUI's `paint_svg` sprite atlas (never includes color).
pub fn cache_key(icon_name: &str, sw_q: u32, kind: PassKind) -> String {
    match kind {
        PassKind::Stroke => format!("lucide:{icon_name}:s:{sw_q}"),
        PassKind::StrokeAndFill => format!("lucide:{icon_name}:sf:{sw_q}"),
        PassKind::Fill => format!("lucide:{icon_name}:f"),
    }
}

/// Builds a monochrome SVG document for `body`, ready for `gpui::Window::paint_svg`.
pub fn build_svg_document(body: &str, sw_q: u32, kind: PassKind) -> String {
    match kind {
        PassKind::Stroke => {
            let sw = format_stroke_width(sw_q);
            format!(
                r##"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" color="#000" fill="none" stroke="#000" stroke-width="{sw}" stroke-linecap="round" stroke-linejoin="round">{body}</svg>"##
            )
        }
        PassKind::StrokeAndFill => {
            let sw = format_stroke_width(sw_q);
            format!(
                r##"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" color="#000" fill="#000" stroke="#000" stroke-width="{sw}" stroke-linecap="round" stroke-linejoin="round">{body}</svg>"##
            )
        }
        PassKind::Fill => {
            // Elements with internal `fill="currentColor"` (for example `palette` and `tag`
            // dots) follow the stroke color rather than the caller's `fill` prop, so keep them
            // out of the fill pass and let the stroke pass paint them on top.
            if body.contains("currentColor") {
                let stripped = body.replace(r#"fill="currentColor""#, r#"fill="none""#);
                format!(
                    r##"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="#000" stroke="none">{stripped}</svg>"##
                )
            } else {
                format!(
                    r##"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="#000" stroke="none">{body}</svg>"##
                )
            }
        }
    }
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct CacheEntryKey {
    icon_name: String,
    sw_q: u32,
    kind: PassKind,
}

fn cached_svg(icon_name: &str, body: &str, sw_q: u32, kind: PassKind) -> CachedSvg {
    static CACHE: OnceLock<Mutex<HashMap<CacheEntryKey, CachedSvg>>> = OnceLock::new();
    let effective_sw_q = if kind == PassKind::Fill { 0 } else { sw_q };
    let key = CacheEntryKey {
        icon_name: icon_name.to_owned(),
        sw_q: effective_sw_q,
        kind,
    };
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = cache.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    guard
        .entry(key)
        .or_insert_with(|| {
            let path = SharedString::from(cache_key(icon_name, effective_sw_q, kind));
            let xml = build_svg_document(body, effective_sw_q, kind);
            CachedSvg {
                path,
                bytes: Arc::from(xml.into_bytes()),
            }
        })
        .clone()
}

/// Resolves the 0-, 1-, or 2-pass monochrome `paint_svg` plan for one icon node.
pub fn resolve_render_plan(
    icon_name: &str,
    stroke_color: Option<u32>,
    fill_color: Option<u32>,
    stroke_width: f32,
) -> RenderPlan {
    let Some(body) = lookup_icon_body(icon_name) else {
        return RenderPlan::empty();
    };
    let stroke = stroke_color.filter(|&c| (c >> 24) != 0);
    let fill = fill_color.filter(|&c| (c >> 24) != 0);
    let sw_q = quantize_stroke_width(stroke_width);

    match (stroke, fill) {
        (None, None) => RenderPlan::empty(),
        (Some(c), Some(f)) if c == f => RenderPlan {
            pass1: Some(PaintPass {
                svg: cached_svg(icon_name, body, sw_q, PassKind::StrokeAndFill),
                color: argb_to_hsla(c),
            }),
            pass2: None,
        },
        (Some(s), None) => RenderPlan {
            pass1: Some(PaintPass {
                svg: cached_svg(icon_name, body, sw_q, PassKind::Stroke),
                color: argb_to_hsla(s),
            }),
            pass2: None,
        },
        (None, Some(f)) => RenderPlan {
            pass1: Some(PaintPass {
                svg: cached_svg(icon_name, body, sw_q, PassKind::Fill),
                color: argb_to_hsla(f),
            }),
            pass2: None,
        },
        (Some(s), Some(f)) => RenderPlan {
            pass1: Some(PaintPass {
                svg: cached_svg(icon_name, body, sw_q, PassKind::Fill),
                color: argb_to_hsla(f),
            }),
            pass2: Some(PaintPass {
                svg: cached_svg(icon_name, body, sw_q, PassKind::Stroke),
                color: argb_to_hsla(s),
            }),
        },
    }
}
