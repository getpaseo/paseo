//! Shared Paseo inline pill visual renderer.
//!
//! Used by `PaseoPromptEditorView` (T1) and designed to be reused directly by
//! `PaseoPromptTextView` (T2) so composer pills and sent-prompt pills stay pixel-identical.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use gpui::prelude::FluentBuilder as _;
use gpui::{
    AnyElement, Hsla, Image, ImageFormat, IntoElement, ParentElement as _, Pixels, Styled as _,
    div, img, px, rgba,
};
use gpui_base::input::{InlineToken, InlineTokenContext, InlineTokenSpan, InputContent};

use crate::core::{
    MIN_PILL_HEIGHT, PILL_GAP, PILL_ICON_SIZE, PILL_PADDING_X, PILL_RADIUS, PillKind,
    ResolvedToken, clamp_pill_max_width, parse_css_color,
};
use crate::file_icons::file_icon_svg;

/// Visual highlight state painted over a pill without changing its layout bounds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PillHighlight {
    None,
    /// 1px inner focus ring only (used by the editable composer on selected pills).
    Outlined,
    /// Selection tint + 1px inner focus ring (used by read-only prompt text).
    Selected,
    /// Inactive Chat Find match highlight.
    Match,
    /// Active Chat Find match highlight.
    ActiveMatch,
}

/// Theme colors for inline pills (`file`, `command`, `skill`), selection, and search highlights.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PillTheme {
    pub file_bg: Hsla,
    pub file_fg: Hsla,
    pub accent_bg: Hsla,
    pub accent_fg: Hsla,
    pub outline: Hsla,
    pub selection_bg: Hsla,
    pub match_bg: Hsla,
    pub active_match_bg: Hsla,
    pub active_match_outline: Hsla,
}

impl Default for PillTheme {
    fn default() -> Self {
        Self {
            file_bg: rgba(0xffffff14).into(),
            file_fg: rgba(0xe8eceaff).into(),
            accent_bg: rgba(0x4ade8029).into(),
            accent_fg: rgba(0x4ade80ff).into(),
            outline: rgba(0x4ade80ff).into(),
            selection_bg: rgba(0x4ade8044).into(),
            match_bg: rgba(0xfacc1544).into(),
            active_match_bg: rgba(0xf9731666).into(),
            active_match_outline: rgba(0xf97316ff).into(),
        }
    }
}

pub fn hsla_from_css(raw: &str, fallback: Hsla) -> Hsla {
    let Some([r, g, b, a]) = parse_css_color(raw) else {
        return fallback;
    };
    let packed = (u32::from(r) << 24) | (u32::from(g) << 16) | (u32::from(b) << 8) | u32::from(a);
    rgba(packed).into()
}

/// Returns a cached SVG `Image` for `file_name`, matching Paseo's OKLab-toned Material file icons.
pub fn cached_file_icon(file_name: &str) -> Arc<Image> {
    static CACHE: OnceLock<Mutex<HashMap<&'static str, Arc<Image>>>> = OnceLock::new();
    let (key, svg) = file_icon_svg(file_name);
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = cache.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    guard
        .entry(key)
        .or_insert_with(|| Arc::new(Image::from_bytes(ImageFormat::Svg, svg.as_bytes().to_vec())))
        .clone()
}

/// Builds a `gpui_base::input::InputContent` from `text` and validated `ResolvedToken` spans.
pub fn build_input_content(text: &str, tokens: &[ResolvedToken]) -> InputContent {
    let mut content = InputContent::new(text.to_string());
    for tok in tokens {
        if tok.range.start >= tok.range.end || tok.range.end > text.len() {
            continue;
        }
        let inline = InlineToken::new(tok.encoded_id.clone(), tok.text.clone())
            .with_label(tok.label.clone());
        if let Ok(next) = content.clone().with_token(tok.range.clone(), inline) {
            content = next;
        }
    }
    content
}

/// Converts live `InlineTokenSpan` entries back into pure `ResolvedToken` records.
pub fn resolved_tokens_from_spans(spans: &[InlineTokenSpan]) -> Vec<ResolvedToken> {
    spans
        .iter()
        .map(|span| {
            let id = span.token().id().as_ref().to_string();
            ResolvedToken {
                range: span.range().clone(),
                kind: PillKind::from_token_id(&id),
                encoded_id: id,
                label: span.token().label().as_ref().to_string(),
                text: span.token().text().as_ref().to_string(),
                title: None,
            }
        })
        .collect()
}

/// Computes the exact pill height (`calc(1lh - 2px)`) so lines with pills never inflate vertically.
pub fn pill_height(line_height: Pixels) -> Pixels {
    (line_height - px(2.0)).max(px(MIN_PILL_HEIGHT))
}

/// Renders one Paseo pill (`file`, `command`, `skill`) at exact `calc(1lh - 2px)` height,
/// with basename ellipsis truncation and a zero-layout-shift 1px inner focus outline when selected.
pub fn render_paseo_pill(
    kind: PillKind,
    label: &str,
    selected: bool,
    line_height: Pixels,
    max_width: Pixels,
    theme: &PillTheme,
) -> AnyElement {
    let highlight = if selected {
        PillHighlight::Outlined
    } else {
        PillHighlight::None
    };
    render_paseo_pill_with_highlight(kind, label, highlight, line_height, max_width, theme)
}

/// Renders one Paseo pill with an explicit visual highlight overlay (`Selected`, `Match`,
/// `ActiveMatch`, or `Outlined`) without changing layout bounds.
pub fn render_paseo_pill_with_highlight(
    kind: PillKind,
    label: &str,
    highlight: PillHighlight,
    line_height: Pixels,
    max_width: Pixels,
    theme: &PillTheme,
) -> AnyElement {
    let height = pill_height(line_height);
    let (bg, fg) = match kind {
        PillKind::File => (theme.file_bg, theme.file_fg),
        PillKind::Command | PillKind::Skill => (theme.accent_bg, theme.accent_fg),
    };
    let max_pill_w = px(clamp_pill_max_width(f32::from(max_width)));

    let label_el = div()
        .min_w_0()
        .flex_shrink(1.0)
        .overflow_hidden()
        .text_ellipsis()
        .whitespace_nowrap()
        .line_height(height)
        .child(label.to_string());

    let overlay = match highlight {
        PillHighlight::None => None,
        PillHighlight::Outlined => Some((None, Some(theme.outline))),
        PillHighlight::Selected => Some((Some(theme.selection_bg), Some(theme.outline))),
        PillHighlight::Match => Some((Some(theme.match_bg), None)),
        PillHighlight::ActiveMatch => Some((
            Some(theme.active_match_bg),
            Some(theme.active_match_outline),
        )),
    };

    // Paint the fill/outline overlay as an absolute sibling outside the inner `overflow_hidden`
    // pill body so `gpui-fast`'s rounded clip never culls the overlay quad while keeping layout
    // bounds identical regardless of `highlight`.
    let body = div()
        .flex()
        .flex_row()
        .items_center()
        .gap(px(PILL_GAP))
        .h(height)
        .max_w(max_pill_w)
        .px(px(PILL_PADDING_X))
        .rounded(px(PILL_RADIUS))
        .bg(bg)
        .text_color(fg)
        .overflow_hidden()
        .when(kind == PillKind::File, |this| {
            let icon = cached_file_icon(label);
            this.child(
                img(icon)
                    .w(px(PILL_ICON_SIZE))
                    .h(px(PILL_ICON_SIZE))
                    .flex_shrink_0(),
            )
        })
        .child(label_el);

    div()
        .relative()
        .h(height)
        .max_w(max_pill_w)
        .child(body)
        .when_some(overlay, |this, (fill, border)| {
            this.child(
                div()
                    .absolute()
                    .inset_0()
                    .rounded(px(PILL_RADIUS))
                    .when_some(fill, |el, color| el.bg(color))
                    .when_some(border, |el, color| el.border_1().border_color(color)),
            )
        })
        .into_any_element()
}

pub fn render_inline_token_context(ctx: &InlineTokenContext, theme: &PillTheme) -> AnyElement {
    let kind = PillKind::from_token_id(ctx.token().id().as_ref());
    render_paseo_pill(
        kind,
        ctx.token().label().as_ref(),
        ctx.is_selected(),
        ctx.line_height(),
        ctx.available_width(),
        theme,
    )
}
