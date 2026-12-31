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

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::{Arc, Mutex, OnceLock};

use gpui::prelude::FluentBuilder as _;
use gpui::{
    AnyElement, App, AppContext as _, AvailableSpace, Bounds, ClipboardItem, Context, CursorStyle,
    Element, ElementId, Font, GlobalElementId, Hsla, InspectorElementId, InteractiveElement as _,
    IntoElement, LayoutId, ParentElement as _, Pixels, Render, SharedString,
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
    DEFAULT_FONT_SIZE, DEFAULT_LINE_HEIGHT, ResolvedToken, resolve_tokens_json,
};
use crate::pills::{PillHighlight, PillTheme, hsla_from_css, pill_height, render_paseo_pill_with_highlight};
use crate::text_core::{
    LaidOutPrompt, LaidOutRun, RunHighlight, SelectionState, TextMeasurer, layout_prompt_text,
    resolve_highlights_json, text_run_highlights,
};
use crate::{
    PaseoPromptTextViewChanged, PaseoPromptTextViewContext, PaseoPromptTextViewProps,
    PaseoPromptTextViewSpec, paseo_prompt_text_view_component,
};

const MENU_COPY: &str = "copy";
const MENU_SELECT_ALL: &str = "selectAll";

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

impl PromptTextStyle {
    pub fn effective_font_size(&self) -> f32 {
        if self.font_size > 0.0 {
            self.font_size
        } else {
            DEFAULT_FONT_SIZE
        }
    }

    pub fn effective_line_height(&self) -> f32 {
        if self.line_height > 0.0 {
            self.line_height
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

/// `TextMeasurer` backed by GPUI's `TextSystem` via a lightweight `WindowTextSystem`.
pub struct GpuiTextSystemMeasurer {
    wts: WindowTextSystem,
    pub font: Font,
    pub font_size: Pixels,
    pub color: Hsla,
}

impl GpuiTextSystemMeasurer {
    pub fn new(text_system: &Arc<TextSystem>, font_family: &str, font_size: f32, color: Hsla) -> Self {
        let font = resolve_font(font_family, &default_font_family());
        Self {
            wts: WindowTextSystem::new(text_system.clone()),
            font,
            font_size: px(font_size.max(1.0)),
            color,
        }
    }

    fn shape(&self, text: &str) -> gpui::ShapedLine {
        let run = TextRun {
            len: text.len(),
            font: self.font.clone(),
            color: self.color,
            background_color: None,
            underline: None,
            strikethrough: None,
        };
        self.wts
            .shape_line(SharedString::from(text.to_string()), self.font_size, &[run], None)
    }
}

impl TextMeasurer for GpuiTextSystemMeasurer {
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

/// Renders one positioned pill wrapper with highlight overlay and optional full-path tooltip.
fn build_pill_wrapper(
    tag: i32,
    doc: &LaidOutPrompt,
    style: &PromptTextStyle,
    selection: &SelectionState,
    token_index: usize,
    max_width: f32,
) -> Option<AnyElement> {
    let tok = doc.tokens.get(token_index)?;
    let lh = style.effective_line_height();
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
        px(max_width),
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

/// Paints all highlight backgrounds and shaped text runs of `doc` inside `bounds`.
fn paint_prompt_text_runs(
    tag: i32,
    doc: &LaidOutPrompt,
    style: &PromptTextStyle,
    selection: &SelectionState,
    text_system: &Arc<TextSystem>,
    bounds: Bounds<Pixels>,
    window: &mut Window,
    cx: &mut App,
) {
    let lh = style.effective_line_height();
    let font_size = style.effective_font_size();
    let font = resolve_font(&style.font_family, &default_font_family());
    let paint_measurer = GpuiTextSystemMeasurer {
        wts: WindowTextSystem::new(text_system.clone()),
        font: font.clone(),
        font_size: px(font_size),
        color: style.text_color,
    };
    let font_id = text_system.resolve_font(&font);
    let ascent = f32::from(text_system.ascent(font_id, px(font_size)));
    let descent = f32::from(text_system.descent(font_id, px(font_size))).abs();
    let text_offset_y = ((lh - (ascent + descent)) * 0.5).max(0.0);
    let selected_range = selection.selected_range(tag, doc);

    for line in &doc.lines {
        let row_y = f32::from(bounds.origin.y) + line.y;
        for run in &line.runs {
            let LaidOutRun::Text { range, x, .. } = run else {
                continue;
            };
            let run_x = f32::from(bounds.origin.x) + *x;
            let slices = text_run_highlights(
                &doc.source,
                range,
                &doc.highlights,
                selected_range.as_ref(),
                &paint_measurer,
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
            let slice_str = &doc.source[range.clone()];
            if slice_str.is_empty() {
                continue;
            }
            let shaped = paint_measurer.shape(slice_str);
            let _ = shaped.paint(
                point(px(run_x), px(row_y + text_offset_y)),
                px(lh),
                TextAlign::Left,
                None,
                window,
                cx,
            );
        }
    }
}

/// Renders a laid-out prompt with verbatim text, inline pills, Chat Find match highlights,
/// selection highlights, `IBeam` cursor, and file-pill hover tooltips.
#[cfg(test)]
pub fn render_laid_out_prompt(
    tag: i32,
    doc: &Arc<LaidOutPrompt>,
    style: &PromptTextStyle,
    selection: &SelectionState,
    text_system: &Arc<TextSystem>,
) -> AnyElement {
    let lh = style.effective_line_height();
    let font_size = style.effective_font_size();
    let pill_h = pill_height(px(lh));
    let pill_offset_y = ((lh - f32::from(pill_h)) * 0.5).max(0.0);

    let mut root = div()
        .relative()
        .w_full()
        .h(px(doc.height))
        .cursor(CursorStyle::IBeam)
        .font_family(style.font_family.clone())
        .text_size(px(font_size))
        .line_height(px(lh));

    let doc_for_canvas = doc.clone();
    let style_for_canvas = style.clone();
    let ts_for_canvas = text_system.clone();
    let selected_range = selection.selected_range(tag, doc);
    let text_canvas = gpui::canvas(
        |_bounds, _window, _cx| (),
        move |bounds, (), window, cx| {
            let paint_sel = SelectionState::default();
            if let Some(range) = &selected_range {
                paint_sel.select_range_for_paint(tag, &doc_for_canvas, range.clone());
            }
            paint_prompt_text_runs(
                tag,
                &doc_for_canvas,
                &style_for_canvas,
                &paint_sel,
                &ts_for_canvas,
                bounds,
                window,
                cx,
            );
        },
    )
    .absolute()
    .inset_0();
    root = root.child(text_canvas);

    for line in &doc.lines {
        for run in &line.runs {
            let LaidOutRun::Pill {
                token_index,
                x,
                max_width,
                ..
            } = run
            else {
                continue;
            };
            let Some(pill_el) =
                build_pill_wrapper(tag, doc, style, selection, *token_index, *max_width)
            else {
                continue;
            };
            root = root.child(
                div()
                    .absolute()
                    .left(px(*x))
                    .top(px(line.y + pill_offset_y))
                    .child(pill_el),
            );
        }
    }
    root.into_any_element()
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
    content_hash: u64,
    width_bits: u32,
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
        let font_size = self.style.effective_font_size();
        let width_px = f32::from(bounds.size.width).max(0.0);
        let width_bits = width_px.to_bits();
        let content_hash = crate::text_core::prompt_content_hash(&self.source, &self.tokens);
        let doc = {
            let cached = self.layout_cache.borrow();
            match cached.as_ref() {
                Some(entry)
                    if entry.content_hash == content_hash
                        && entry.width_bits == width_bits
                        && entry.highlights_json.as_ref() == self.highlights_json.as_ref()
                        && entry.active_index == self.active_index =>
                {
                    Some(entry.doc.clone())
                }
                _ => None,
            }
        }
        .unwrap_or_else(|| {
            let highlights = resolve_highlights_json(
                &self.source,
                &self.tokens,
                &self.highlights_json,
                self.active_index,
            );
            let measurer = GpuiTextSystemMeasurer::new(
                &self.text_system,
                &self.style.font_family,
                font_size,
                self.style.text_color,
            );
            let laid = Arc::new(layout_prompt_text(
                &self.source,
                &self.tokens,
                highlights,
                font_size,
                lh,
                (width_px > 0.0).then_some(width_px),
                &measurer,
            ));
            self.layout_cache.replace(Some(CachedLayout {
                content_hash,
                width_bits,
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

        let pill_h = pill_height(px(lh));
        let pill_offset_y = ((lh - f32::from(pill_h)) * 0.5).max(0.0);
        let mut pills = Vec::new();
        for line in &doc.lines {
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
                let Some(mut wrapper) = build_pill_wrapper(
                    self.tag,
                    &doc,
                    &self.style,
                    self.registry.selection(),
                    *token_index,
                    *max_width,
                ) else {
                    continue;
                };
                let available = size(
                    AvailableSpace::Definite(px((*max_width).max(*width))),
                    AvailableSpace::Definite(pill_h),
                );
                let _ = wrapper.layout_as_root(available, window, cx);
                let origin = point(
                    bounds.origin.x + px(*x),
                    bounds.origin.y + px(line.y + pill_offset_y),
                );
                wrapper.prepaint_at(origin, window, cx);
                pills.push(wrapper);
            }
        }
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
            &self.text_system,
            bounds,
            window,
            cx,
        );
        for mut pill_el in prepaint.pills.drain(..) {
            pill_el.paint(window, cx);
        }
    }
}

/// Lean `PaseoPromptTextView` host component instance.
pub struct PromptTextView {
    tag: i32,
    registry: Arc<PromptTextRegistry>,
    cached: Option<(Arc<str>, Arc<str>, Arc<Vec<ResolvedToken>>, Arc<str>, i32)>,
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
        let lh = style.effective_line_height();
        let font_size = style.effective_font_size();
        let measurer = HostTextMeasurer::new(&style.font_family, font_size, lh);
        let laid = layout_prompt_text(
            source,
            &tokens,
            Vec::new(),
            font_size,
            lh,
            constraint.text_width(),
            &measurer,
        );
        Some(MeasuredSize {
            width: laid.width,
            height: laid.height,
        })
    }

    fn create(_props: &PaseoPromptTextViewProps, cx: &mut PaseoPromptTextViewContext) -> Self {
        Self {
            tag: cx.host().tag,
            registry: shared_registry().clone(),
            cached: None,
            layout_cache: Rc::new(RefCell::new(None)),
        }
    }

    fn update(
        &mut self,
        _props: &PaseoPromptTextViewProps,
        _changed: PaseoPromptTextViewChanged,
        _cx: &mut PaseoPromptTextViewContext,
    ) {
        self.cached = None;
        self.layout_cache.replace(None);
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
        let highlights_str = props.highlight_ranges_json();
        let active_idx = props.active_highlight_index();
        let style = PromptTextStyle::from_props(props);

        let (source, tokens, highlights_json) = match &self.cached {
            Some((cached_src, cached_toks_json, cached_toks, cached_hl, cached_ai))
                if cached_src.as_ref() == source_str
                    && cached_toks_json.as_ref() == tokens_json
                    && cached_hl.as_ref() == highlights_str
                    && *cached_ai == active_idx =>
            {
                (cached_src.clone(), cached_toks.clone(), cached_hl.clone())
            }
            _ => {
                let src: Arc<str> = Arc::from(source_str);
                let toks_json: Arc<str> = Arc::from(tokens_json);
                let toks = Arc::new(resolve_tokens_json(source_str, tokens_json));
                let hl: Arc<str> = Arc::from(highlights_str);
                self.cached = Some((src.clone(), toks_json, toks.clone(), hl.clone(), active_idx));
                (src, toks, hl)
            }
        };

        div()
            .size_full()
            .cursor(CursorStyle::IBeam)
            .child(PromptTextElement {
                tag: self.tag,
                source,
                tokens,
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

pub fn register() {
    register_component(paseo_prompt_text_view_component::<PromptTextView>());
    register_component_renderer(
        "PaseoPromptTextView",
        Arc::new(PromptTextRenderer::new(shared_registry().clone())),
    );
}
