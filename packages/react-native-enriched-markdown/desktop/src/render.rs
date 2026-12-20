use crate::interaction::{record_origin, release_origin, release_scroll, InteractionState};
use crate::layout::{BulletKind, LaidOutDocument, LaidOutItem};
use crate::model::hs_color;
use crate::selection::{BlockSource, Highlights};
use gpui::{
    div, px, AnyElement, App, Bounds, CursorStyle, Edges, Element, ElementId, GlobalElementId,
    InspectorElementId, InteractiveElement, IntoElement, LayoutId, ParentElement, Pixels, Position,
    StatefulInteractiveElement, Style, Styled, StyledImage, Window,
};
use react_native_gpui::host_component::{
    rich_text_element, RichParagraph, RichTextAlign, RichTextRun,
};

/// The highlight of a selection the app did not give a color for.
const DEFAULT_SELECTION_COLOR: u32 = 0x663B_82F6;

/// The paragraph's text, with `rects` painted behind it where it is selected.
fn selectable_text(
    paragraph: &RichParagraph,
    width: f32,
    height: f32,
    rects: &[crate::selection::HighlightRect],
    color: gpui::Hsla,
) -> AnyElement {
    let text = rich_text_element(paragraph, width, height);
    if rects.is_empty() {
        return text.into_any_element();
    }
    let mut stack = div().relative().w(px(width)).h(px(height));
    for rect in rects {
        stack = stack.child(
            div()
                .absolute()
                .left(px(rect.x))
                .top(px(rect.y))
                .w(px(rect.width))
                .h(px(rect.height))
                .bg(color),
        );
    }
    stack.child(text).into_any_element()
}

pub fn render_document(
    doc: &LaidOutDocument,
    node_tag: i32,
    interaction: &InteractionState,
    highlights: &Highlights,
) -> AnyElement {
    let selection_color = hs_color(if doc.selection_color >> 24 == 0 {
        DEFAULT_SELECTION_COLOR
    } else {
        doc.selection_color
    });
    let mut root = div()
        .relative()
        .w(px(doc.width.max(0.0)))
        .h(px(doc.height.max(0.0)))
        .child(OriginProbe { tag: node_tag });

    for (idx, item) in doc.items.iter().enumerate() {
        let element = match item {
            LaidOutItem::Paragraph(para) => div()
                .absolute()
                .left(px(para.x))
                .top(px(para.y))
                .w(px(para.width.max(0.0)))
                .h(px(para.height.max(0.0)))
                .child(selectable_text(
                    &para.paragraph,
                    para.width.max(0.0),
                    para.height.max(0.0),
                    highlights.rects(BlockSource::Paragraph(idx)),
                    selection_color,
                ))
                .into_any_element(),
            LaidOutItem::Bullet {
                x,
                y,
                width,
                line_height,
                kind,
            } => render_bullet(*x, *y, *width, *line_height, kind),
            LaidOutItem::Rect {
                x,
                y,
                width,
                height,
                bg_color,
                border_color,
                border_width,
                border_radius,
            } => {
                let mut box_div = div()
                    .absolute()
                    .left(px(*x))
                    .top(px(*y))
                    .w(px(width.max(0.0)))
                    .h(px(height.max(0.0)));
                if *bg_color >> 24 != 0 {
                    box_div = box_div.bg(hs_color(*bg_color));
                }
                if *border_width > 0.0 && *border_color >> 24 != 0 {
                    box_div = box_div
                        .border(px(*border_width))
                        .border_color(hs_color(*border_color));
                }
                if *border_radius > 0.0 {
                    box_div = box_div.rounded(px(*border_radius));
                }
                box_div.into_any_element()
            }
            LaidOutItem::CodeBlock(cb) => {
                let mut card = div()
                    .relative()
                    .absolute()
                    .left(px(cb.x))
                    .top(px(cb.y))
                    .w(px(cb.width.max(0.0)))
                    .h(px(cb.height.max(0.0)))
                    .overflow_hidden()
                    .bg(hs_color(cb.bg_color))
                    .rounded(px(cb.border_radius));
                if cb.border_width > 0.0 && cb.border_color >> 24 != 0 {
                    card = card
                        .border(px(cb.border_width))
                        .border_color(hs_color(cb.border_color));
                }

                let view = cb.viewport();
                let inner_w = view.width;
                if cb.header_height > 0.0 {
                    let divider_y = cb.header_height + cb.inset * 0.5;
                    card = card.child(
                        div()
                            .absolute()
                            .left(px(cb.border_width))
                            .top(px(divider_y))
                            .w(px((cb.width - cb.border_width * 2.0).max(0.0)))
                            .h(px(1.0))
                            .bg(hs_color(cb.divider_color)),
                    );
                    if !cb.display_language.is_empty() {
                        let label_h = (cb.header_height - cb.inset).max(12.0);
                        let label_y = ((divider_y - label_h) * 0.5).max(0.0);
                        let header_para = RichParagraph {
                            runs: vec![RichTextRun {
                                text: cb.display_language.clone(),
                                size: cb.header_font_size,
                                weight: 500,
                                color: cb.header_text_color,
                                line_height: label_h,
                                ..Default::default()
                            }],
                            text_align: RichTextAlign::Left,
                            max_lines: 1,
                        };
                        card = card.child(
                            div()
                                .absolute()
                                .left(px(cb.inset))
                                .top(px(label_y))
                                .w(px(inner_w))
                                .h(px(label_h))
                                .child(rich_text_element(&header_para, inner_w, label_h)),
                        );
                    }
                }

                let (code_w, code_h) = (view.text_width, view.text_height);
                let code_canvas = selectable_text(
                    &cb.paragraph,
                    code_w,
                    code_h,
                    highlights.rects(BlockSource::Code(idx)),
                    selection_color,
                );
                let mut code_box = div()
                    .absolute()
                    .left(px(view.x))
                    .top(px(view.y))
                    .w(px(inner_w))
                    .h(px(code_h));
                if view.scrolls {
                    code_box = code_box.child(horizontal_scroller(
                        interaction,
                        node_tag,
                        idx,
                        (inner_w, code_h),
                        div().w(px(code_w)).h(px(code_h)).child(code_canvas),
                    ));
                } else {
                    code_box = code_box.child(code_canvas);
                }

                card.child(code_box).into_any_element()
            }
            LaidOutItem::Table(table) => {
                let mut content = div()
                    .relative()
                    .w(px(table.content_width.max(table.width)))
                    .h(px(table.height.max(0.0)));
                let border_c = hs_color(table.border_color);
                for (cell_idx, cell) in table.cells.iter().enumerate() {
                    let mut cell_div = div()
                        .absolute()
                        .left(px(cell.x - table.x))
                        .top(px(cell.y - table.y))
                        .w(px(cell.width.max(0.0)))
                        .h(px(cell.height.max(0.0)))
                        .bg(hs_color(cell.bg_color))
                        .border_color(border_c)
                        .border(px((table.border_width * 0.5).max(0.5)))
                        .px(px(cell.pad_x))
                        .py(px(cell.pad_y));
                    let (text_w, text_h) = cell.text_size();
                    cell_div = cell_div.child(selectable_text(
                        &cell.paragraph,
                        text_w,
                        text_h,
                        highlights.rects(BlockSource::TableCell {
                            item: idx,
                            cell: cell_idx,
                        }),
                        selection_color,
                    ));
                    content = content.child(cell_div);
                }
                for link in &table.links {
                    content = content.child(
                        div()
                            .absolute()
                            .left(px(link.x - table.x))
                            .top(px(link.y - table.y))
                            .w(px(link.width.max(1.0)))
                            .h(px(link.height.max(1.0)))
                            .cursor(CursorStyle::PointingHand),
                    );
                }

                let mut outer = div()
                    .absolute()
                    .left(px(table.x))
                    .top(px(table.y))
                    .w(px(table.width.max(0.0)))
                    .h(px(table.height.max(0.0)))
                    .overflow_hidden()
                    .rounded(px(table.border_radius))
                    .border(px(table.border_width))
                    .border_color(border_c);

                if table.scrolls() {
                    outer = outer.child(horizontal_scroller(
                        interaction,
                        node_tag,
                        idx,
                        (table.width.max(0.0), table.height.max(0.0)),
                        content,
                    ));
                } else {
                    outer = outer.child(content);
                }
                outer.into_any_element()
            }
            LaidOutItem::Image {
                x,
                y,
                width,
                height,
                alt_text,
                border_radius,
                source,
                ..
            } => {
                let mut frame = div()
                    .absolute()
                    .left(px(*x))
                    .top(px(*y))
                    .w(px(width.max(0.0)))
                    .h(px(height.max(0.0)))
                    .overflow_hidden()
                    .bg(hs_color(0xFFF1_F5F9));
                if *border_radius > 0.0 {
                    frame = frame.rounded(px(*border_radius));
                }
                match source {
                    Some(source) => {
                        let alt = alt_text.clone();
                        let (w, h) = (width.max(0.0), height.max(0.0));
                        frame = frame.child(
                            source
                                .picture()
                                .w(px(w))
                                .h(px(h))
                                .with_fallback(move || alt_label(&alt, w)),
                        );
                    }
                    None => frame = frame.child(alt_label(alt_text, width.max(0.0))),
                }
                frame.into_any_element()
            }
            LaidOutItem::InlineImage {
                x,
                y,
                width,
                height,
                source,
            } => {
                // A picture that cannot load leaves the gap empty: an alt label
                // would not fit the line.
                div()
                    .absolute()
                    .left(px(*x))
                    .top(px(*y))
                    .w(px(width.max(0.0)))
                    .h(px(height.max(0.0)))
                    .child(
                        source
                            .picture()
                            .w(px(width.max(0.0)))
                            .h(px(height.max(0.0)))
                            .with_fallback(|| div().into_any_element()),
                    )
                    .into_any_element()
            }
        };
        root = root.child(element);
    }

    // Add invisible cursor hotspots over link rects so hovering a link shows a pointer cursor.
    for link in &doc.links {
        root = root.child(
            div()
                .absolute()
                .left(px(link.x))
                .top(px(link.y))
                .w(px(link.width.max(1.0)))
                .h(px(link.height.max(1.0)))
                .cursor(CursorStyle::PointingHand),
        );
    }

    root.into_any_element()
}

/// `content` in a sideways scroller whose offset hit testing reads. The guard
/// drops that offset when the scroller leaves the tree.
fn horizontal_scroller(
    interaction: &InteractionState,
    tag: i32,
    item_idx: usize,
    (width, height): (f32, f32),
    content: impl IntoElement,
) -> impl IntoElement {
    let (handle, generation) = interaction.acquire_scroll(tag, item_idx);
    let key = ((tag as u64) << 24) | item_idx as u64;
    div()
        .id(("md-scroll", key))
        .w(px(width))
        .h(px(height))
        .overflow_x_scroll()
        .overflow_y_hidden()
        .track_scroll(&handle)
        .child(content)
        .child(ScrollLifecycle {
            id: ("md-scroll-guard", key).into(),
            tag,
            item_idx,
            generation,
        })
}

struct OriginGuard(i32);

impl Drop for OriginGuard {
    fn drop(&mut self) {
        release_origin(self.0);
    }
}

/// Sits at the content's top left and records where that lands in the window,
/// which is what places a right click inside the document.
struct OriginProbe {
    tag: i32,
}

impl IntoElement for OriginProbe {
    type Element = Self;

    fn into_element(self) -> Self::Element {
        self
    }
}

impl Element for OriginProbe {
    type RequestLayoutState = ();
    type PrepaintState = ();

    fn id(&self) -> Option<ElementId> {
        Some(("md-origin", self.tag as u64).into())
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
        let style = Style {
            position: Position::Absolute,
            inset: Edges {
                top: px(0.0).into(),
                left: px(0.0).into(),
                ..Edges::auto()
            },
            ..Default::default()
        };
        (window.request_layout(style, [], cx), ())
    }

    fn prepaint(
        &mut self,
        id: Option<&GlobalElementId>,
        _inspector_id: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        _request_layout: &mut Self::RequestLayoutState,
        window: &mut Window,
        _cx: &mut App,
    ) -> Self::PrepaintState {
        record_origin(self.tag, bounds.origin);
        if let Some(global_id) = id {
            window.with_element_state::<OriginGuard, _>(global_id, |prev, _| {
                ((), prev.unwrap_or_else(|| OriginGuard(self.tag)))
            });
        }
    }

    fn paint(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&InspectorElementId>,
        _bounds: Bounds<Pixels>,
        _request_layout: &mut Self::RequestLayoutState,
        _prepaint: &mut Self::PrepaintState,
        _window: &mut Window,
        _cx: &mut App,
    ) {
    }
}

struct ScrollGuard {
    tag: i32,
    item_idx: usize,
    generation: u64,
}

impl Drop for ScrollGuard {
    fn drop(&mut self) {
        release_scroll(self.tag, self.item_idx, self.generation);
    }
}

struct ScrollLifecycle {
    id: ElementId,
    tag: i32,
    item_idx: usize,
    generation: u64,
}

impl IntoElement for ScrollLifecycle {
    type Element = Self;

    fn into_element(self) -> Self::Element {
        self
    }
}

impl Element for ScrollLifecycle {
    type RequestLayoutState = ();
    type PrepaintState = ();

    fn id(&self) -> Option<ElementId> {
        Some(self.id.clone())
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
        (window.request_layout(Style::default(), [], cx), ())
    }

    fn prepaint(
        &mut self,
        id: Option<&GlobalElementId>,
        _inspector_id: Option<&InspectorElementId>,
        _bounds: Bounds<Pixels>,
        _request_layout: &mut Self::RequestLayoutState,
        window: &mut Window,
        _cx: &mut App,
    ) -> Self::PrepaintState {
        if let Some(global_id) = id {
            window.with_element_state::<ScrollGuard, _>(global_id, |prev, _| {
                let mut guard = prev.unwrap_or_else(|| ScrollGuard {
                    tag: self.tag,
                    item_idx: self.item_idx,
                    generation: self.generation,
                });
                guard.generation = self.generation;
                ((), guard)
            });
        }
    }

    fn paint(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&InspectorElementId>,
        _bounds: Bounds<Pixels>,
        _request_layout: &mut Self::RequestLayoutState,
        _prepaint: &mut Self::PrepaintState,
        _window: &mut Window,
        _cx: &mut App,
    ) {
    }
}

fn alt_label(alt_text: &str, width: f32) -> AnyElement {
    if alt_text.is_empty() {
        return div().into_any_element();
    }
    let alt_para = RichParagraph {
        runs: vec![RichTextRun {
            text: alt_text.to_string(),
            size: 13.0,
            color: 0xFF64_748B,
            ..Default::default()
        }],
        text_align: RichTextAlign::Center,
        max_lines: 2,
    };
    div()
        .p(px(8.0))
        .child(rich_text_element(&alt_para, (width - 16.0).max(1.0), 32.0))
        .into_any_element()
}

fn render_bullet(x: f32, y: f32, width: f32, line_height: f32, kind: &BulletKind) -> AnyElement {
    match kind {
        BulletKind::Disc { depth, color, size } => {
            let dot_size = size.clamp(4.0, 10.0);
            let left = x + ((width - dot_size) * 0.5).max(0.0);
            let top = y + ((line_height - dot_size) * 0.5).max(0.0);
            let mut dot = div()
                .absolute()
                .left(px(left))
                .top(px(top))
                .w(px(dot_size))
                .h(px(dot_size));
            let c = hs_color(*color);
            dot = match depth % 3 {
                0 => dot.rounded_full().bg(c),
                1 => dot.rounded_full().border_1().border_color(c),
                _ => dot.bg(c),
            };
            dot.into_any_element()
        }
        BulletKind::Number {
            label,
            color,
            size,
            weight,
            family,
            line_height: lh,
        } => {
            let para = RichParagraph {
                runs: vec![RichTextRun {
                    text: label.clone(),
                    family: family.clone(),
                    size: *size,
                    weight: *weight,
                    color: *color,
                    line_height: *lh,
                    ..Default::default()
                }],
                text_align: RichTextAlign::Left,
                max_lines: 1,
            };
            div()
                .absolute()
                .left(px(x))
                .top(px(y))
                .w(px(width.max(1.0)))
                .h(px(line_height.max(1.0)))
                .child(rich_text_element(
                    &para,
                    width.max(1.0),
                    line_height.max(1.0),
                ))
                .into_any_element()
        }
        BulletKind::Checkbox {
            checked,
            checked_color,
            border_color,
            checkmark_color,
            size,
            radius,
        } => {
            let box_top = y + ((line_height - size) * 0.5).max(0.0);
            let mut cb = div()
                .absolute()
                .left(px(x))
                .top(px(box_top))
                .w(px(*size))
                .h(px(*size))
                .rounded(px(*radius))
                .flex()
                .items_center()
                .justify_center();
            if *checked {
                let mark = RichParagraph {
                    runs: vec![RichTextRun {
                        text: "✓".to_string(),
                        size: (size * 0.72).max(10.0),
                        weight: 700,
                        color: *checkmark_color,
                        line_height: *size,
                        ..Default::default()
                    }],
                    text_align: RichTextAlign::Center,
                    max_lines: 1,
                };
                cb = cb
                    .bg(hs_color(*checked_color))
                    .child(rich_text_element(&mark, *size, *size));
            } else {
                cb = cb.border(px(1.5)).border_color(hs_color(*border_color));
            }
            cb.into_any_element()
        }
    }
}
