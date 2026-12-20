use crate::layout::{
    InteractiveCopyRect, InteractiveImageRect, InteractiveLinkRect, InteractiveTaskRect,
    LaidOutDocument, LaidOutItem,
};
use gpui::{Pixels, Point, ScrollHandle};
use react_native_gpui::extensions::input::{
    ButtonSet, CursorStyle, InputContext, InputSpec, MouseEvent, Propagation,
};
use serde_json::json;
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::{Rc, Weak};
use std::sync::Mutex;

struct ScrollEntry {
    handle: ScrollHandle,
    generation: u64,
}

/// Where a mounted view's content was last painted, in window coordinates. The
/// view owns it, so it goes away with that view and never with a replacement's.
pub type PaintedOrigin = Rc<Cell<Point<Pixels>>>;

thread_local! {
    static ORIGINS: RefCell<HashMap<i32, Weak<Cell<Point<Pixels>>>>> = RefCell::new(HashMap::new());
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

/// Makes `origin` the one that places clicks on `tag`.
pub fn publish_origin(tag: i32, origin: &PaintedOrigin) {
    ORIGINS.with(|origins| {
        let mut origins = origins.borrow_mut();
        if !origins.contains_key(&tag) {
            origins.retain(|_, origin| origin.strong_count() > 0);
        }
        origins.insert(tag, Rc::downgrade(origin));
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
    /// The native Copy and Select All menu.
    Selection,
    Ignore,
}

#[derive(Default)]
pub struct InteractionState {
    pending: Mutex<HashMap<i32, PendingPress>>,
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
            url: link.url.clone(),
            source_type: link.source_type.clone(),
        });
    }
    if let Some(task) = hit_test_task(doc, x, y) {
        return Some(PressTarget::Task {
            index: task.index,
            checked: !task.checked,
            text: task.text.clone(),
        });
    }
    if let Some(img) = hit_test_image(doc, x, y) {
        return Some(PressTarget::Image {
            url: img.url.clone(),
            alt_text: img.alt_text.clone(),
        });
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

impl InteractionState {
    pub fn input_spec(doc: Option<&LaidOutDocument>) -> InputSpec {
        let selectable = doc.is_some_and(|doc| doc.selectable);
        InputSpec {
            mouse_buttons: ButtonSet::all(),
            drag: selectable,
            context_menu: selectable || doc.is_some_and(has_links),
            cursor: selectable.then_some(CursorStyle::Text),
            ..Default::default()
        }
    }

    /// Where `tag`'s content was last painted, in window coordinates.
    pub fn content_origin(&self, tag: i32) -> Option<Point<Pixels>> {
        ORIGINS.with(|origins| Some(origins.borrow().get(&tag)?.upgrade()?.get()))
    }

    /// The pointer is placed against the painted origin. The trigger's own local
    /// position is measured from the frame in the parent, so it is off for any
    /// view that is nested.
    pub fn context_menu_action(
        &self,
        tag: i32,
        doc: &LaidOutDocument,
        position: Point<Pixels>,
    ) -> ContextMenuAction {
        let link = self.content_origin(tag).and_then(|origin| {
            let local = position - origin;
            hit_test_link_with_scroll(doc, f32::from(local.x), f32::from(local.y), |item| {
                self.scroll_x(tag, item)
            })
        });
        match link {
            Some(link) => ContextMenuAction::Link {
                url: link.url.clone(),
                source_type: link.source_type.clone(),
                page_x: f32::from(position.x),
                page_y: f32::from(position.y),
            },
            None if doc.selectable => ContextMenuAction::Selection,
            None => ContextMenuAction::Ignore,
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
    use crate::render::render_document;
    use gpui::{
        div, point, px, Context, InteractiveElement, IntoElement, ParentElement, Render, Styled,
        Window,
    };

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
                url: "https://example.com".to_string(),
                source_type: "markdown".to_string(),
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
            url: url.to_string(),
            source_type: "markdown".to_string(),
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

    /// A message painted well inside the window, as one in a chat timeline is.
    fn painted(tag: i32) -> (InteractionState, PaintedOrigin) {
        let origin = PaintedOrigin::default();
        origin.set(point(px(340.0), px(500.0)));
        publish_origin(tag, &origin);
        (InteractionState::default(), origin)
    }

    #[test]
    fn right_click_on_a_link_asks_javascript_for_its_menu() {
        let (state, _view) = painted(1);
        let on_link = point(px(400.0), px(520.0));
        let expected = ContextMenuAction::Link {
            url: "https://example.com".to_string(),
            source_type: "markdown".to_string(),
            page_x: 400.0,
            page_y: 520.0,
        };

        for selectable in [true, false] {
            let doc = linked_document(selectable);
            assert_eq!(state.context_menu_action(1, &doc, on_link), expected);
        }
    }

    #[test]
    fn right_click_off_a_link_keeps_the_selection_menu() {
        let (state, _view) = painted(2);
        let off_link = point(px(350.0), px(560.0));

        assert_eq!(
            state.context_menu_action(2, &linked_document(true), off_link),
            ContextMenuAction::Selection
        );
        assert_eq!(
            state.context_menu_action(2, &linked_document(false), off_link),
            ContextMenuAction::Ignore
        );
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
        let (state, _view) = painted(4);
        let (scroll, generation) = state.acquire_scroll(4, 0);
        scroll.set_offset(point(px(-100.0), px(0.0)));

        assert_eq!(
            state.context_menu_action(
                4,
                &table_document("src/app.ts"),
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

    struct Timeline {
        interaction: Rc<InteractionState>,
        doc: LaidOutDocument,
    }

    impl Render for Timeline {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            let message = render_document(&self.doc, 9, &self.interaction, &Default::default());
            div().pl(px(340.0)).pt(px(500.0)).child(message)
        }
    }

    #[gpui::test]
    fn painting_records_where_a_message_is_in_the_window(cx: &mut gpui::TestAppContext) {
        let interaction = Rc::new(InteractionState::default());
        let (_, cx) = cx.add_window_view(|_, _| Timeline {
            interaction: interaction.clone(),
            doc: linked_document(false),
        });
        cx.run_until_parked();

        assert_eq!(
            interaction.content_origin(9),
            Some(point(px(340.0), px(500.0)))
        );
    }

    struct MovingMessage {
        interaction: Rc<InteractionState>,
        parent: Option<&'static str>,
    }

    impl Render for MovingMessage {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            let doc = linked_document(false);
            div().pl(px(340.0)).children(self.parent.map(|parent| {
                let message = render_document(&doc, 11, &self.interaction, &Default::default());
                div().id(parent).child(message)
            }))
        }
    }

    #[gpui::test]
    fn a_remounted_message_keeps_its_position_until_it_unmounts(cx: &mut gpui::TestAppContext) {
        let interaction = Rc::new(InteractionState::default());
        let (view, cx) = cx.add_window_view(|_, _| MovingMessage {
            interaction: interaction.clone(),
            parent: Some("first"),
        });
        cx.run_until_parked();
        let mut move_to = |parent| {
            view.update(cx, |message, cx| {
                message.parent = parent;
                cx.notify();
            });
            cx.run_until_parked();
            interaction.content_origin(11)
        };

        assert_eq!(move_to(Some("second")), Some(point(px(340.0), px(0.0))));
        assert_eq!(move_to(None), None);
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
}
