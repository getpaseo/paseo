use crate::layout::{
    InteractiveCopyRect, InteractiveImageRect, InteractiveLinkRect, InteractiveTaskRect,
    LaidOutDocument, LaidOutItem, LinkInfo,
};
use gpui::{Pixels, Point, ScrollHandle};
use react_native_gpui::extensions::input::{
    ButtonSet, CursorStyle, InputContext, InputSpec, MouseEvent, Propagation,
};
use serde_json::{json, Value};
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

struct ScrollEntry {
    handle: ScrollHandle,
    generation: u64,
}

thread_local! {
    static NEXT_SCROLL_GENERATION: Cell<u64> = const { Cell::new(1) };
    static SCROLLS: RefCell<HashMap<(i32, usize), ScrollEntry>> = RefCell::new(HashMap::new());
}

/// Remove a scroll handle of a table or code block when its mounted GPUI element
/// unmounts, ignoring stale cleanups if the same `(tag, item_idx)` was re-mounted
/// in a newer generation.
pub fn release_scroll(tag: i32, item_idx: usize, generation: u64) {
    SCROLLS.with(|scrolls| {
        let mut map = scrolls.borrow_mut();
        if map
            .get(&(tag, item_idx))
            .is_some_and(|entry| entry.generation == generation)
        {
            map.remove(&(tag, item_idx));
        }
    });
}

const CLICK_DRAG_THRESHOLD_PX: f32 = 6.0;

#[derive(Clone, Debug, PartialEq)]
pub enum PressTarget {
    Link {
        url: String,
        source_type: String,
    },
    Task {
        index: i32,
        checked: bool,
        text: String,
    },
    Image {
        url: String,
        alt_text: String,
    },
    Copy {
        code: String,
        language: String,
    },
}

#[derive(Clone, Debug)]
struct PendingPress {
    start_x: f32,
    start_y: f32,
    target: PressTarget,
}

/// What a right click on a Markdown view asks for.
#[derive(Clone, Debug, PartialEq)]
pub enum ContextMenuAction {
    /// JavaScript opens the link's menu at these window coordinates.
    Link {
        url: String,
        source_type: String,
        page_x: f32,
        page_y: f32,
    },
    /// JavaScript opens the image's menu at these window coordinates.
    Image {
        url: String,
        alt_text: String,
        page_x: f32,
        page_y: f32,
    },
    /// The native Copy and Select All menu.
    Selection,
    Bubble,
}

#[derive(Clone, Debug, PartialEq)]
pub struct HoveredLink {
    pub content_hash: u64,
    pub info: Arc<LinkInfo>,
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

#[derive(Clone, Debug)]
struct HoveredEntry {
    hotspot_id: usize,
    link: HoveredLink,
}

pub fn link_hover_payload(link: Option<&HoveredLink>) -> Value {
    match link {
        Some(link) => json!({
            "hovered": true,
            "url": link.info.url,
            "sourceType": link.info.source_type,
            "title": link.info.title.as_deref().unwrap_or(""),
            "text": link.info.text,
            "x": link.x,
            "y": link.y,
            "width": link.width,
            "height": link.height,
        }),
        None => json!({
            "hovered": false,
            "url": "",
            "sourceType": "markdown",
            "title": "",
            "text": "",
            "x": 0.0,
            "y": 0.0,
            "width": 0.0,
            "height": 0.0,
        }),
    }
}

#[derive(Clone, Debug, Default)]
struct HoveredState {
    entries: HashMap<i32, HoveredEntry>,
    changes: u64,
}

#[derive(Clone, Default)]
pub struct InteractionState {
    pending: Arc<Mutex<HashMap<i32, PendingPress>>>,
    hovered: Arc<Mutex<HoveredState>>,
}

fn contains(rx: f32, ry: f32, rw: f32, rh: f32, x: f32, y: f32) -> bool {
    x >= rx && x <= rx + rw && y >= ry && y <= ry + rh
}

pub fn hit_test_link<'a>(
    doc: &'a LaidOutDocument,
    x: f32,
    y: f32,
) -> Option<&'a InteractiveLinkRect> {
    doc.links
        .iter()
        .find(|r| contains(r.x, r.y, r.width, r.height, x, y))
}

pub fn hit_test_link_with_scroll<'a, F>(
    doc: &'a LaidOutDocument,
    x: f32,
    y: f32,
    mut table_scroll_x: F,
) -> Option<&'a InteractiveLinkRect>
where
    F: FnMut(usize) -> f32,
{
    if let Some(link) = hit_test_link(doc, x, y) {
        return Some(link);
    }
    for (idx, item) in doc.items.iter().enumerate() {
        let LaidOutItem::Table(table) = item else {
            continue;
        };
        if !contains(table.x, table.y, table.width, table.height, x, y) {
            continue;
        }
        let scrolled_x = x + table_scroll_x(idx);
        if let Some(link) = table
            .links
            .iter()
            .find(|r| contains(r.x, r.y, r.width, r.height, scrolled_x, y))
        {
            return Some(link);
        }
    }
    None
}

pub fn hit_test_task<'a>(
    doc: &'a LaidOutDocument,
    x: f32,
    y: f32,
) -> Option<&'a InteractiveTaskRect> {
    doc.task_toggles
        .iter()
        .find(|r| contains(r.x, r.y, r.width, r.height, x, y))
}

pub fn hit_test_image<'a>(
    doc: &'a LaidOutDocument,
    x: f32,
    y: f32,
) -> Option<&'a InteractiveImageRect> {
    doc.images
        .iter()
        .find(|r| contains(r.x, r.y, r.width, r.height, x, y))
}

pub fn hit_test_copy<'a>(
    doc: &'a LaidOutDocument,
    x: f32,
    y: f32,
) -> Option<&'a InteractiveCopyRect> {
    doc.code_copies
        .iter()
        .find(|r| contains(r.x, r.y, r.width, r.height, x, y))
}

pub fn hit_test_target(doc: &LaidOutDocument, x: f32, y: f32) -> Option<PressTarget> {
    hit_test_target_with_scroll(doc, x, y, |_| 0.0)
}

pub fn hit_test_target_with_scroll<F>(
    doc: &LaidOutDocument,
    x: f32,
    y: f32,
    table_scroll_x: F,
) -> Option<PressTarget>
where
    F: FnMut(usize) -> f32,
{
    if let Some(link) = hit_test_link_with_scroll(doc, x, y, table_scroll_x) {
        return Some(PressTarget::Link {
            url: link.info.url.clone(),
            source_type: link.info.source_type.clone(),
        });
    }
    if let Some(task) = hit_test_task(doc, x, y) {
        return Some(PressTarget::Task {
            index: task.index,
            checked: !task.checked,
            text: task.text.clone(),
        });
    }
    if doc.image_press_enabled {
        if let Some(img) = hit_test_image(doc, x, y) {
            return Some(PressTarget::Image {
                url: img.url.clone(),
                alt_text: img.alt_text.clone(),
            });
        }
    }
    if let Some(cb) = hit_test_copy(doc, x, y) {
        return Some(PressTarget::Copy {
            code: cb.code.clone(),
            language: cb.language.clone(),
        });
    }
    None
}

fn has_links(doc: &LaidOutDocument) -> bool {
    !doc.links.is_empty()
        || doc
            .items
            .iter()
            .any(|item| matches!(item, LaidOutItem::Table(table) if !table.links.is_empty()))
}

fn has_context_menu_images(doc: &LaidOutDocument) -> bool {
    doc.image_context_menu_enabled && !doc.images.is_empty()
}

impl InteractionState {
    pub fn input_spec(doc: Option<&LaidOutDocument>) -> InputSpec {
        let selectable = doc.is_some_and(|doc| doc.selectable);
        InputSpec {
            mouse_buttons: ButtonSet::all(),
            hover: doc.is_some_and(has_links),
            drag: selectable,
            context_menu: selectable
                || doc.is_some_and(has_links)
                || doc.is_some_and(has_context_menu_images),
            cursor: selectable.then_some(CursorStyle::Text),
            ..Default::default()
        }
    }

    /// `local` is the pointer in the view's own box, which the links are laid out
    /// in; `position` is the same pointer in the window, where a menu opens.
    pub fn context_menu_action(
        &self,
        tag: i32,
        doc: &LaidOutDocument,
        local: Point<Pixels>,
        position: Point<Pixels>,
    ) -> ContextMenuAction {
        let local_x = f32::from(local.x);
        let local_y = f32::from(local.y);
        if let Some(link) = hit_test_link_with_scroll(doc, local_x, local_y, |item| {
            self.scroll_x(tag, item)
        }) {
            return ContextMenuAction::Link {
                url: link.info.url.clone(),
                source_type: link.info.source_type.clone(),
                page_x: f32::from(position.x),
                page_y: f32::from(position.y),
            };
        }
        if doc.image_context_menu_enabled {
            if let Some(image) = hit_test_image(doc, local_x, local_y) {
                return ContextMenuAction::Image {
                    url: image.url.clone(),
                    alt_text: image.alt_text.clone(),
                    page_x: f32::from(position.x),
                    page_y: f32::from(position.y),
                };
            }
        }
        if doc.selectable {
            ContextMenuAction::Selection
        } else {
            ContextMenuAction::Bubble
        }
    }

    /// Forgets a press that turned into a drag, so releasing it does not also
    /// follow the link underneath.
    pub fn cancel_press(&self, tag: i32) {
        self.pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&tag);
    }

    pub fn hovered_link_id(&self, tag: i32, content_hash: u64) -> Option<usize> {
        self.hovered
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entries
            .get(&tag)
            .filter(|entry| entry.link.content_hash == content_hash)
            .map(|entry| entry.link.info.id)
    }

    /// Number of times active hover state changed (enter, switch, or leave).
    pub fn hover_changes(&self) -> u64 {
        self.hovered
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .changes
    }

    /// Records the hovered hotspot for `tag`, returning `true` when the active
    /// hover state changed.
    pub fn set_hovered_link(&self, tag: i32, hotspot_id: usize, link: HoveredLink) -> bool {
        let mut hovered = self.hovered.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = hovered.entries.get(&tag) {
            if existing.hotspot_id == hotspot_id && existing.link == link {
                return false;
            }
        }
        hovered.entries.insert(tag, HoveredEntry { hotspot_id, link });
        hovered.changes += 1;
        true
    }

    pub fn is_hovered_hotspot(&self, tag: i32, hotspot_id: usize) -> bool {
        self.hovered
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entries
            .get(&tag)
            .is_some_and(|entry| entry.hotspot_id == hotspot_id)
    }

    /// Clears `tag`'s hover only if `hotspot_id` is still the active hotspot,
    /// so an out-of-order leave from an earlier link never cancels a newer enter.
    pub fn clear_hovered_hotspot(&self, tag: i32, hotspot_id: usize) -> Option<HoveredLink> {
        let mut hovered = self.hovered.lock().unwrap_or_else(|e| e.into_inner());
        if hovered
            .entries
            .get(&tag)
            .is_some_and(|entry| entry.hotspot_id == hotspot_id)
        {
            hovered.changes += 1;
            return hovered.entries.remove(&tag).map(|entry| entry.link);
        }
        None
    }

    /// Clears `tag`'s hover unconditionally (used when the pointer leaves the view).
    pub fn clear_hovered_tag(&self, tag: i32) -> Option<HoveredLink> {
        let mut hovered = self.hovered.lock().unwrap_or_else(|e| e.into_inner());
        let removed = hovered.entries.remove(&tag).map(|entry| entry.link);
        if removed.is_some() {
            hovered.changes += 1;
        }
        removed
    }

    pub fn prune_hovered(&self, mut is_alive: impl FnMut(i32) -> bool) {
        self.hovered
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entries
            .retain(|&tag, _| is_alive(tag));
    }

    pub fn acquire_scroll(&self, tag: i32, item_idx: usize) -> (ScrollHandle, u64) {
        SCROLLS.with(|scrolls| {
            let mut map = scrolls.borrow_mut();
            if let Some(existing) = map.get(&(tag, item_idx)) {
                return (existing.handle.clone(), existing.generation);
            }
            let generation = NEXT_SCROLL_GENERATION.with(|next| {
                let current = next.get();
                next.set(current.wrapping_add(1).max(1));
                current
            });
            let handle = ScrollHandle::new();
            map.insert(
                (tag, item_idx),
                ScrollEntry {
                    handle: handle.clone(),
                    generation,
                },
            );
            (handle, generation)
        })
    }

    pub fn scroll_x(&self, tag: i32, item_idx: usize) -> f32 {
        SCROLLS.with(|scrolls| {
            scrolls
                .borrow()
                .get(&(tag, item_idx))
                .map(|entry| -f32::from(entry.handle.offset().x))
                .unwrap_or(0.0)
        })
    }

    pub fn on_mouse_down(
        &self,
        tag: i32,
        doc: &LaidOutDocument,
        event: &MouseEvent,
    ) -> Propagation {
        if (event.buttons & 1) == 0 {
            return Propagation::Continue;
        }
        let x = f32::from(event.local.x);
        let y = f32::from(event.local.y);
        let Some(target) = hit_test_target_with_scroll(doc, x, y, |idx| self.scroll_x(tag, idx))
        else {
            return Propagation::Continue;
        };
        let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        pending.insert(
            tag,
            PendingPress {
                start_x: x,
                start_y: y,
                target,
            },
        );
        Propagation::Stop
    }

    pub fn on_mouse_up(
        &self,
        tag: i32,
        doc: &LaidOutDocument,
        event: &MouseEvent,
        cx: &mut InputContext<'_>,
    ) -> Propagation {
        let pending = {
            let mut map = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            map.remove(&tag)
        };
        let Some(press) = pending else {
            return Propagation::Continue;
        };
        let x = f32::from(event.local.x);
        let y = f32::from(event.local.y);
        let dx = x - press.start_x;
        let dy = y - press.start_y;
        if dx * dx + dy * dy > CLICK_DRAG_THRESHOLD_PX * CLICK_DRAG_THRESHOLD_PX {
            return Propagation::Stop;
        }
        let Some(released_target) =
            hit_test_target_with_scroll(doc, x, y, |idx| self.scroll_x(tag, idx))
        else {
            return Propagation::Stop;
        };
        if released_target != press.target {
            return Propagation::Stop;
        }

        match press.target {
            PressTarget::Link { url, source_type } => {
                cx.dispatch_event(
                    "topLinkPress",
                    &json!({ "url": url, "sourceType": source_type }),
                );
            }
            PressTarget::Task {
                index,
                checked,
                text,
            } => {
                cx.dispatch_event(
                    "topTaskListItemPress",
                    &json!({ "index": index, "checked": checked, "text": text }),
                );
            }
            PressTarget::Image { url, alt_text } => {
                cx.dispatch_event("topImagePress", &json!({ "url": url, "altText": alt_text }));
            }
            PressTarget::Copy { code, language } => {
                cx.dispatch_event(
                    "topCodeBlockPress",
                    &json!({ "code": code, "language": language }),
                );
            }
        }
        Propagation::Stop
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::layout::LaidOutTable;
    use gpui::{point, px};

    #[test]
    fn hit_test_matches_link_only_inside_bounds() {
        let doc = LaidOutDocument {
            width: 300.0,
            height: 100.0,
            links: vec![InteractiveLinkRect {
                x: 40.0,
                y: 12.0,
                width: 80.0,
                height: 20.0,
                info: Arc::new(LinkInfo {
                    id: 1,
                    url: "https://example.com".to_string(),
                    source_type: "markdown".to_string(),
                    title: None,
                    text: "example".to_string(),
                }),
            }],
            ..Default::default()
        };

        assert_eq!(
            hit_test_target(&doc, 60.0, 20.0),
            Some(PressTarget::Link {
                url: "https://example.com".to_string(),
                source_type: "markdown".to_string(),
            })
        );
        assert_eq!(hit_test_target(&doc, 10.0, 20.0), None);
        assert_eq!(hit_test_target(&doc, 150.0, 20.0), None);
    }

    #[test]
    fn hit_test_applies_table_scroll_and_clips_to_visible_bounds() {
        let doc = table_document("https://example.com/cell");

        // Clipped off the right edge before horizontal scroll (even clicking raw link x is ignored).
        assert_eq!(
            hit_test_target_with_scroll(&doc, 150.0, 30.0, |_| 0.0),
            None
        );
        assert_eq!(
            hit_test_target_with_scroll(&doc, 240.0, 30.0, |_| 0.0),
            None
        );

        // Once scrolled right by 100px, raw x=220..280 appears inside visible viewport x=120..180.
        assert_eq!(
            hit_test_target_with_scroll(&doc, 150.0, 30.0, |idx| if idx == 0 {
                100.0
            } else {
                0.0
            }),
            Some(PressTarget::Link {
                url: "https://example.com/cell".to_string(),
                source_type: "markdown".to_string(),
            })
        );

        // Even when scrolled, clicks outside the table's visible box do not match.
        assert_eq!(
            hit_test_target_with_scroll(&doc, 190.0, 30.0, |idx| if idx == 0 {
                100.0
            } else {
                0.0
            }),
            None
        );
    }

    fn link(x: f32, y: f32, url: &str) -> InteractiveLinkRect {
        InteractiveLinkRect {
            x,
            y,
            width: 80.0,
            height: 20.0,
            info: Arc::new(LinkInfo {
                id: 1,
                url: url.to_string(),
                source_type: "markdown".to_string(),
                title: None,
                text: url.to_string(),
            }),
        }
    }

    fn linked_document(selectable: bool) -> LaidOutDocument {
        LaidOutDocument {
            width: 300.0,
            height: 100.0,
            selectable,
            links: vec![link(40.0, 12.0, "https://example.com")],
            ..Default::default()
        }
    }

    #[test]
    fn right_click_on_a_link_asks_javascript_for_its_menu() {
        let state = InteractionState::default();
        // The view is nested and scrolled, so the two points are unrelated.
        let local = point(px(60.0), px(20.0));
        let position = point(px(400.0), px(101.0));

        for selectable in [true, false] {
            assert_eq!(
                state.context_menu_action(1, &linked_document(selectable), local, position),
                ContextMenuAction::Link {
                    url: "https://example.com".to_string(),
                    source_type: "markdown".to_string(),
                    page_x: 400.0,
                    page_y: 101.0,
                }
            );
        }
    }

    #[test]
    fn right_click_off_a_link_selects_or_bubbles_to_an_ancestor() {
        let state = InteractionState::default();
        let local = point(px(10.0), px(60.0));
        // Over the link in window coordinates, which must not count.
        let position = point(px(60.0), px(20.0));
        let action = |selectable| {
            state.context_menu_action(2, &linked_document(selectable), local, position)
        };

        assert_eq!(action(true), ContextMenuAction::Selection);
        assert_eq!(action(false), ContextMenuAction::Bubble);
    }

    /// A table 160 wide whose only link starts off its right edge.
    fn table_document(url: &str) -> LaidOutDocument {
        LaidOutDocument {
            width: 300.0,
            height: 120.0,
            items: vec![LaidOutItem::Table(LaidOutTable {
                x: 20.0,
                y: 10.0,
                width: 160.0,
                height: 60.0,
                content_width: 340.0,
                border_color: 0xFF00_0000,
                border_width: 1.0,
                border_radius: 6.0,
                cells: Vec::new(),
                links: vec![link(220.0, 25.0, url)],
            })],
            ..Default::default()
        }
    }

    #[test]
    fn right_click_finds_a_link_scrolled_into_view_in_a_table() {
        let state = InteractionState::default();
        let (scroll, generation) = state.acquire_scroll(4, 0);
        scroll.set_offset(point(px(-100.0), px(0.0)));

        assert_eq!(
            state.context_menu_action(
                4,
                &table_document("src/app.ts"),
                point(px(150.0), px(30.0)),
                point(px(490.0), px(530.0))
            ),
            ContextMenuAction::Link {
                url: "src/app.ts".to_string(),
                source_type: "markdown".to_string(),
                page_x: 490.0,
                page_y: 530.0,
            }
        );
        release_scroll(4, 0, generation);
    }

    #[test]
    fn views_with_links_ask_for_context_menus_even_when_not_selectable() {
        let asks = |doc: &LaidOutDocument| InteractionState::input_spec(Some(doc)).context_menu;

        assert!(asks(&linked_document(false)));
        assert!(asks(&table_document("src/app.ts")));
        assert!(!asks(&LaidOutDocument {
            links: Vec::new(),
            ..linked_document(false)
        }));
    }

    #[test]
    fn release_scroll_clears_matching_generation_only() {
        let state = InteractionState::default();
        let (_, gen1) = state.acquire_scroll(77, 0);
        let (_, reused_gen) = state.acquire_scroll(77, 0);
        assert_eq!(gen1, reused_gen);

        release_scroll(77, 0, gen1.wrapping_add(1));
        assert!(SCROLLS.with(|s| s.borrow().contains_key(&(77, 0))));

        release_scroll(77, 0, gen1);
        assert!(!SCROLLS.with(|s| s.borrow().contains_key(&(77, 0))));
    }

    fn image_rect(x: f32, y: f32, width: f32, height: f32, url: &str, alt: &str) -> InteractiveImageRect {
        InteractiveImageRect {
            x,
            y,
            width,
            height,
            url: url.to_string(),
            alt_text: alt.to_string(),
        }
    }

    fn image_document(selectable: bool, press_enabled: bool, menu_enabled: bool) -> LaidOutDocument {
        LaidOutDocument {
            width: 320.0,
            height: 240.0,
            selectable,
            image_press_enabled: press_enabled,
            image_context_menu_enabled: menu_enabled,
            images: vec![
                // Block image
                image_rect(0.0, 0.0, 320.0, 180.0, "file:///tmp/chart.png", "Quarterly chart"),
                // Inline image inside a paragraph
                image_rect(40.0, 190.0, 21.0, 21.0, "https://example.com/badge.png", "Badge"),
            ],
            ..Default::default()
        }
    }

    #[test]
    fn right_click_on_block_image_asks_javascript_for_image_menu() {
        let state = InteractionState::default();
        let doc = image_document(true, false, true);

        assert_eq!(
            state.context_menu_action(
                10,
                &doc,
                point(px(120.0), px(80.0)),
                point(px(500.0), px(280.0)),
            ),
            ContextMenuAction::Image {
                url: "file:///tmp/chart.png".to_string(),
                alt_text: "Quarterly chart".to_string(),
                page_x: 500.0,
                page_y: 280.0,
            }
        );
    }

    #[test]
    fn right_click_on_inline_image_asks_javascript_for_image_menu() {
        let state = InteractionState::default();
        let doc = image_document(false, false, true);

        assert_eq!(
            state.context_menu_action(
                11,
                &doc,
                point(px(50.0), px(200.0)),
                point(px(410.0), px(620.0)),
            ),
            ContextMenuAction::Image {
                url: "https://example.com/badge.png".to_string(),
                alt_text: "Badge".to_string(),
                page_x: 410.0,
                page_y: 620.0,
            }
        );
    }

    #[test]
    fn right_click_on_linked_image_prefers_link_menu() {
        let state = InteractionState::default();
        let mut doc = image_document(true, true, true);
        doc.links.push(InteractiveLinkRect {
            x: 0.0,
            y: 0.0,
            width: 320.0,
            height: 180.0,
            info: Arc::new(LinkInfo {
                id: 2,
                url: "https://example.com/full".to_string(),
                source_type: "markdown".to_string(),
                title: None,
                text: "full".to_string(),
            }),
        });

        assert_eq!(
            state.context_menu_action(
                12,
                &doc,
                point(px(120.0), px(80.0)),
                point(px(500.0), px(280.0)),
            ),
            ContextMenuAction::Link {
                url: "https://example.com/full".to_string(),
                source_type: "markdown".to_string(),
                page_x: 500.0,
                page_y: 280.0,
            }
        );
    }

    #[test]
    fn right_click_outside_images_preserves_selection_or_bubble() {
        let state = InteractionState::default();
        let local = point(px(10.0), px(225.0));
        let position = point(px(200.0), px(500.0));

        assert_eq!(
            state.context_menu_action(13, &image_document(true, true, true), local, position),
            ContextMenuAction::Selection
        );
        assert_eq!(
            state.context_menu_action(13, &image_document(false, true, true), local, position),
            ContextMenuAction::Bubble
        );
    }

    #[test]
    fn views_with_context_menu_images_request_context_menus_even_when_not_selectable() {
        let doc = image_document(false, false, true);
        assert!(InteractionState::input_spec(Some(&doc)).context_menu);

        let press_only_doc = image_document(false, true, false);
        assert!(!InteractionState::input_spec(Some(&press_only_doc)).context_menu);
    }

    #[test]
    fn left_click_ignores_image_when_only_context_menu_is_enabled() {
        let doc = image_document(true, false, true);
        assert_eq!(hit_test_target(&doc, 120.0, 80.0), None);

        let press_doc = image_document(true, true, true);
        assert_eq!(
            hit_test_target(&press_doc, 120.0, 80.0),
            Some(PressTarget::Image {
                url: "file:///tmp/chart.png".to_string(),
                alt_text: "Quarterly chart".to_string(),
            })
        );
    }

    #[test]
    fn views_with_links_request_hover_events_even_when_not_selectable() {
        let asks = |doc: &LaidOutDocument| InteractionState::input_spec(Some(doc)).hover;

        assert!(asks(&linked_document(false)));
        assert!(asks(&table_document("src/app.ts")));
        assert!(!asks(&LaidOutDocument {
            links: Vec::new(),
            ..linked_document(false)
        }));
    }

    #[test]
    fn hover_state_handles_out_of_order_leaves_stale_hashes_and_unmounts() {
        let state = InteractionState::default();
        let make_link = |id: usize, url: &str, title: Option<&str>, text: &str, x: f32, y: f32| {
            HoveredLink {
                content_hash: 10,
                info: Arc::new(LinkInfo {
                    id,
                    url: url.to_string(),
                    source_type: "markdown".to_string(),
                    title: title.map(str::to_string),
                    text: text.to_string(),
                }),
                x,
                y,
                width: 40.0,
                height: 16.0,
            }
        };
        let link_a = make_link(1, "https://a.example", Some("A"), "Link A", 10.0, 20.0);
        let link_b = make_link(2, "https://b.example", None, "Link B", 60.0, 20.0);

        assert!(state.set_hovered_link(5, 0, link_a.clone()));
        assert!(!state.set_hovered_link(5, 0, link_a));
        assert_eq!(state.hovered_link_id(5, 10), Some(1));
        assert_eq!(state.hovered_link_id(5, 99), None);

        // Pointer enters hotspot 1 before hotspot 0 finishes leaving.
        assert!(state.set_hovered_link(5, 1, link_b.clone()));
        assert_eq!(state.clear_hovered_hotspot(5, 0), None);
        assert_eq!(state.hovered_link_id(5, 10), Some(2));

        // Leaving the active hotspot clears cleanly.
        assert_eq!(state.clear_hovered_hotspot(5, 1), Some(link_b));
        assert_eq!(state.hovered_link_id(5, 10), None);

        // Leaving the view clears even when hotspot leave did not fire first.
        state.set_hovered_link(
            5,
            2,
            make_link(3, "https://c.example", None, "c.example", 10.0, 40.0),
        );
        assert!(state.clear_hovered_tag(5).is_some());
        assert_eq!(state.hovered_link_id(5, 10), None);

        // Unmounted tags are pruned cleanly.
        state.set_hovered_link(
            8,
            0,
            make_link(4, "https://d.example", None, "D", 0.0, 0.0),
        );
        state.prune_hovered(|tag| tag != 8);
        assert_eq!(state.hovered_link_id(8, 10), None);
    }
}
