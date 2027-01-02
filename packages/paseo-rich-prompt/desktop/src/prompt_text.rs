//! Lean read-only `PaseoPromptTextView` host component and `ComponentRenderer`.
//!
//! Renders sent prompts directly over GPUI's `TextSystem` + shared `pills.rs` with zero
//! `TextareaState`, `UndoManager`, `BlinkCursor`, or `EntityInputHandler` overhead per message.
//!
//! - Synchronous `HostComponentSpec::measure` computes exact wrapped height on frame 1 using
//!   `rn-gpui`'s already-initialized `measure_text` (no 1-frame pop-in).
//! - `ComponentRenderer` hooks integrate with `rn-gpui`'s window-wide `ActiveSelection` for
//!   drag selection, double/triple click, `IBeam` cursor, context menu Copy / Select All,
//!   and exact raw-source clipboard copy.

use std::cell::{OnceCell, RefCell};
use std::collections::{HashMap, VecDeque};
use std::rc::Rc;
use std::sync::{Arc, Mutex, OnceLock};

use gpui::prelude::FluentBuilder as _;
use gpui::{
    AnyElement, App, AppContext as _, AvailableSpace, Bounds, ClipboardItem, Context, CursorStyle,
    Element, ElementId, Font, FontId, GlobalElementId, Hsla, IndentAdjustment,
    InspectorElementId, InteractiveElement as _, IntoElement, LayoutId, LineFragment,
    LineWrapperHandle, ParentElement as _, Pixels, Render, SharedString,
    StatefulInteractiveElement as _, Style, Styled as _, TextAlign, TextRun, TextSystem, Window,
    WindowTextSystem, div, point, px, rgba, size,
};
use react_native_gpui::extensions::input::{
    ButtonSet, ContextMenuItem, ContextMenuTrigger, DragPhase, EditCommand, InputContext,
    InputSpec, MouseEvent, Propagation,
};
use react_native_gpui::extensions::{
    ComponentNode, ComponentRenderer, register_component_renderer,
};
use react_native_gpui::host_component::{
    MeasureConstraint, MeasuredSize, TextStyle, measure_text, register_component, resolve_font,
};

use crate::core::{
    DEFAULT_FONT_SIZE, DEFAULT_LINE_HEIGHT, ResolvedToken, clamp_pill_max_width,
    resolve_tokens_json,
};
use crate::pills::{PillHighlight, PillTheme, hsla_from_css, pill_height, render_paseo_pill_with_highlight};
use crate::text_core::{
    HighlightSpan, LaidOutLine, LaidOutPrompt, LaidOutRun, LineWrapBackend, RunHighlight,
    SelectionState, TextMeasurer, layout_prompt_text, layout_prompt_text_with_wrapper,
    prompt_content_hash, resolve_highlights_json, text_run_highlights, visible_line_range,
};
use crate::{
    PaseoPromptTextViewChanged, PaseoPromptTextViewContext, PaseoPromptTextViewProps,
    PaseoPromptTextViewSpec, paseo_prompt_text_view_component,
};

const MENU_COPY: &str = "copy";
const MENU_SELECT_ALL: &str = "selectAll";

pub(crate) const MAX_CACHE_ENTRIES: usize = 64;
pub(crate) const MAX_CACHE_BYTES: usize = 16 * 1024 * 1024;

static APP_TEXT_SYSTEM: OnceLock<Arc<TextSystem>> = OnceLock::new();

/// Visual style configuration for `PaseoPromptTextView`.
#[derive(Clone, Debug)]
pub struct PromptTextStyle {
    pub font_family: String,
    pub font_size: f32,
    pub line_height: f32,
    pub text_color: Hsla,
    pub pill_theme: PillTheme,
    pub tooltip_bg: Hsla,
    pub tooltip_fg: Hsla,
    pub tooltip_border: Hsla,
}

impl Default for PromptTextStyle {
    fn default() -> Self {
        Self {
            font_family: default_font_family(),
            font_size: DEFAULT_FONT_SIZE,
            line_height: DEFAULT_LINE_HEIGHT,
            text_color: rgba(0xf0f4f2ff).into(),
            pill_theme: PillTheme::default(),
            tooltip_bg: rgba(0x1e2220ff).into(),
            tooltip_fg: rgba(0xf0f4f2ff).into(),
            tooltip_border: rgba(0xffffff22).into(),
        }
    }
}

fn default_font_family() -> String {
    if cfg!(target_os = "macos") {
        ".AppleSystemUIFont".to_string()
    } else {
        "Inter".to_string()
    }
}

pub(crate) fn effective_default_font_family() -> String {
    react_native_gpui::default_font_family().unwrap_or_else(default_font_family)
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) struct PromptLayoutKey {
    pub(crate) content_hash: u64,
    pub(crate) width_bits: u32,
    pub(crate) font_family: String,
    pub(crate) default_font: String,
    pub(crate) font_size_bits: u32,
    pub(crate) line_height_bits: u32,
}

impl PromptLayoutKey {
    pub(crate) fn new(
        content_hash: u64,
        wrap_width: Option<f32>,
        style: &PromptTextStyle,
        default_font: &str,
    ) -> Self {
        Self {
            content_hash,
            width_bits: wrap_width.unwrap_or(0.0).to_bits(),
            font_family: style.font_family.clone(),
            default_font: default_font.to_string(),
            font_size_bits: style.effective_font_size().to_bits(),
            line_height_bits: style.effective_line_height().to_bits(),
        }
    }

    fn matches_inputs(
        &self,
        content_hash: u64,
        wrap_width: Option<f32>,
        style: &PromptTextStyle,
        default_font: &str,
    ) -> bool {
        self.content_hash == content_hash
            && self.width_bits == wrap_width.unwrap_or(0.0).to_bits()
            && self.font_family == style.font_family
            && self.default_font == default_font
            && self.font_size_bits == style.effective_font_size().to_bits()
            && self.line_height_bits == style.effective_line_height().to_bits()
    }

    fn matches_typography(&self, other: &Self) -> bool {
        self.content_hash == other.content_hash
            && self.font_family == other.font_family
            && self.default_font == other.default_font
            && self.font_size_bits == other.font_size_bits
            && self.line_height_bits == other.line_height_bits
    }

    fn wrap_width(&self) -> Option<f32> {
        normalize_wrap_width(Some(f32::from_bits(self.width_bits)))
    }
}

struct SharedCacheEntry {
    key: PromptLayoutKey,
    doc: Arc<LaidOutPrompt>,
    estimated_bytes: usize,
}

/// Bounded thread-safe LRU cache sharing base `LaidOutPrompt` geometry (highlights empty)
/// between Yoga `measure()` and GPUI `prepaint()`.
pub(crate) struct SharedPromptLayoutCache {
    max_entries: usize,
    max_bytes: usize,
    total_bytes: usize,
    /// Ordered LRU (front) to MRU (back).
    entries: VecDeque<SharedCacheEntry>,
}

impl SharedPromptLayoutCache {
    pub(crate) fn new(max_entries: usize, max_bytes: usize) -> Self {
        Self {
            max_entries,
            max_bytes,
            total_bytes: 0,
            entries: VecDeque::new(),
        }
    }

    pub(crate) fn get_verified(
        &mut self,
        key: &PromptLayoutKey,
        source: &str,
        tokens: &[ResolvedToken],
    ) -> Option<Arc<LaidOutPrompt>> {
        let req_width = key.wrap_width();
        let pos = self
            .entries
            .iter()
            .rposition(|entry| {
                entry.key == *key
                    && entry.doc.source.as_ref() == source
                    && entry.doc.tokens.as_slice() == tokens
            })
            .or_else(|| {
                // Yoga may shrink a prompt to its measured width when lines leave slack under
                // an at-most constraint; any layout with `doc.width <= req <= offered` wraps
                // identically (skipping clamped pills below `MAX_PILL_WIDTH`).
                let req = req_width?;
                self.entries.iter().rposition(|entry| {
                    if !entry.key.matches_typography(key)
                        || entry.doc.source.as_ref() != source
                        || entry.doc.tokens.as_slice() != tokens
                    {
                        return false;
                    }
                    let offered = entry.key.wrap_width().unwrap_or(f32::INFINITY);
                    // `min_wrap_width` in `text_core` guarantees every unrefined pre-pill line end
                    // and final line width is `<= entry.doc.width`. Compare effective pill caps via
                    // `clamp_pill_max_width` so `LaidOutRun::Pill.max_width` stays identical.
                    let same_pill_cap = tokens.is_empty()
                        || clamp_pill_max_width(req) == clamp_pill_max_width(offered);
                    same_pill_cap && entry.doc.width <= req && req <= offered
                })
            })?;
        let entry = self.entries.remove(pos)?;
        let doc = entry.doc.clone();
        self.entries.push_back(entry);
        Some(doc)
    }

    pub(crate) fn insert(&mut self, key: PromptLayoutKey, doc: Arc<LaidOutPrompt>) {
        debug_assert!(
            doc.highlights.is_empty(),
            "shared geometry cache entries must not retain highlights"
        );
        let estimated_bytes = estimate_layout_bytes(&key, &doc);
        if self.max_entries == 0 || estimated_bytes > self.max_bytes {
            return;
        }
        if let Some(existing_pos) = self.entries.iter().position(|entry| {
            entry.key == key
                && entry.doc.source.as_ref() == doc.source.as_ref()
                && entry.doc.tokens == doc.tokens
        }) {
            if let Some(removed) = self.entries.remove(existing_pos) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.estimated_bytes);
            }
        }
        self.total_bytes = self.total_bytes.saturating_add(estimated_bytes);
        self.entries.push_back(SharedCacheEntry {
            key,
            doc,
            estimated_bytes,
        });
        while self.entries.len() > self.max_entries || self.total_bytes > self.max_bytes {
            let Some(evicted) = self.entries.pop_front() else {
                self.total_bytes = 0;
                break;
            };
            self.total_bytes = self.total_bytes.saturating_sub(evicted.estimated_bytes);
        }
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.entries.len()
    }

    #[cfg(test)]
    pub(crate) fn total_bytes(&self) -> usize {
        self.total_bytes
    }
}

fn estimate_layout_bytes(key: &PromptLayoutKey, doc: &LaidOutPrompt) -> usize {
    let mut bytes = std::mem::size_of::<SharedCacheEntry>()
        + key.font_family.capacity()
        + key.default_font.capacity()
        + std::mem::size_of::<LaidOutPrompt>()
        + doc.source.len()
        + doc.tokens.capacity() * std::mem::size_of::<ResolvedToken>()
        + doc.highlights.capacity() * std::mem::size_of::<HighlightSpan>()
        + doc.lines.len() * std::mem::size_of::<LaidOutLine>();
    for tok in &doc.tokens {
        bytes += tok.encoded_id.capacity()
            + tok.label.capacity()
            + tok.text.capacity()
            + tok.title.as_ref().map_or(0, String::capacity);
    }
    for line in doc.lines.iter() {
        bytes += line.runs.capacity() * std::mem::size_of::<LaidOutRun>();
    }
    bytes
}

pub(crate) fn shared_layout_cache() -> &'static Mutex<SharedPromptLayoutCache> {
    static CACHE: OnceLock<Mutex<SharedPromptLayoutCache>> = OnceLock::new();
    CACHE.get_or_init(|| {
        Mutex::new(SharedPromptLayoutCache::new(
            MAX_CACHE_ENTRIES,
            MAX_CACHE_BYTES,
        ))
    })
}

fn normalize_wrap_width(width_px: Option<f32>) -> Option<f32> {
    width_px.filter(|w| w.is_finite() && *w > 0.0)
}

fn attach_highlights(
    base: &Arc<LaidOutPrompt>,
    highlights_json: &str,
    active_index: i32,
) -> Arc<LaidOutPrompt> {
    let highlights =
        resolve_highlights_json(&base.source, &base.tokens, highlights_json, active_index);
    if highlights.is_empty() && base.highlights.is_empty() {
        return base.clone();
    }
    let mut doc = (**base).clone();
    doc.highlights = highlights;
    Arc::new(doc)
}

fn layout_prompt_with_gpui(
    text_system: &Arc<TextSystem>,
    source: &str,
    tokens: &[ResolvedToken],
    style: &PromptTextStyle,
    default_font: &str,
    wrap_width: Option<f32>,
) -> Arc<LaidOutPrompt> {
    let mut backend = GpuiLineWrapBackend::new(
        text_system,
        &style.font_family,
        default_font,
        style.effective_font_size(),
        style.text_color,
    );
    Arc::new(layout_prompt_text_with_wrapper(
        source,
        tokens,
        Vec::new(),
        style.effective_line_height(),
        wrap_width,
        &mut backend,
    ))
}

pub(crate) fn get_or_layout_shared_prompt(
    text_system: &Arc<TextSystem>,
    source: &str,
    tokens: &[ResolvedToken],
    content_hash: u64,
    style: &PromptTextStyle,
    default_font: &str,
    wrap_width: Option<f32>,
) -> Arc<LaidOutPrompt> {
    let key = PromptLayoutKey::new(content_hash, wrap_width, style, default_font);
    if let Some(hit) = shared_layout_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get_verified(&key, source, tokens)
    {
        return hit;
    }
    let laid = layout_prompt_with_gpui(text_system, source, tokens, style, default_font, wrap_width);
    shared_layout_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(key, laid.clone());
    laid
}

/// Ceil measured width/height to integer DIPs (clamped to `wrap_width`) so Yoga's
/// `NodeType::Default` nearest-pixel rounding never shrinks `bounds.size.width` below
/// `laid.width` on 1x or 2x displays.
fn ceil_measured_size(width: f32, height: f32, wrap_width: Option<f32>) -> MeasuredSize {
    let measured_w = wrap_width.map_or(width.ceil(), |mw| width.ceil().min(mw));
    MeasuredSize {
        width: measured_w,
        height: height.ceil(),
    }
}

impl PromptTextStyle {
    pub fn effective_font_size(&self) -> f32 {
        if self.font_size > 0.0 {
            self.font_size
        } else {
            DEFAULT_FONT_SIZE
        }
    }

    pub fn effective_line_height(&self) -> f32 {
        if self.line_height.is_finite() && self.line_height > 0.0 {
            self.line_height.max(1.0)
        } else {
            DEFAULT_LINE_HEIGHT
        }
    }

    fn from_props(props: &PaseoPromptTextViewProps) -> Self {
        let defaults = Self::default();
        let default_pills = PillTheme::default();
        let selection_bg = hsla_from_css(props.selection_color(), default_pills.selection_bg);
        let match_bg = hsla_from_css(props.match_highlight_color(), default_pills.match_bg);
        let active_match_bg = hsla_from_css(
            props.active_match_highlight_color(),
            default_pills.active_match_bg,
        );
        let active_match_outline = hsla_from_css(
            props.active_match_outline_color(),
            default_pills.active_match_outline,
        );
        Self {
            font_family: if props.font_family().is_empty() {
                defaults.font_family
            } else {
                props.font_family().to_string()
            },
            font_size: props.font_size() as f32,
            line_height: props.line_height() as f32,
            text_color: hsla_from_css(props.text_color(), defaults.text_color),
            pill_theme: PillTheme {
                file_bg: hsla_from_css(props.file_pill_background_color(), default_pills.file_bg),
                file_fg: hsla_from_css(props.file_pill_text_color(), default_pills.file_fg),
                accent_bg: hsla_from_css(
                    props.accent_pill_background_color(),
                    default_pills.accent_bg,
                ),
                accent_fg: hsla_from_css(
                    props.accent_pill_text_color(),
                    default_pills.accent_fg,
                ),
                outline: hsla_from_css(props.pill_outline_color(), default_pills.outline),
                selection_bg,
                match_bg,
                active_match_bg,
                active_match_outline,
            },
            tooltip_bg: hsla_from_css(props.tooltip_background_color(), defaults.tooltip_bg),
            tooltip_fg: hsla_from_css(props.tooltip_text_color(), defaults.tooltip_fg),
            tooltip_border: hsla_from_css(props.tooltip_border_color(), defaults.tooltip_border),
        }
    }
}

/// `TextMeasurer` borrowing a `WindowTextSystem` (used directly during paint and wrapped
/// by [`GpuiTextSystemMeasurer`] for input/selection handlers outside a `Window`).
struct WindowTextMeasurer<'a> {
    wts: &'a WindowTextSystem,
    font: &'a Font,
    font_size: Pixels,
    color: Hsla,
}

impl WindowTextMeasurer<'_> {
    fn shape(&self, text: &str) -> gpui::ShapedLine {
        shape_with_wts(self.wts, self.font, self.font_size, self.color, text)
    }
}

impl TextMeasurer for WindowTextMeasurer<'_> {
    fn measure_advance(&self, text: &str) -> f32 {
        if text.is_empty() {
            return 0.0;
        }
        f32::from(self.shape(text).width)
    }

    fn closest_byte_index(&self, text: &str, x: f32) -> usize {
        if text.is_empty() || x <= 0.0 {
            return 0;
        }
        self.shape(text).closest_index_for_x(px(x))
    }

    fn x_for_byte_index(&self, text: &str, byte_offset: usize) -> f32 {
        if text.is_empty() || byte_offset == 0 {
            return 0.0;
        }
        let mut clamped = byte_offset.min(text.len());
        while clamped > 0 && !text.is_char_boundary(clamped) {
            clamped -= 1;
        }
        f32::from(self.shape(text).x_for_index(clamped))
    }
}

/// Owned `TextMeasurer` backed by GPUI's `TextSystem` via a lightweight `WindowTextSystem`.
pub struct GpuiTextSystemMeasurer {
    wts: WindowTextSystem,
    pub font: Font,
    pub font_size: Pixels,
    pub color: Hsla,
}

impl GpuiTextSystemMeasurer {
    pub fn new(text_system: &Arc<TextSystem>, font_family: &str, font_size: f32, color: Hsla) -> Self {
        let font = resolve_font(font_family, &effective_default_font_family());
        Self {
            wts: WindowTextSystem::new(text_system.clone()),
            font,
            font_size: px(font_size.max(1.0)),
            color,
        }
    }

    fn as_measurer(&self) -> WindowTextMeasurer<'_> {
        WindowTextMeasurer {
            wts: &self.wts,
            font: &self.font,
            font_size: self.font_size,
            color: self.color,
        }
    }
}

fn shape_with_wts(
    wts: &WindowTextSystem,
    font: &Font,
    font_size: Pixels,
    color: Hsla,
    text: &str,
) -> gpui::ShapedLine {
    let run = TextRun {
        len: text.len(),
        font: font.clone(),
        color,
        background_color: None,
        underline: None,
        strikethrough: None,
    };
    wts.shape_line(SharedString::from(text.to_string()), font_size, &[run], None)
}

/// Fast `LineWrapBackend` over GPUI's built-in `LineWrapper` + local char-width cache.
/// Reuses one `LineWrapperHandle` across all hard lines and allocates `WindowTextSystem`
/// lazily only when an inline pill requests exact shaped advance.
pub(crate) struct GpuiLineWrapBackend {
    text_system: Arc<TextSystem>,
    wrapper: LineWrapperHandle,
    wts: OnceCell<WindowTextSystem>,
    font: Font,
    font_id: FontId,
    font_size: Pixels,
    color: Hsla,
    ascii_widths: [Option<f32>; 128],
    other_widths: HashMap<char, f32>,
    #[cfg(test)]
    exact_advance_calls: std::cell::Cell<usize>,
}

impl GpuiLineWrapBackend {
    pub(crate) fn new(
        text_system: &Arc<TextSystem>,
        font_family: &str,
        default_font: &str,
        font_size: f32,
        color: Hsla,
    ) -> Self {
        let font = resolve_font(font_family, default_font);
        let font_id = text_system.resolve_font(&font);
        let font_size_px = px(font_size.max(1.0));
        let wrapper = text_system.line_wrapper(font.clone(), font_size_px);
        Self {
            text_system: text_system.clone(),
            wrapper,
            wts: OnceCell::new(),
            font,
            font_id,
            font_size: font_size_px,
            color,
            ascii_widths: [None; 128],
            other_widths: HashMap::new(),
            #[cfg(test)]
            exact_advance_calls: std::cell::Cell::new(0),
        }
    }

    #[inline(always)]
    fn char_width(&mut self, ch: char) -> f32 {
        if (ch as u32) < 128 {
            if let Some(width) = self.ascii_widths[ch as usize] {
                return width;
            }
            let width = f32::from(self.text_system.layout_width(self.font_id, self.font_size, ch));
            self.ascii_widths[ch as usize] = Some(width);
            width
        } else if let Some(width) = self.other_widths.get(&ch) {
            *width
        } else {
            let width = f32::from(self.text_system.layout_width(self.font_id, self.font_size, ch));
            self.other_widths.insert(ch, width);
            width
        }
    }

    #[cfg(test)]
    pub(crate) fn exact_advance_calls(&self) -> usize {
        self.exact_advance_calls.get()
    }
}

impl LineWrapBackend for GpuiLineWrapBackend {
    fn wrap_plain_line(&mut self, line: &str, max_width: f32) -> Vec<usize> {
        let fragments = [LineFragment::text(line)];
        self.wrapper
            .wrap_line(&fragments, px(max_width), IndentAdjustment::NoIndent)
            .map(|boundary| boundary.ix)
            .collect()
    }

    fn measure_chars_width(&mut self, text: &str) -> f32 {
        let mut total = 0.0f32;
        for ch in text.chars() {
            total += self.char_width(ch);
        }
        total
    }

    fn measure_exact_advance(&self, text: &str) -> f32 {
        if text.is_empty() {
            return 0.0;
        }
        #[cfg(test)]
        self.exact_advance_calls.set(self.exact_advance_calls.get() + 1);
        let wts = self
            .wts
            .get_or_init(|| WindowTextSystem::new(self.text_system.clone()));
        f32::from(shape_with_wts(wts, &self.font, self.font_size, self.color, text).width)
    }
}

impl TextMeasurer for GpuiTextSystemMeasurer {
    fn measure_advance(&self, text: &str) -> f32 {
        self.as_measurer().measure_advance(text)
    }

    fn closest_byte_index(&self, text: &str, x: f32) -> usize {
        self.as_measurer().closest_byte_index(text, x)
    }

    fn x_for_byte_index(&self, text: &str, byte_offset: usize) -> f32 {
        self.as_measurer().x_for_byte_index(text, byte_offset)
    }
}

/// `TextMeasurer` backed by `rn-gpui`'s layout-thread `measure_text` (available on frame 1
/// before any view has painted).
struct HostTextMeasurer {
    style: TextStyle,
}

impl HostTextMeasurer {
    fn new(font_family: &str, font_size: f32, line_height: f32) -> Self {
        Self {
            style: TextStyle {
                family: font_family.to_string(),
                size: font_size.max(1.0),
                line_height: line_height.max(1.0),
                ..Default::default()
            },
        }
    }

    fn advance(&self, text: &str) -> f32 {
        if text.is_empty() {
            return 0.0;
        }
        // Bracket pure-whitespace runs so a shaper that trims trailing spaces still reports
        // the exact horizontal advance of spaces.
        if text.chars().all(char::is_whitespace) {
            let sentinel = self.raw_width("||");
            let wrapped = self.raw_width(&format!("|{text}|"));
            let delta = (wrapped - sentinel).max(0.0);
            if delta > 0.0 {
                return delta;
            }
            return text.chars().count() as f32 * self.style.size * 0.25;
        }
        self.raw_width(text)
    }

    fn raw_width(&self, text: &str) -> f32 {
        measure_text(text, &self.style, None)
            .map(|ext| ext.width)
            .unwrap_or_else(|| text.chars().count() as f32 * self.style.size * 0.55)
    }
}

impl TextMeasurer for HostTextMeasurer {
    fn measure_advance(&self, text: &str) -> f32 {
        self.advance(text)
    }

    fn closest_byte_index(&self, text: &str, x: f32) -> usize {
        if text.is_empty() || x <= 0.0 {
            return 0;
        }
        let mut best = 0usize;
        let mut best_dist = x.abs();
        for (idx, ch) in text.char_indices() {
            let next = idx + ch.len_utf8();
            let dist = (self.advance(&text[..next]) - x).abs();
            if dist <= best_dist {
                best_dist = dist;
                best = next;
            }
        }
        best
    }

    fn x_for_byte_index(&self, text: &str, byte_offset: usize) -> f32 {
        let mut clamped = byte_offset.min(text.len());
        while clamped > 0 && !text.is_char_boundary(clamped) {
            clamped -= 1;
        }
        self.advance(&text[..clamped])
    }
}

/// Shared state connecting `PromptTextView` (layout/render) and `PromptTextRenderer`
/// (pointer hit-testing, `ActiveSelection`, Edit commands, and context menus).
pub struct PromptTextRegistry {
    selection: Arc<SelectionState>,
    mounted: Mutex<HashMap<i32, MountedPrompt>>,
    #[cfg(test)]
    last_paint_stats: Mutex<HashMap<i32, PaintCullStats>>,
}

#[cfg(test)]
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct PaintedTextRunStats {
    pub(crate) line_index: usize,
    pub(crate) origin_y: f32,
    pub(crate) line_height: f32,
    pub(crate) ascent: f32,
    pub(crate) descent: f32,
    pub(crate) baseline_y: f32,
    pub(crate) font_family: String,
}

#[cfg(test)]
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct PrepaintedPillRunStats {
    pub(crate) line_index: usize,
    pub(crate) origin_y: f32,
    pub(crate) pill_height: f32,
    pub(crate) font_family: String,
}

#[cfg(test)]
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct PaintCullStats {
    pub(crate) visited_lines: Vec<usize>,
    pub(crate) prepainted_pills: usize,
    pub(crate) painted_text_runs: Vec<PaintedTextRunStats>,
    pub(crate) prepainted_pill_runs: Vec<PrepaintedPillRunStats>,
}

struct MountedPrompt {
    layout: Arc<LaidOutPrompt>,
    style: PromptTextStyle,
    text_system: Arc<TextSystem>,
}

impl Default for PromptTextRegistry {
    fn default() -> Self {
        Self {
            selection: Arc::new(SelectionState::default()),
            mounted: Mutex::default(),
            #[cfg(test)]
            last_paint_stats: Mutex::default(),
        }
    }
}

impl PromptTextRegistry {
    pub fn store(&self, tag: i32, layout: Arc<LaidOutPrompt>, style: PromptTextStyle, text_system: Arc<TextSystem>) {
        self.mounted
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(
                tag,
                MountedPrompt {
                    layout,
                    style,
                    text_system,
                },
            );
    }

    pub fn remove(&self, tag: i32) {
        self.mounted
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&tag);
        #[cfg(test)]
        self.last_paint_stats
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&tag);
        self.selection.clear(tag);
    }

    pub fn selection(&self) -> &SelectionState {
        &self.selection
    }

    fn get(&self, tag: i32) -> Option<(Arc<LaidOutPrompt>, PromptTextStyle, Arc<TextSystem>)> {
        self.mounted
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&tag)
            .map(|entry| (entry.layout.clone(), entry.style.clone(), entry.text_system.clone()))
    }

    #[cfg(test)]
    pub(crate) fn layout_of(&self, tag: i32) -> Option<Arc<LaidOutPrompt>> {
        self.mounted
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&tag)
            .map(|entry| entry.layout.clone())
    }

    #[cfg(test)]
    fn record_prepainted_pills(
        &self,
        tag: i32,
        count: usize,
        pill_runs: Vec<PrepaintedPillRunStats>,
    ) {
        let mut stats = self
            .last_paint_stats
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        stats
            .entry(tag)
            .and_modify(|s| {
                s.prepainted_pills = count;
                s.prepainted_pill_runs = pill_runs.clone();
            })
            .or_insert(PaintCullStats {
                visited_lines: Vec::new(),
                prepainted_pills: count,
                painted_text_runs: Vec::new(),
                prepainted_pill_runs: pill_runs,
            });
    }

    #[cfg(test)]
    fn record_painted_lines(
        &self,
        tag: i32,
        visited: Vec<usize>,
        text_runs: Vec<PaintedTextRunStats>,
    ) {
        let mut stats = self
            .last_paint_stats
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        stats
            .entry(tag)
            .and_modify(|s| {
                s.visited_lines = visited.clone();
                s.painted_text_runs = text_runs.clone();
            })
            .or_insert(PaintCullStats {
                visited_lines: visited,
                prepainted_pills: 0,
                painted_text_runs: text_runs,
                prepainted_pill_runs: Vec::new(),
            });
    }

    #[cfg(test)]
    pub(crate) fn paint_stats_of(&self, tag: i32) -> Option<PaintCullStats> {
        self.last_paint_stats
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&tag)
            .cloned()
    }
}

fn shared_registry() -> &'static Arc<PromptTextRegistry> {
    static REGISTRY: OnceLock<Arc<PromptTextRegistry>> = OnceLock::new();
    REGISTRY.get_or_init(|| Arc::new(PromptTextRegistry::default()))
}

struct PillTooltip {
    text: String,
    bg: Hsla,
    fg: Hsla,
    border: Hsla,
}

impl Render for PillTooltip {
    fn render(&mut self, _window: &mut Window, _cx: &mut Context<Self>) -> impl IntoElement {
        div()
            .px(px(6.0))
            .py(px(3.0))
            .rounded(px(4.0))
            .bg(self.bg)
            .border_1()
            .border_color(self.border)
            .text_size(px(12.0))
            .text_color(self.fg)
            .child(self.text.clone())
    }
}

/// Builds the styled pill content with prompt typography, highlight overlay, and optional
/// full-path tooltip, using its natural shaped width (no outer fixed width).
#[cfg(test)]
pub(crate) fn build_pill_content(
    tag: i32,
    doc: &LaidOutPrompt,
    style: &PromptTextStyle,
    selection: &SelectionState,
    token_index: usize,
    max_width: f32,
) -> Option<AnyElement> {
    let font = resolve_font(&style.font_family, &effective_default_font_family());
    build_pill_content_with_font(tag, doc, style, &font, selection, token_index, max_width)
}

fn build_pill_content_with_font(
    tag: i32,
    doc: &LaidOutPrompt,
    style: &PromptTextStyle,
    font: &Font,
    selection: &SelectionState,
    token_index: usize,
    max_width: f32,
) -> Option<AnyElement> {
    let tok = doc.tokens.get(token_index)?;
    let lh = style.effective_line_height();
    let font_size = style.effective_font_size();
    let clamped_max_w = clamp_pill_max_width(max_width);
    let highlight = match selection.pill_highlight(tag, doc, token_index) {
        RunHighlight::None => PillHighlight::None,
        RunHighlight::Match => PillHighlight::Match,
        RunHighlight::ActiveMatch => PillHighlight::ActiveMatch,
        RunHighlight::Selected => PillHighlight::Selected,
    };
    let pill_el = render_paseo_pill_with_highlight(
        tok.kind,
        &tok.label,
        highlight,
        px(lh),
        px(clamped_max_w),
        &style.pill_theme,
    );
    let title = tok.display_title().to_string();
    let show_tooltip = !title.is_empty() && title != tok.label;
    let tooltip_bg = style.tooltip_bg;
    let tooltip_fg = style.tooltip_fg;
    let tooltip_border = style.tooltip_border;
    let id = ElementId::Name(SharedString::from(format!("paseo-pill-{tag}-{token_index}")));
    Some(
        div()
            .id(id)
            .h(pill_height(px(lh)))
            .font(font.clone())
            .text_size(px(font_size))
            .line_height(px(lh))
            .child(pill_el)
            .when(show_tooltip, |this| {
                this.tooltip(move |_window, cx| {
                    cx.new(|_| PillTooltip {
                        text: title.clone(),
                        bg: tooltip_bg,
                        fg: tooltip_fg,
                        border: tooltip_border,
                    })
                    .into()
                })
            })
            .into_any_element(),
    )
}

/// Wraps pill content to the exact width computed by `layout_prompt_text` so
/// hit targets and tooltips stay flush with adjacent text runs.
fn build_pill_wrapper(
    tag: i32,
    doc: &LaidOutPrompt,
    style: &PromptTextStyle,
    font: &Font,
    selection: &SelectionState,
    token_index: usize,
    pill_width: f32,
    max_width: f32,
) -> Option<AnyElement> {
    let clamped_w = pill_width.max(0.0).min(clamp_pill_max_width(max_width));
    let content =
        build_pill_content_with_font(tag, doc, style, font, selection, token_index, max_width)?;
    Some(div().w(px(clamped_w)).child(content).into_any_element())
}

/// Paints visible highlight backgrounds and shaped text runs of `doc` inside `bounds`,
/// culling lines outside `window.content_mask().bounds` in O(1) and reusing the window's
/// persistent `WindowTextSystem`.
fn paint_prompt_text_runs(
    tag: i32,
    doc: &LaidOutPrompt,
    style: &PromptTextStyle,
    selection: &SelectionState,
    registry: &PromptTextRegistry,
    bounds: Bounds<Pixels>,
    window: &mut Window,
    cx: &mut App,
) {
    let lh = style.effective_line_height();
    let mask = window.content_mask().bounds;
    let visible = visible_line_range(
        doc.lines.len(),
        lh,
        f32::from(bounds.origin.y),
        f32::from(mask.origin.y),
        f32::from(mask.origin.y + mask.size.height),
    );
    if visible.is_empty() {
        #[cfg(test)]
        registry.record_painted_lines(tag, Vec::new(), Vec::new());
        #[cfg(not(test))]
        let _ = registry;
        return;
    }

    let font_size = style.effective_font_size();
    let font_size_px = px(font_size);
    let font = resolve_font(&style.font_family, &effective_default_font_family());
    let wts = window.text_system().clone();
    let selected_range = selection.selected_range(tag, doc);
    let paint_measurer = (!doc.highlights.is_empty() || selected_range.is_some()).then_some(
        WindowTextMeasurer {
            wts: &wts,
            font: &font,
            font_size: font_size_px,
            color: style.text_color,
        },
    );

    #[cfg(test)]
    let mut visited_lines: Vec<usize> = Vec::new();
    #[cfg(test)]
    let mut painted_text_runs: Vec<PaintedTextRunStats> = Vec::new();
    for (offset, line) in doc.lines[visible.clone()].iter().enumerate() {
        let line_index = visible.start + offset;
        #[cfg(test)]
        visited_lines.push(line_index);
        #[cfg(not(test))]
        let _ = line_index;
        let row_y = f32::from(bounds.origin.y) + line.y;
        for run in &line.runs {
            let LaidOutRun::Text { range, x, .. } = run else {
                continue;
            };
            let run_x = f32::from(bounds.origin.x) + *x;
            if let Some(measurer) = paint_measurer.as_ref() {
                let slices = text_run_highlights(
                    &doc.source,
                    range,
                    &doc.highlights,
                    selected_range.as_ref(),
                    measurer,
                );
                for slice in slices {
                    let bg = match slice.kind {
                        RunHighlight::None => continue,
                        RunHighlight::Match => style.pill_theme.match_bg,
                        RunHighlight::ActiveMatch => style.pill_theme.active_match_bg,
                        RunHighlight::Selected => style.pill_theme.selection_bg,
                    };
                    window.paint_quad(gpui::fill(
                        Bounds::new(
                            point(px(run_x + slice.x), px(row_y)),
                            size(px(slice.width), px(lh)),
                        ),
                        bg,
                    ));
                }
            }
            let slice_str = &doc.source[range.clone()];
            if slice_str.is_empty() {
                continue;
            }
            let shaped = shape_with_wts(&wts, &font, font_size_px, style.text_color, slice_str);
            // `ShapedLine::paint` already adds half-leading `(line_height - ascent - descent) / 2`
            // from `origin.y`. Pass `row_y` (line-box top) so plain text shares the exact same
            // baseline as inline pills (`row_y + (lh - pill_h) / 2` with `line_height = pill_h`)
            // and `PaseoPromptEditorView`.
            #[cfg(test)]
            {
                let shaped_ascent = f32::from(shaped.ascent);
                let shaped_descent = f32::from(shaped.descent);
                let baseline_y =
                    row_y + (lh - shaped_ascent - shaped_descent) * 0.5 + shaped_ascent;
                painted_text_runs.push(PaintedTextRunStats {
                    line_index,
                    origin_y: row_y,
                    line_height: lh,
                    ascent: shaped_ascent,
                    descent: shaped_descent,
                    baseline_y,
                    font_family: font.family.to_string(),
                });
            }
            let _ = shaped.paint(
                point(px(run_x), px(row_y)),
                px(lh),
                TextAlign::Left,
                None,
                window,
                cx,
            );
        }
    }
    #[cfg(test)]
    registry.record_painted_lines(tag, visited_lines, painted_text_runs);
    #[cfg(not(test))]
    let _ = registry;
}

/// `ComponentRenderer` wiring `PaseoPromptTextView` into `rn-gpui`'s window-wide
/// `ActiveSelection`, drag gestures, `IBeam` cursor, context menu, and Edit commands.
pub struct PromptTextRenderer {
    registry: Arc<PromptTextRegistry>,
}

impl PromptTextRenderer {
    pub fn new(registry: Arc<PromptTextRegistry>) -> Self {
        Self { registry }
    }
}

impl ComponentRenderer for PromptTextRenderer {
    fn render(
        &self,
        _node: &ComponentNode,
        _window: &mut Window,
        _cx: &mut App,
    ) -> Option<AnyElement> {
        None
    }

    fn input(&self, _node: &ComponentNode) -> InputSpec {
        InputSpec {
            mouse_buttons: ButtonSet::all(),
            drag: true,
            context_menu: true,
            cursor: Some(react_native_gpui::extensions::input::CursorStyle::Text),
            ..Default::default()
        }
    }

    fn claims_press(&self, _node: &ComponentNode) -> bool {
        true
    }

    fn on_mouse_down(
        &self,
        node: &ComponentNode,
        event: &MouseEvent,
        cx: &mut InputContext<'_>,
    ) -> Propagation {
        if (event.buttons & 1) == 0 {
            return Propagation::Continue;
        }
        let Some((doc, style, ts)) = self.registry.get(node.tag) else {
            return Propagation::Continue;
        };
        let measurer = GpuiTextSystemMeasurer::new(
            &ts,
            &style.font_family,
            style.effective_font_size(),
            style.text_color,
        );
        let point = (f32::from(event.local.x), f32::from(event.local.y));
        self.registry
            .selection
            .press(node.tag, &doc, &measurer, point, event.click_count);
        cx.claim_selection();
        cx.request_frame();
        Propagation::Stop
    }

    fn on_mouse_up(
        &self,
        node: &ComponentNode,
        _event: &MouseEvent,
        _cx: &mut InputContext<'_>,
    ) -> Propagation {
        self.registry.selection.finish(node.tag);
        Propagation::Continue
    }

    fn on_drag(
        &self,
        node: &ComponentNode,
        phase: DragPhase,
        event: &MouseEvent,
        cx: &mut InputContext<'_>,
    ) -> Propagation {
        let Some((doc, style, ts)) = self.registry.get(node.tag) else {
            return Propagation::Continue;
        };
        if phase == DragPhase::Start {
            cx.claim_selection();
            cx.capture_pointer();
        }
        if phase != DragPhase::Cancel {
            let measurer = GpuiTextSystemMeasurer::new(
                &ts,
                &style.font_family,
                style.effective_font_size(),
                style.text_color,
            );
            let point = (f32::from(event.local.x), f32::from(event.local.y));
            self.registry
                .selection
                .extend(node.tag, &doc, &measurer, point);
        }
        if matches!(phase, DragPhase::End | DragPhase::Cancel) {
            self.registry.selection.finish(node.tag);
            cx.release_pointer();
        }
        cx.request_frame();
        Propagation::Stop
    }

    fn on_context_menu(
        &self,
        node: &ComponentNode,
        trigger: &ContextMenuTrigger,
        cx: &mut InputContext<'_>,
    ) -> Propagation {
        let Some((doc, _style, _ts)) = self.registry.get(node.tag) else {
            return Propagation::Continue;
        };
        let tag = node.tag;
        let selection = self.registry.selection.clone();
        let has_selection = selection.has_selection(tag, &doc);
        let mut copy = ContextMenuItem::new(MENU_COPY, "Copy");
        if !has_selection {
            copy = copy.disabled();
        }
        cx.claim_selection();
        cx.show_menu(
            vec![copy, ContextMenuItem::new(MENU_SELECT_ALL, "Select All")],
            trigger.position,
            move |id, cx| match id {
                MENU_COPY => copy_selection(&selection, tag, &doc, cx),
                MENU_SELECT_ALL => {
                    selection.select_all(tag, &doc);
                    cx.refresh_windows();
                }
                _ => {}
            },
        );
        Propagation::Stop
    }

    fn clear_selection(&self, node: &ComponentNode, _cx: &mut App) {
        self.registry.selection.clear(node.tag);
    }

    fn on_edit_command(&self, node: &ComponentNode, command: EditCommand, cx: &mut App) -> bool {
        let Some((doc, _style, _ts)) = self.registry.get(node.tag) else {
            return false;
        };
        match command {
            EditCommand::Copy => {
                copy_selection(&self.registry.selection, node.tag, &doc, cx);
                false
            }
            EditCommand::SelectAll => {
                self.registry.selection.select_all(node.tag, &doc);
                true
            }
            _ => false,
        }
    }
}

fn copy_selection(selection: &SelectionState, tag: i32, doc: &LaidOutPrompt, cx: &mut App) {
    let text = selection.selected_text(tag, doc).unwrap_or_default();
    cx.write_to_clipboard(ClipboardItem::new_string(text));
}

pub(crate) struct CachedLayout {
    key: PromptLayoutKey,
    source: Arc<str>,
    tokens: Arc<Vec<ResolvedToken>>,
    highlights_json: Arc<str>,
    active_index: i32,
    doc: Arc<LaidOutPrompt>,
}

/// `PromptTextView`'s custom GPUI element so text and inline pills always lay out at the
/// exact Yoga-resolved `bounds.size.width` on frame 1 (zero viewport-width lag on narrow
/// message bubbles or live sidebar resizes).
pub(crate) struct PromptTextElement {
    pub(crate) tag: i32,
    pub(crate) source: Arc<str>,
    pub(crate) tokens: Arc<Vec<ResolvedToken>>,
    pub(crate) content_hash: u64,
    pub(crate) highlights_json: Arc<str>,
    pub(crate) active_index: i32,
    pub(crate) style: PromptTextStyle,
    pub(crate) registry: Arc<PromptTextRegistry>,
    pub(crate) text_system: Arc<TextSystem>,
    pub(crate) layout_cache: Rc<RefCell<Option<CachedLayout>>>,
}

pub(crate) struct PromptTextPrepaintState {
    doc: Arc<LaidOutPrompt>,
    pills: Vec<AnyElement>,
}

impl IntoElement for PromptTextElement {
    type Element = Self;

    fn into_element(self) -> Self::Element {
        self
    }
}

impl Element for PromptTextElement {
    type RequestLayoutState = ();
    type PrepaintState = PromptTextPrepaintState;

    fn id(&self) -> Option<ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static core::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, Self::RequestLayoutState) {
        let mut layout_style = Style::default();
        layout_style.size.width = gpui::relative(1.0).into();
        layout_style.size.height = gpui::relative(1.0).into();
        (window.request_layout(layout_style, [], cx), ())
    }

    fn prepaint(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        _request_layout: &mut Self::RequestLayoutState,
        window: &mut Window,
        cx: &mut App,
    ) -> Self::PrepaintState {
        let lh = self.style.effective_line_height();
        let default_font = effective_default_font_family();
        let wrap_width = normalize_wrap_width(Some(f32::from(bounds.size.width)));
        let doc = {
            let cached = self.layout_cache.borrow();
            match cached.as_ref() {
                // O(1) steady-state frame hit via `PromptLayoutKey::matches_inputs` + Arc pointer
                // identity; avoids String clones, SipHash, and full-source memcmp every repaint.
                Some(entry)
                    if entry.key.matches_inputs(
                        self.content_hash,
                        wrap_width,
                        &self.style,
                        &default_font,
                    ) && entry.active_index == self.active_index
                        && Arc::ptr_eq(&entry.source, &self.source)
                        && Arc::ptr_eq(&entry.tokens, &self.tokens)
                        && (Arc::ptr_eq(&entry.highlights_json, &self.highlights_json)
                            || entry.highlights_json.as_ref() == self.highlights_json.as_ref()) =>
                {
                    Some(entry.doc.clone())
                }
                _ => None,
            }
        }
        .unwrap_or_else(|| {
            let base = get_or_layout_shared_prompt(
                &self.text_system,
                &self.source,
                &self.tokens,
                self.content_hash,
                &self.style,
                &default_font,
                wrap_width,
            );
            let laid = attach_highlights(&base, &self.highlights_json, self.active_index);
            let key = PromptLayoutKey::new(self.content_hash, wrap_width, &self.style, &default_font);
            self.layout_cache.replace(Some(CachedLayout {
                key,
                source: self.source.clone(),
                tokens: self.tokens.clone(),
                highlights_json: self.highlights_json.clone(),
                active_index: self.active_index,
                doc: laid.clone(),
            }));
            laid
        });
        self.registry.store(
            self.tag,
            doc.clone(),
            self.style.clone(),
            self.text_system.clone(),
        );

        let mask = window.content_mask().bounds;
        let visible = visible_line_range(
            doc.lines.len(),
            lh,
            f32::from(bounds.origin.y),
            f32::from(mask.origin.y),
            f32::from(mask.origin.y + mask.size.height),
        );
        let pill_h = pill_height(px(lh));
        let pill_offset_y = ((lh - f32::from(pill_h)) * 0.5).max(0.0);
        let pill_font = OnceCell::new();
        let mut pills = Vec::new();
        #[cfg(test)]
        let mut prepainted_pill_runs = Vec::new();
        for (offset, line) in doc.lines[visible.clone()].iter().enumerate() {
            let line_index = visible.start + offset;
            #[cfg(not(test))]
            let _ = line_index;
            for run in &line.runs {
                let LaidOutRun::Pill {
                    token_index,
                    x,
                    width,
                    max_width,
                    ..
                } = run
                else {
                    continue;
                };
                let font =
                    pill_font.get_or_init(|| resolve_font(&self.style.font_family, &default_font));
                let Some(mut wrapper) = build_pill_wrapper(
                    self.tag,
                    &doc,
                    &self.style,
                    font,
                    self.registry.selection(),
                    *token_index,
                    *width,
                    *max_width,
                ) else {
                    continue;
                };
                let available = size(
                    AvailableSpace::Definite(px((*width).min(*max_width))),
                    AvailableSpace::Definite(pill_h),
                );
                let _ = wrapper.layout_as_root(available, window, cx);
                let origin = point(
                    bounds.origin.x + px(*x),
                    bounds.origin.y + px(line.y + pill_offset_y),
                );
                wrapper.prepaint_at(origin, window, cx);
                #[cfg(test)]
                prepainted_pill_runs.push(PrepaintedPillRunStats {
                    line_index,
                    origin_y: f32::from(origin.y),
                    pill_height: f32::from(pill_h),
                    font_family: font.family.to_string(),
                });
                pills.push(wrapper);
            }
        }
        #[cfg(test)]
        self.registry
            .record_prepainted_pills(self.tag, pills.len(), prepainted_pill_runs);
        PromptTextPrepaintState { doc, pills }
    }

    fn paint(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        _request_layout: &mut Self::RequestLayoutState,
        prepaint: &mut Self::PrepaintState,
        window: &mut Window,
        cx: &mut App,
    ) {
        paint_prompt_text_runs(
            self.tag,
            &prepaint.doc,
            &self.style,
            self.registry.selection(),
            &self.registry,
            bounds,
            window,
            cx,
        );
        for mut pill_el in prepaint.pills.drain(..) {
            pill_el.paint(window, cx);
        }
    }
}

/// Parsed tokens depend only on `(source, tokens_json)`. Layout and highlight validity
/// live in `PromptTextElement::prepaint()` against `PromptLayoutKey`.
struct CachedPromptTokens {
    source: Arc<str>,
    tokens_json: Arc<str>,
    tokens: Arc<Vec<ResolvedToken>>,
    content_hash: u64,
}

/// Lean `PaseoPromptTextView` host component instance.
pub struct PromptTextView {
    tag: i32,
    registry: Arc<PromptTextRegistry>,
    cached_tokens: Option<CachedPromptTokens>,
    layout_cache: Rc<RefCell<Option<CachedLayout>>>,
}

impl Drop for PromptTextView {
    fn drop(&mut self) {
        self.registry.remove(self.tag);
    }
}

impl PaseoPromptTextViewSpec for PromptTextView {
    fn measure(
        props: &PaseoPromptTextViewProps,
        constraint: &MeasureConstraint,
    ) -> Option<MeasuredSize> {
        let source = props.source();
        let tokens = resolve_tokens_json(source, props.tokens_json());
        let style = PromptTextStyle::from_props(props);
        let wrap_width = normalize_wrap_width(constraint.text_width());
        if let Some(ts) = APP_TEXT_SYSTEM.get() {
            let default_font = effective_default_font_family();
            let content_hash = prompt_content_hash(source, &tokens);
            let laid = get_or_layout_shared_prompt(
                ts,
                source,
                &tokens,
                content_hash,
                &style,
                &default_font,
                wrap_width,
            );
            return Some(ceil_measured_size(laid.width, laid.height, wrap_width));
        }
        // Fallback when `APP_TEXT_SYSTEM` is not initialized (e.g. standalone unit tests).
        // Deliberately skips the shared LRU so `HostTextMeasurer` metrics never leak into
        // `TextSystem`-backed `prepaint()`.
        let lh = style.effective_line_height();
        let font_size = style.effective_font_size();
        let measurer = HostTextMeasurer::new(&style.font_family, font_size, lh);
        let laid = layout_prompt_text(source, &tokens, Vec::new(), lh, wrap_width, &measurer);
        Some(ceil_measured_size(laid.width, laid.height, wrap_width))
    }

    fn create(_props: &PaseoPromptTextViewProps, cx: &mut PaseoPromptTextViewContext) -> Self {
        Self {
            tag: cx.host().tag,
            registry: shared_registry().clone(),
            cached_tokens: None,
            layout_cache: Rc::new(RefCell::new(None)),
        }
    }

    fn update(
        &mut self,
        props: &PaseoPromptTextViewProps,
        _changed: PaseoPromptTextViewChanged,
        _cx: &mut PaseoPromptTextViewContext,
    ) {
        let tokens_changed = self.cached_tokens.as_ref().is_some_and(|cached| {
            cached.source.as_ref() != props.source()
                || cached.tokens_json.as_ref() != props.tokens_json()
        });
        if tokens_changed {
            self.cached_tokens = None;
        }
    }

    fn render(
        &mut self,
        props: &PaseoPromptTextViewProps,
        _window: &mut Window,
        cx: &mut PaseoPromptTextViewContext,
    ) -> AnyElement {
        let Some(ts) = cx.host_mut().app().map(|app| app.text_system().clone()) else {
            return div().into_any_element();
        };
        let source_str = props.source();
        let tokens_json = props.tokens_json();
        let highlights_json: Arc<str> = Arc::from(props.highlight_ranges_json());
        let active_idx = props.active_highlight_index();
        let style = PromptTextStyle::from_props(props);

        let (source, tokens, content_hash) = match &self.cached_tokens {
            Some(cached)
                if cached.source.as_ref() == source_str
                    && cached.tokens_json.as_ref() == tokens_json =>
            {
                (
                    cached.source.clone(),
                    cached.tokens.clone(),
                    cached.content_hash,
                )
            }
            _ => {
                let src: Arc<str> = Arc::from(source_str);
                let toks_json: Arc<str> = Arc::from(tokens_json);
                let toks = Arc::new(resolve_tokens_json(source_str, tokens_json));
                let hash = prompt_content_hash(&src, &toks);
                self.cached_tokens = Some(CachedPromptTokens {
                    source: src.clone(),
                    tokens_json: toks_json,
                    tokens: toks.clone(),
                    content_hash: hash,
                });
                (src, toks, hash)
            }
        };

        let a11y_label = if props.accessibility_label().is_empty() {
            source.clone()
        } else {
            Arc::from(props.accessibility_label())
        };

        div()
            .id(("paseo-prompt-text", self.tag as u64))
            .size_full()
            .cursor(CursorStyle::IBeam)
            .aria_label(a11y_label.to_string())
            .child(PromptTextElement {
                tag: self.tag,
                source,
                tokens,
                content_hash,
                highlights_json,
                active_index: active_idx,
                style,
                registry: self.registry.clone(),
                text_system: ts,
                layout_cache: self.layout_cache.clone(),
            })
            .into_any_element()
    }
}

pub(crate) fn capture_app_text_system(cx: &mut App) {
    let _ = APP_TEXT_SYSTEM.set(cx.text_system().clone());
}

pub fn register() {
    react_native_gpui::register_app_init(Arc::new(capture_app_text_system));
    register_component(paseo_prompt_text_view_component::<PromptTextView>());
    register_component_renderer(
        "PaseoPromptTextView",
        Arc::new(PromptTextRenderer::new(shared_registry().clone())),
    );
}
