mod document_cache;
mod find;
pub mod image_source;
pub mod interaction;
pub mod layout;
pub mod model;
pub mod render;
pub mod selection;

use crate::document_cache::{width_key, Document, DocumentCache};
use crate::find::{FindState, Reveal};
use crate::interaction::{link_hover_payload, ContextMenuAction, InteractionState};
use crate::layout::LaidOutDocument;
use crate::model::MarkdownSnapshot;
use crate::selection::{Highlights, SelectionState, ShapedText};
use gpui::{AnyElement, App, Window};
use react_native_gpui::extensions::input::{
    ContextMenuItem, ContextMenuTrigger, DragPhase, EditCommand, InputContext, InputSpec,
    MouseEvent, Propagation,
};
use react_native_gpui::extensions::{
    register_component_renderer, register_store_observer, ComponentNode, ComponentRenderer,
    StoreHandle, StoreObserver,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
#[cfg(not(test))]
use std::ffi::c_char;
use std::ffi::CStr;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, Weak};

#[cfg(not(test))]
type MeasureFn = extern "C" fn(*const c_char, u64, f32, f32, f32, f32, *mut f32, *mut f32);

#[cfg(not(test))]
extern "C" {
    fn rn_gpui_markdown_set_measure_fn(cb: MeasureFn);
}

/// The one cache measuring and rendering share.
fn shared_documents() -> &'static Arc<DocumentCache> {
    static DOCUMENTS: OnceLock<Arc<DocumentCache>> = OnceLock::new();
    DOCUMENTS.get_or_init(Arc::default)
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

fn measure_document(
    document: &Document,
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
    let doc = document.layout(width_constraint);
    (
        clamp_axis(doc.width, min_width, max_width),
        clamp_axis(doc.height, min_height, max_height),
    )
}

/// Sizes the encoded snapshot the C++ bridge measures with.
fn measure_json(
    documents: &DocumentCache,
    content_hash: u64,
    json: &CStr,
    min_width: f32,
    min_height: f32,
    max_width: f32,
    max_height: f32,
) -> Option<(f32, f32)> {
    let document = documents.document(content_hash, || serde_json::from_slice(json.to_bytes()))?;
    Some(measure_document(
        &document, min_width, min_height, max_width, max_height,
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
            shared_documents(),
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

/// What a mounted view shows.
struct MountedView {
    /// Weak, so an unmounted view's props are freed and its entry can be told
    /// apart from a live one.
    props: Weak<Value>,
    document: Arc<Document>,
    width_key: u64,
    layout: Arc<LaidOutDocument>,
}

struct MarkdownRenderer {
    interaction: InteractionState,
    selection: Arc<SelectionState>,
    documents: Arc<DocumentCache>,
    mounted: Mutex<HashMap<i32, MountedView>>,
    find: FindState,
}

impl MarkdownRenderer {
    fn new(documents: Arc<DocumentCache>) -> Self {
        Self {
            interaction: InteractionState::default(),
            selection: Arc::new(SelectionState::default()),
            documents,
            mounted: Mutex::default(),
            find: FindState::default(),
        }
    }

    fn layout_for_node(&self, node: &ComponentNode) -> Option<Arc<LaidOutDocument>> {
        let width = (node.frame.w > 0.0).then_some(node.frame.w);
        let width_key = width_key(width);
        let shown = self
            .mounted()
            .get(&node.tag)
            // The weak pointer keeps its address from being reused, so an equal
            // address is the same props.
            .filter(|view| std::ptr::eq(view.props.as_ptr(), Arc::as_ptr(&node.props)))
            .map(|view| (view.document.clone(), view.width_key, view.layout.clone()));
        let document = match shown {
            Some((_, shown_width, layout)) if shown_width == width_key => return Some(layout),
            Some((document, ..)) => document,
            None => {
                let content_hash = node.props.get("contentHash")?.as_u64()?;
                self.documents
                    .document(content_hash, || MarkdownSnapshot::deserialize(&*node.props))?
            }
        };
        let layout = document.layout(width);
        self.remember(
            node.tag,
            MountedView {
                props: Arc::downgrade(&node.props),
                document,
                width_key,
                layout: layout.clone(),
            },
        );
        Some(layout)
    }

    /// Records what `tag` shows and forgets the views that are gone. Renderers
    /// are not told about unmounts, so their expired props say which those are.
    /// There is no cap: these are the views on screen.
    fn remember(&self, tag: i32, view: MountedView) {
        let mut mounted = self.mounted();
        mounted.retain(|_, view| view.props.strong_count() > 0);
        mounted.insert(tag, view);
        self.interaction
            .prune_hovered(|hovered_tag| mounted.contains_key(&hovered_tag));
    }

    fn mounted(&self) -> MutexGuard<'_, HashMap<i32, MountedView>> {
        self.mounted.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// How far each table and code block of `tag` is scrolled sideways.
    fn scroll_of(&self, tag: i32) -> impl Fn(usize) -> f32 + '_ {
        move |item| self.interaction.scroll_x(tag, item)
    }

    /// Scrolls a table or code block sideways to the active match.
    fn reveal(&self, tag: i32, reveal: Reveal) {
        let (scroller, generation) = self.interaction.acquire_scroll(tag, reveal.scroller.item);
        if !self.find.reveal_due(tag, generation) {
            return;
        }
        let offset = scroller.offset();
        if let Some(x) = reveal.scroll_from(-f32::from(offset.x)) {
            scroller.set_offset(gpui::point(gpui::px(-x), offset.y));
        }
    }

    /// The `onFindResult` payload `node` owes, if any. A view off screen is
    /// searched too: its count is part of its message's.
    fn find_report(&self, node: &ComponentNode) -> Option<Value> {
        if !find::is_searching(&node.props) {
            self.find.forget(node.tag);
            return None;
        }
        // Not laid out yet; the frame arrives as an update.
        if node.frame.w <= 0.0 {
            return None;
        }
        let doc = self.layout_for_node(node)?;
        self.find.report(node.tag, &node.props, &doc, &ShapedText)
    }

    fn emit_find_result(&self, node: &ComponentNode, handle: &StoreHandle, cx: &mut App) {
        if !MARKDOWN_COMPONENTS.contains(&node.component.as_str()) {
            return;
        }
        if let Some(payload) = self.find_report(node) {
            handle.dispatch_event(node.tag, "topFindResult", &payload, cx);
        }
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
        let mut highlights = if doc.selectable {
            self.selection.highlights(node.tag, &doc, &ShapedText)
        } else {
            Highlights::default()
        };
        let found = self.find.result(node.tag, &node.props, &doc, &ShapedText);
        if let Some(active) = found.and_then(|result| result.active.clone()) {
            if let Some(reveal) = active.reveal {
                self.reveal(node.tag, reveal);
            }
            highlights = highlights.with_match(active.found);
        }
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

    fn on_hover(&self, node: &ComponentNode, hovered: bool, cx: &mut InputContext<'_>) {
        if !hovered && self.interaction.clear_hovered_tag(node.tag).is_some() {
            cx.request_frame();
            cx.dispatch_event("topLinkHover", &link_hover_payload(None));
        }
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
            ContextMenuAction::Image {
                url,
                alt_text,
                page_x,
                page_y,
            } => {
                cx.dispatch_event(
                    "topImageContextMenu",
                    &json!({
                        "url": url,
                        "altText": alt_text,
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

/// Results are sent as the tree changes rather than as it paints, which covers
/// the views a scroll view culls.
impl StoreObserver for MarkdownRenderer {
    fn on_mount(&self, node: &ComponentNode, handle: &StoreHandle, cx: &mut App) {
        self.emit_find_result(node, handle, cx);
    }

    fn on_update(
        &self,
        node: &ComponentNode,
        _previous: &ComponentNode,
        handle: &StoreHandle,
        cx: &mut App,
    ) {
        self.emit_find_result(node, handle, cx);
    }

    fn on_remove(&self, tag: i32, _handle: &StoreHandle, _cx: &mut App) {
        self.find.forget(tag);
    }

    fn observed_components(&self) -> Option<&'static [&'static str]> {
        Some(&MARKDOWN_COMPONENTS)
    }
}

const MARKDOWN_COMPONENTS: [&str; 2] = ["EnrichedMarkdown", "EnrichedMarkdownText"];
const MENU_COPY: &str = "copy";
const MENU_SELECT_ALL: &str = "selectAll";

fn copy_selection(selection: &SelectionState, tag: i32, doc: &LaidOutDocument, cx: &mut App) {
    if let Some(text) = selection.selected_text(tag, doc) {
        cx.write_to_clipboard(gpui::ClipboardItem::new_string(text));
    }
}

pub fn rn_gpui_register() {
    #[cfg(not(test))]
    unsafe {
        rn_gpui_markdown_set_measure_fn(markdown_measure_cb);
    }
    let renderer = Arc::new(MarkdownRenderer::new(shared_documents().clone()));
    for component in MARKDOWN_COMPONENTS {
        register_component_renderer(component, renderer.clone());
    }
    register_store_observer(renderer);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::document_cache::{LAYOUT_PASSES, SNAPSHOT_PARSES};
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
        bridge_json_styled(content_hash, paragraphs, 15.399999618530273)
    }

    fn bridge_json_styled(content_hash: u64, paragraphs: usize, font_size: f64) -> String {
        let paragraph = format!(
            r#"{{"type":"Paragraph","children":[{{"type":"Text","content":"{}"}}]}}"#,
            "word ".repeat(40)
        );
        let children = vec![paragraph; paragraphs].join(",");
        format!(
            r#"{{"style":{{"paragraph":{{"lineHeight":21.0,"fontSize":{font_size}}}}},"selectable":true,"contentHash":{content_hash},"ast":{{"type":"Document","children":[{children}]}}}}"#
        )
    }

    fn renderer() -> MarkdownRenderer {
        MarkdownRenderer::new(Arc::default())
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

    fn measure(
        renderer: &MarkdownRenderer,
        content_hash: u64,
        json: &str,
        width: f32,
    ) -> (f32, f32) {
        let json = std::ffi::CString::new(json).expect("no nul bytes");
        let documents = &renderer.documents;
        measure_json(
            documents,
            content_hash,
            &json,
            0.0,
            0.0,
            width,
            f32::INFINITY,
        )
        .expect("measured")
    }

    /// `node` again with the props the app sends while searching.
    fn searching(node: &ComponentNode, query: &str, active: i64) -> ComponentNode {
        let mut props = (*node.props).clone();
        props["findQuery"] = query.into();
        props["findActiveIndex"] = active.into();
        ComponentNode {
            component: node.component.clone(),
            tag: node.tag,
            frame: node.frame,
            scale: node.scale,
            props: Arc::new(props),
            parent: node.parent,
            children: Vec::new(),
        }
    }

    #[test]
    fn searching_a_shown_message_neither_parses_nor_lays_it_out_again() {
        let renderer = renderer();
        let node = mounted(1, &bridge_json(1), 400.0);
        renderer.layout_for_node(&node).expect("layout");
        SNAPSHOT_PARSES.set(0);
        LAYOUT_PASSES.set(0);

        for (query, active) in [("a", -1), ("a", 0), ("zzz", 0)] {
            let node = searching(&node, query, active);
            renderer.layout_for_node(&node).expect("layout");
        }

        assert_eq!((SNAPSHOT_PARSES.get(), LAYOUT_PASSES.get()), (0, 0));
    }

    #[test]
    fn rendering_reuses_the_layout_and_snapshot_measuring_built() {
        let json = bridge_json(101);
        let renderer = renderer();
        SNAPSHOT_PARSES.set(0);
        LAYOUT_PASSES.set(0);

        let (_, height) = measure(&renderer, 101, &json, 400.0);
        let mut node = mounted(1, &json, 400.0);
        let doc = renderer.layout_for_node(&node).expect("layout");

        assert_eq!((SNAPSHOT_PARSES.get(), LAYOUT_PASSES.get()), (1, 1));
        assert_eq!(doc.height, height);

        // A sidebar drag: same props, new width.
        let (_, narrow_height) = measure(&renderer, 101, &json, 300.0);
        node.frame.w = 300.0;
        let narrow = renderer.layout_for_node(&node).expect("layout");

        assert_eq!((SNAPSHOT_PARSES.get(), LAYOUT_PASSES.get()), (1, 2));
        assert_eq!(narrow.height, narrow_height);
    }

    #[test]
    fn a_drag_back_and_forth_keeps_every_mounted_message_laid_out() {
        let renderer = renderer();
        // More messages than are kept once unmounted. Each is one paragraph taller than the last,
        // so a layout returned for the wrong message has the wrong height.
        let messages: Vec<(u64, String)> = (0..100)
            .map(|i| {
                (
                    1000 + i,
                    bridge_json_with_paragraphs(1000 + i, i as usize + 1),
                )
            })
            .collect();
        let mut nodes: Vec<ComponentNode> = messages
            .iter()
            .enumerate()
            .map(|(index, (_, json))| mounted(index as i32, json, 500.0))
            .collect();
        let widths = [500.0, 499.0];
        let mut heights = Vec::new();
        for width in widths {
            let row: Vec<f32> = messages
                .iter()
                .zip(&mut nodes)
                .map(|((key, json), node)| {
                    let (_, height) = measure(&renderer, *key, json, width);
                    node.frame.w = width;
                    renderer.layout_for_node(node).expect("layout");
                    height
                })
                .collect();
            assert!(
                row.windows(2).all(|pair| pair[0] < pair[1]),
                "every message is a different height at {width}: {row:?}"
            );
            heights.push(row);
        }
        SNAPSHOT_PARSES.set(0);
        LAYOUT_PASSES.set(0);

        // Dragging back and forth parses and lays out nothing, and every message gets its own
        // layout.
        for (seen, width) in [(0, 500.0), (1, 499.0), (0, 500.0)] {
            for (index, ((key, json), node)) in messages.iter().zip(&mut nodes).enumerate() {
                let (_, height) = measure(&renderer, *key, json, width);
                node.frame.w = width;
                let doc = renderer.layout_for_node(node).expect("layout");
                assert_eq!(height, heights[seen][index], "measure of message {index}");
                assert_eq!(
                    doc.height, heights[seen][index],
                    "layout of message {index}"
                );
            }
        }
        assert_eq!((SNAPSHOT_PARSES.get(), LAYOUT_PASSES.get()), (0, 0));
    }

    /// A message of one paragraph `bytes` long.
    fn bridge_json_of_size(content_hash: u64, bytes: usize) -> String {
        let text = "word ".repeat(bytes / 5);
        format!(
            r#"{{"style":{{}},"selectable":true,"contentHash":{content_hash},"ast":{{"type":"Document","children":[{{"type":"Paragraph","children":[{{"type":"Text","content":"{text}"}}]}}]}}}}"#
        )
    }

    /// Shows and unmounts `count` other messages, as scrolling through a chat does.
    fn scroll_past(renderer: &MarkdownRenderer, first_hash: u64, count: u64) {
        for hash in first_hash..first_hash + count {
            let json = bridge_json(hash);
            measure(renderer, hash, &json, 400.0);
            renderer
                .layout_for_node(&mounted(hash as i32, &json, 400.0))
                .expect("layout");
        }
    }

    #[test]
    fn a_mounted_message_is_never_parsed_again() {
        let renderer = renderer();
        let json = bridge_json(2000);
        let node = mounted(1, &json, 400.0);
        measure(&renderer, 2000, &json, 400.0);
        renderer.layout_for_node(&node).expect("layout");
        scroll_past(&renderer, 3000, 300);
        SNAPSHOT_PARSES.set(0);

        // A resize step measures before it renders.
        measure(&renderer, 2000, &json, 390.0);

        assert_eq!(SNAPSHOT_PARSES.get(), 0);
    }

    #[test]
    fn an_unmounted_message_is_released_once_newer_ones_replace_it() {
        let renderer = renderer();
        let node = mounted(1, &bridge_json(4000), 400.0);
        let released = Arc::downgrade(&renderer.layout_for_node(&node).expect("layout"));
        drop(node);

        scroll_past(&renderer, 4001, 100);

        assert!(released.upgrade().is_none());
    }

    #[test]
    fn large_unmounted_messages_are_released_by_size() {
        let renderer = renderer();
        let node = mounted(1, &bridge_json_of_size(5000, 1 << 20), 400.0);
        let released = Arc::downgrade(&renderer.layout_for_node(&node).expect("layout"));
        drop(node);

        // Far fewer messages than are kept, but more than the bytes kept.
        for hash in 5001..5007 {
            let node = mounted(hash as i32, &bridge_json_of_size(hash, 1 << 20), 400.0);
            renderer.layout_for_node(&node).expect("layout");
        }

        assert!(released.upgrade().is_none());
    }

    #[test]
    fn unshown_messages_are_reused_and_the_least_recently_used_goes_first() {
        let renderer = renderer();
        let measure_hash = |hash| measure(&renderer, hash, &bridge_json(hash), 400.0);
        // As many messages as are kept, none of them shown.
        for hash in 8000..8064 {
            measure_hash(hash);
        }
        SNAPSHOT_PARSES.set(0);
        measure_hash(8000);
        assert_eq!(SNAPSHOT_PARSES.get(), 0, "the oldest is still kept");

        // One more than are kept pushes out the one used longest ago.
        measure_hash(8064);
        SNAPSHOT_PARSES.set(0);
        measure_hash(8000);
        assert_eq!(SNAPSHOT_PARSES.get(), 0, "used again, so kept");
        measure_hash(8001);
        assert_eq!(SNAPSHOT_PARSES.get(), 1, "untouched, so gone");
    }

    #[test]
    fn large_unshown_messages_are_reused_within_the_byte_budget() {
        let renderer = renderer();
        let measure_hash =
            |hash| measure(&renderer, hash, &bridge_json_of_size(hash, 1 << 20), 400.0);
        // Three of these fit the budget and four do not.
        for hash in 9000..9003 {
            measure_hash(hash);
        }
        SNAPSHOT_PARSES.set(0);
        for hash in [9000, 9001, 9002] {
            measure_hash(hash);
        }
        assert_eq!(SNAPSHOT_PARSES.get(), 0, "all three are kept");

        measure_hash(9003);
        SNAPSHOT_PARSES.set(0);
        measure_hash(9001);
        measure_hash(9002);
        assert_eq!(SNAPSHOT_PARSES.get(), 0, "the newer ones are kept");
        measure_hash(9000);
        assert_eq!(SNAPSHOT_PARSES.get(), 1, "the oldest made room");
    }

    #[test]
    fn keeps_the_last_two_widths_of_a_message() {
        let renderer = renderer();
        let json = bridge_json(6000);
        for width in [500.0, 499.0, 498.0] {
            measure(&renderer, 6000, &json, width);
        }
        LAYOUT_PASSES.set(0);

        measure(&renderer, 6000, &json, 499.0);
        measure(&renderer, 6000, &json, 498.0);
        assert_eq!(LAYOUT_PASSES.get(), 0);

        measure(&renderer, 6000, &json, 500.0);
        assert_eq!(LAYOUT_PASSES.get(), 1);
    }

    #[test]
    fn a_restyled_message_never_shows_the_old_style() {
        let renderer = renderer();
        let plain = bridge_json(7000);
        let large = bridge_json_styled(7001, 1, 30.0);
        let plain_heights = [
            measure(&renderer, 7000, &plain, 400.0).1,
            measure(&renderer, 7000, &plain, 300.0).1,
        ];
        let large_heights = [
            measure(&renderer, 7001, &large, 400.0).1,
            measure(&renderer, 7001, &large, 300.0).1,
        ];
        assert_ne!(plain_heights, large_heights);

        // The same view takes the new style, then the old one again, mid-resize.
        for (json, heights) in [
            (&plain, plain_heights),
            (&large, large_heights),
            (&plain, plain_heights),
        ] {
            for (width, height) in [(400.0, heights[0]), (300.0, heights[1])] {
                let doc = renderer
                    .layout_for_node(&mounted(1, json, width))
                    .expect("layout");
                assert_eq!(doc.height, height);
            }
        }
    }

    #[test]
    fn measuring_clamps_to_minimum_and_maximum_constraints() {
        let short = sample_paragraph_snapshot("Short reply");
        let (w, h) = measure_document(&Document::new(short), 804.0, 0.0, 804.0, f32::INFINITY);
        assert!((w - 804.0).abs() < 0.01, "expected 804.0 width, got {w}");
        assert!(h > 0.0);

        let empty = sample_paragraph_snapshot("");
        let (ew, eh) = measure_document(&Document::new(empty), 804.0, 22.0, 804.0, f32::INFINITY);
        assert!((ew - 804.0).abs() < 0.01);
        assert!((eh - 22.0).abs() < 0.01);

        let tall = sample_paragraph_snapshot("Word ".repeat(80).trim());
        let (cw, ch) = measure_document(&Document::new(tall), 0.0, 0.0, 120.0, 40.0);
        assert!(cw <= 120.0);
        assert!(ch <= 40.0);
    }
}
