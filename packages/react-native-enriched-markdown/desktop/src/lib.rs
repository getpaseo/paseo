pub mod image_source;
pub mod interaction;
pub mod layout;
pub mod model;
pub mod render;
pub mod selection;

use crate::interaction::{ContextMenuAction, InteractionState};
use crate::layout::{layout_document, LaidOutDocument};
use crate::model::MarkdownSnapshot;
use crate::selection::{Highlights, SelectionState, ShapedText};
use gpui::{AnyElement, App, Window};
use react_native_gpui::extensions::input::{
    ContextMenuItem, ContextMenuTrigger, DragPhase, EditCommand, InputContext, InputSpec,
    MouseEvent, Propagation,
};
use react_native_gpui::extensions::{
    register_component_renderer, ComponentNode, ComponentRenderer,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
#[cfg(not(test))]
use std::ffi::c_char;
use std::ffi::CStr;
use std::hash::Hash;
use std::sync::{Arc, Mutex, OnceLock};

#[cfg(not(test))]
type MeasureFn = extern "C" fn(*const c_char, u64, f32, f32, f32, f32, *mut f32, *mut f32);

#[cfg(not(test))]
extern "C" {
    fn rn_gpui_markdown_set_measure_fn(cb: MeasureFn);
}

struct CacheMap<K, V> {
    max_entries: usize,
    entries: HashMap<K, V>,
    order: VecDeque<K>,
}

impl<K: Clone + Eq + Hash, V> CacheMap<K, V> {
    fn new(max_entries: usize) -> Self {
        Self {
            max_entries,
            entries: HashMap::new(),
            order: VecDeque::new(),
        }
    }

    fn get(&self, key: &K) -> Option<&V> {
        self.entries.get(key)
    }

    fn insert(&mut self, key: K, value: V) {
        if self.entries.contains_key(&key) {
            self.entries.insert(key, value);
            return;
        }
        if self.order.len() >= self.max_entries {
            if let Some(oldest) = self.order.pop_front() {
                self.entries.remove(&oldest);
            }
        }
        self.order.push_back(key.clone());
        self.entries.insert(key, value);
    }
}

/// How many snapshots stay parsed and laid out, well past what a chat keeps mounted.
const CACHED_SNAPSHOTS: usize = 256;
/// Widths kept per snapshot. A resize drag through one message's widths never
/// evicts another message's layout.
const CACHED_WIDTHS: usize = 4;

#[cfg(test)]
thread_local! {
    static SNAPSHOT_PARSES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static LAYOUT_PASSES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// The parsed snapshot for `content_hash`, shared by measuring and rendering.
fn snapshot_for(
    content_hash: u64,
    parse: impl FnOnce() -> serde_json::Result<MarkdownSnapshot>,
) -> Option<Arc<MarkdownSnapshot>> {
    static SNAPSHOT_CACHE: OnceLock<Mutex<CacheMap<u64, Arc<MarkdownSnapshot>>>> = OnceLock::new();
    let cache = SNAPSHOT_CACHE.get_or_init(|| Mutex::new(CacheMap::new(CACHED_SNAPSHOTS)));
    if let Some(hit) = cache
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&content_hash)
        .cloned()
    {
        return Some(hit);
    }
    #[cfg(test)]
    SNAPSHOT_PARSES.set(SNAPSHOT_PARSES.get() + 1);
    let parsed = match parse() {
        Ok(parsed) => Arc::new(parsed),
        Err(error) => {
            log::error!("failed to parse markdown snapshot: {error}");
            return None;
        }
    };
    cache
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(content_hash, parsed.clone());
    Some(parsed)
}

type LaidOutWidths = VecDeque<(u64, Arc<LaidOutDocument>)>;

fn width_key(width: Option<f32>) -> u64 {
    width.map(|w| (w * 10.0).round() as u64).unwrap_or(u64::MAX)
}

fn layout_cached(snapshot: &MarkdownSnapshot, max_width: Option<f32>) -> Arc<LaidOutDocument> {
    static LAYOUT_CACHE: OnceLock<Mutex<CacheMap<u64, LaidOutWidths>>> = OnceLock::new();
    let cache = LAYOUT_CACHE.get_or_init(|| Mutex::new(CacheMap::new(CACHED_SNAPSHOTS)));
    let lock = || cache.lock().unwrap_or_else(|e| e.into_inner());
    let key = width_key(max_width);
    let find = |widths: &LaidOutWidths| {
        let found = widths.iter().find(|(width, _)| *width == key);
        found.map(|(_, doc)| doc.clone())
    };
    if let Some(hit) = lock().get(&snapshot.content_hash).and_then(find) {
        return hit;
    }
    #[cfg(test)]
    LAYOUT_PASSES.set(LAYOUT_PASSES.get() + 1);
    let laid_out = Arc::new(layout_document(snapshot, max_width));

    // One lock from read to write: measure and render run on different threads,
    // and either may have kept a width while this one was laying out.
    let mut cache = lock();
    let mut widths = cache
        .get(&snapshot.content_hash)
        .cloned()
        .unwrap_or_default();
    if let Some(kept) = find(&widths) {
        return kept;
    }
    if widths.len() >= CACHED_WIDTHS {
        widths.pop_front();
    }
    widths.push_back((key, laid_out.clone()));
    cache.insert(snapshot.content_hash, widths);
    laid_out
}

fn clamp_axis(value: f32, min: f32, max: f32) -> f32 {
    let safe_value = if value.is_finite() {
        value.max(0.0)
    } else {
        0.0
    };
    let min_bound = if min.is_finite() { min.max(0.0) } else { 0.0 };
    let capped = if max.is_finite() {
        safe_value.min(max.max(0.0))
    } else {
        safe_value
    };
    capped.max(min_bound)
}

pub fn measure_snapshot(
    snapshot: &MarkdownSnapshot,
    min_width: f32,
    min_height: f32,
    max_width: f32,
    max_height: f32,
) -> (f32, f32) {
    let width_constraint = if max_width.is_finite() && max_width > 0.0 {
        Some(max_width)
    } else {
        None
    };
    let doc = layout_cached(snapshot, width_constraint);
    (
        clamp_axis(doc.width, min_width, max_width),
        clamp_axis(doc.height, min_height, max_height),
    )
}

/// Sizes the encoded snapshot the C++ bridge measures with.
fn measure_json(
    content_hash: u64,
    json: &CStr,
    min_width: f32,
    min_height: f32,
    max_width: f32,
    max_height: f32,
) -> Option<(f32, f32)> {
    let snapshot = snapshot_for(content_hash, || serde_json::from_slice(json.to_bytes()))?;
    Some(measure_snapshot(
        &snapshot, min_width, min_height, max_width, max_height,
    ))
}

#[cfg(not(test))]
extern "C" fn markdown_measure_cb(
    snapshot_json: *const c_char,
    content_hash: u64,
    min_width: f32,
    min_height: f32,
    max_width: f32,
    max_height: f32,
    out_width: *mut f32,
    out_height: *mut f32,
) {
    let fallback = (
        clamp_axis(0.0, min_width, max_width),
        clamp_axis(0.0, min_height, max_height),
    );
    let result = std::panic::catch_unwind(|| {
        if snapshot_json.is_null() {
            return fallback;
        }
        let json = unsafe { CStr::from_ptr(snapshot_json) };
        measure_json(
            content_hash,
            json,
            min_width,
            min_height,
            max_width,
            max_height,
        )
        .unwrap_or(fallback)
    })
    .unwrap_or(fallback);

    unsafe {
        if !out_width.is_null() {
            *out_width = result.0;
        }
        if !out_height.is_null() {
            *out_height = result.1;
        }
    }
}

struct NodeLayoutEntry {
    props: Arc<Value>,
    snapshot: Arc<MarkdownSnapshot>,
    width_key: u64,
    doc: Arc<LaidOutDocument>,
}

struct MarkdownRenderer {
    interaction: InteractionState,
    selection: Arc<SelectionState>,
    node_cache: Mutex<CacheMap<i32, NodeLayoutEntry>>,
}

impl MarkdownRenderer {
    fn new() -> Self {
        Self {
            interaction: InteractionState::default(),
            selection: Arc::new(SelectionState::default()),
            node_cache: Mutex::new(CacheMap::new(CACHED_SNAPSHOTS)),
        }
    }

    fn layout_for_node(&self, node: &ComponentNode) -> Option<Arc<LaidOutDocument>> {
        let width = (node.frame.w > 0.0).then_some(node.frame.w);
        let width_key = width_key(width);
        let mounted = self
            .node_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&node.tag)
            .filter(|entry| Arc::ptr_eq(&entry.props, &node.props))
            .cloned();
        let snapshot = match mounted {
            Some(entry) if entry.width_key == width_key => return Some(entry.doc),
            Some(entry) => entry.snapshot,
            None => {
                let content_hash = node.props.get("contentHash")?.as_u64()?;
                snapshot_for(content_hash, || MarkdownSnapshot::deserialize(&*node.props))?
            }
        };
        let doc = layout_cached(&snapshot, width);
        self.node_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(
                node.tag,
                NodeLayoutEntry {
                    props: node.props.clone(),
                    snapshot,
                    width_key,
                    doc: doc.clone(),
                },
            );
        Some(doc)
    }

    /// How far each table and code block of `tag` is scrolled sideways.
    fn scroll_of(&self, tag: i32) -> impl Fn(usize) -> f32 + '_ {
        move |item| self.interaction.scroll_x(tag, item)
    }

    /// The document of a view that can be selected from.
    fn selectable_layout(&self, node: &ComponentNode) -> Option<Arc<LaidOutDocument>> {
        self.layout_for_node(node).filter(|doc| doc.selectable)
    }
}

impl ComponentRenderer for MarkdownRenderer {
    fn render(
        &self,
        _node: &ComponentNode,
        _window: &mut Window,
        _cx: &mut App,
    ) -> Option<AnyElement> {
        None
    }

    fn content(
        &self,
        node: &ComponentNode,
        _window: &mut Window,
        _cx: &mut App,
    ) -> Option<AnyElement> {
        let doc = self.layout_for_node(node)?;
        let highlights = if doc.selectable {
            self.selection.highlights(node.tag, &doc, &ShapedText)
        } else {
            Highlights::default()
        };
        Some(render::render_document(
            &doc,
            node.tag,
            &self.interaction,
            &highlights,
        ))
    }

    fn input(&self, node: &ComponentNode) -> InputSpec {
        InteractionState::input_spec(self.layout_for_node(node).as_deref())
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
        let Some(doc) = self.layout_for_node(node) else {
            return Propagation::Continue;
        };
        if doc.selectable && (event.buttons & 1) != 0 {
            let point = (f32::from(event.local.x), f32::from(event.local.y));
            self.selection.press(
                node.tag,
                &doc,
                &ShapedText,
                point,
                event.click_count,
                &self.scroll_of(node.tag),
            );
            // Holding the selection is what routes Copy and Select All here, and
            // what drops whatever another view had selected.
            cx.claim_selection();
            cx.request_frame();
        }
        self.interaction.on_mouse_down(node.tag, &doc, event)
    }

    fn on_mouse_up(
        &self,
        node: &ComponentNode,
        event: &MouseEvent,
        cx: &mut InputContext<'_>,
    ) -> Propagation {
        self.selection.finish(node.tag);
        let Some(doc) = self.layout_for_node(node) else {
            return Propagation::Continue;
        };
        self.interaction.on_mouse_up(node.tag, &doc, event, cx)
    }

    fn on_drag(
        &self,
        node: &ComponentNode,
        phase: DragPhase,
        event: &MouseEvent,
        cx: &mut InputContext<'_>,
    ) -> Propagation {
        let Some(doc) = self.selectable_layout(node) else {
            return Propagation::Continue;
        };
        if phase == DragPhase::Start {
            self.interaction.cancel_press(node.tag);
            cx.claim_selection();
            cx.capture_pointer();
        }
        // Start already carries the pointer's position, so it extends too.
        if phase != DragPhase::Cancel {
            let point = (f32::from(event.local.x), f32::from(event.local.y));
            self.selection.extend(
                node.tag,
                &doc,
                &ShapedText,
                point,
                &self.scroll_of(node.tag),
            );
        }
        if matches!(phase, DragPhase::End | DragPhase::Cancel) {
            self.selection.finish(node.tag);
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
        let Some(doc) = self.layout_for_node(node) else {
            return Propagation::Continue;
        };
        match self
            .interaction
            .context_menu_action(node.tag, &doc, trigger.local, trigger.position)
        {
            ContextMenuAction::Link {
                url,
                source_type,
                page_x,
                page_y,
            } => {
                cx.dispatch_event(
                    "topLinkContextMenu",
                    &json!({
                        "url": url,
                        "sourceType": source_type,
                        "pageX": page_x,
                        "pageY": page_y,
                    }),
                );
                return Propagation::Stop;
            }
            ContextMenuAction::Bubble => return Propagation::Continue,
            ContextMenuAction::Selection => {}
        }
        let tag = node.tag;
        let selection = self.selection.clone();
        let has_selection = selection.has_selection(tag, &doc);
        let mut copy = ContextMenuItem::new(MENU_COPY, "Copy");
        if !has_selection {
            copy = copy.disabled();
        }
        // The menu is about this view's text, so it holds the selection, which is
        // what Select All leaves painted.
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
        self.selection.clear(node.tag);
    }

    fn on_edit_command(&self, node: &ComponentNode, command: EditCommand, cx: &mut App) -> bool {
        let Some(doc) = self.selectable_layout(node) else {
            return false;
        };
        match command {
            EditCommand::Copy => {
                copy_selection(&self.selection, node.tag, &doc, cx);
                false
            }
            EditCommand::SelectAll => {
                self.selection.select_all(node.tag, &doc);
                true
            }
            _ => false,
        }
    }
}

const MENU_COPY: &str = "copy";
const MENU_SELECT_ALL: &str = "selectAll";

fn copy_selection(selection: &SelectionState, tag: i32, doc: &LaidOutDocument, cx: &mut App) {
    if let Some(text) = selection.selected_text(tag, doc) {
        cx.write_to_clipboard(gpui::ClipboardItem::new_string(text));
    }
}

impl Clone for NodeLayoutEntry {
    fn clone(&self) -> Self {
        Self {
            props: self.props.clone(),
            snapshot: self.snapshot.clone(),
            width_key: self.width_key,
            doc: self.doc.clone(),
        }
    }
}

pub fn rn_gpui_register() {
    #[cfg(not(test))]
    unsafe {
        rn_gpui_markdown_set_measure_fn(markdown_measure_cb);
    }
    let renderer = Arc::new(MarkdownRenderer::new());
    register_component_renderer("EnrichedMarkdown", renderer.clone());
    register_component_renderer("EnrichedMarkdownText", renderer);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{AstNode, BlockStyle, MarkdownStyle};
    use std::collections::HashMap;

    fn sample_paragraph_snapshot(text: &str) -> MarkdownSnapshot {
        let mut text_node = AstNode {
            node_type: "Text".to_string(),
            content: Some(text.to_string()),
            ..Default::default()
        };
        if text.is_empty() {
            text_node.content = None;
        }
        let para = AstNode {
            node_type: "Paragraph".to_string(),
            children: if text.is_empty() {
                None
            } else {
                Some(vec![text_node])
            },
            ..Default::default()
        };
        MarkdownSnapshot {
            content_hash: if text.is_empty() { 1 } else { 2 },
            ast: AstNode {
                node_type: "Document".to_string(),
                children: Some(vec![para]),
                attributes: Some(HashMap::new()),
                ..Default::default()
            },
            style: MarkdownStyle {
                paragraph: BlockStyle {
                    font_size: 15.0,
                    line_height: 21.0,
                    ..Default::default()
                },
                ..Default::default()
            },
            ..Default::default()
        }
    }

    /// A snapshot as the bridge encodes it. `serde_json` does not write every
    /// float back the way `folly::toJson` wrote it (this font size returns one
    /// digit off), so nothing may identify a snapshot by re-serializing props.
    fn bridge_json(content_hash: u64) -> String {
        bridge_json_with_paragraphs(content_hash, 1)
    }

    /// A message `paragraphs` paragraphs tall, so its height says which message it is.
    fn bridge_json_with_paragraphs(content_hash: u64, paragraphs: usize) -> String {
        let paragraph = format!(
            r#"{{"type":"Paragraph","children":[{{"type":"Text","content":"{}"}}]}}"#,
            "word ".repeat(40)
        );
        let children = vec![paragraph; paragraphs].join(",");
        format!(
            r#"{{"style":{{"paragraph":{{"lineHeight":21.0,"fontSize":15.399999618530273}}}},"selectable":true,"contentHash":{content_hash},"ast":{{"type":"Document","children":[{children}]}}}}"#
        )
    }

    fn renderer() -> MarkdownRenderer {
        MarkdownRenderer::new()
    }

    fn mounted(tag: i32, json: &str, width: f32) -> ComponentNode {
        let mut node = ComponentNode {
            component: "EnrichedMarkdownText".to_string(),
            tag,
            frame: Default::default(),
            scale: (1.0, 1.0),
            props: Arc::new(serde_json::from_str(json).expect("props")),
            parent: None,
            children: Vec::new(),
        };
        node.frame.w = width;
        node
    }

    fn measure(content_hash: u64, json: &str, width: f32) -> (f32, f32) {
        let json = std::ffi::CString::new(json).expect("no nul bytes");
        measure_json(content_hash, &json, 0.0, 0.0, width, f32::INFINITY).expect("measured")
    }

    #[test]
    fn rendering_reuses_the_layout_and_snapshot_measuring_built() {
        let json = bridge_json(101);
        let renderer = renderer();
        SNAPSHOT_PARSES.set(0);
        LAYOUT_PASSES.set(0);

        let (_, height) = measure(101, &json, 400.0);
        let mut node = mounted(1, &json, 400.0);
        let doc = renderer.layout_for_node(&node).expect("layout");

        assert_eq!((SNAPSHOT_PARSES.get(), LAYOUT_PASSES.get()), (1, 1));
        assert_eq!(doc.height, height);

        // A sidebar drag: same props, new width.
        let (_, narrow_height) = measure(101, &json, 300.0);
        node.frame.w = 300.0;
        let narrow = renderer.layout_for_node(&node).expect("layout");

        assert_eq!((SNAPSHOT_PARSES.get(), LAYOUT_PASSES.get()), (1, 2));
        assert_eq!(narrow.height, narrow_height);
    }

    #[test]
    fn a_drag_across_widths_keeps_every_mounted_message_laid_out() {
        let renderer = renderer();
        // Each message is one paragraph taller than the last, so a layout returned for the wrong
        // message has the wrong height.
        let messages: Vec<(u64, String)> = (0..40)
            .map(|i| {
                (
                    1000 + i,
                    bridge_json_with_paragraphs(1000 + i, i as usize + 1),
                )
            })
            .collect();
        let widths = [500.0, 499.0, 498.0, 497.0];
        let mut heights = Vec::new();
        for width in widths {
            let row: Vec<f32> = messages
                .iter()
                .map(|(key, json)| measure(*key, json, width).1)
                .collect();
            assert!(
                row.windows(2).all(|pair| pair[0] < pair[1]),
                "every message is a different height at {width}: {row:?}"
            );
            heights.push(row);
        }
        LAYOUT_PASSES.set(0);

        // Dragging back over widths already seen lays nothing out again, and every message gets
        // its own layout.
        for width in [498.0, 499.0, 500.0] {
            let seen = widths.iter().position(|w| *w == width).expect("seen width");
            for (index, (key, json)) in messages.iter().enumerate() {
                let (_, height) = measure(*key, json, width);
                let node = mounted(index as i32, json, width);
                let doc = renderer.layout_for_node(&node).expect("layout");
                assert_eq!(height, heights[seen][index], "measure of message {index}");
                assert_eq!(
                    doc.height, heights[seen][index],
                    "layout of message {index}"
                );
            }
        }
        assert_eq!(LAYOUT_PASSES.get(), 0);
    }

    #[test]
    fn measure_snapshot_clamps_to_minimum_and_maximum_constraints() {
        let short = sample_paragraph_snapshot("Short reply");
        let (w, h) = measure_snapshot(&short, 804.0, 0.0, 804.0, f32::INFINITY);
        assert!((w - 804.0).abs() < 0.01, "expected 804.0 width, got {w}");
        assert!(h > 0.0);

        let empty = sample_paragraph_snapshot("");
        let (ew, eh) = measure_snapshot(&empty, 804.0, 22.0, 804.0, f32::INFINITY);
        assert!((ew - 804.0).abs() < 0.01);
        assert!((eh - 22.0).abs() < 0.01);

        let tall = sample_paragraph_snapshot("Word ".repeat(80).trim());
        let (cw, ch) = measure_snapshot(&tall, 0.0, 0.0, 120.0, 40.0);
        assert!(cw <= 120.0);
        assert!(ch <= 40.0);
    }
}
