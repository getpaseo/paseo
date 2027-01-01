use crate::interaction::{link_hover_payload, release_scroll, HoveredLink, InteractionState};
use crate::layout::{
    BulletKind, ImageAtom, InteractiveLinkRect, LaidOutDocument, LaidOutItem, LinkSpan,
};
use crate::model::{hs_color, FindMatchStyle};
use crate::selection::{BlockSource, Highlights};
use gpui::{
    canvas, div, px, AnyElement, App, Bounds, CursorStyle, DispatchPhase, Element, ElementId,
    GlobalElementId, HitboxBehavior, InspectorElementId, InteractiveElement, IntoElement, LayoutId,
    MouseExitEvent, MouseMoveEvent, ParentElement, Pixels, StatefulInteractiveElement, Style,
    Styled, StyledImage, Window,
};
use react_native_gpui::extensions::store_handle;
use react_native_gpui::host_component::{
    rich_text_element, RichParagraph, RichTextAlign, RichTextRun,
};
use std::borrow::Cow;
use std::ops::Range;

/// The highlight of a selection the app did not give a color for.
const DEFAULT_SELECTION_COLOR: u32 = 0x663B_82F6;

/// `paragraph` with `style` applied to the text in `ranges`, which are ascending
/// and do not overlap. Only how text is painted may change, never its metrics.
fn restyled<'a>(
    paragraph: Cow<'a, RichParagraph>,
    ranges: &[Range<usize>],
    style: impl Fn(&mut RichTextRun),
) -> Cow<'a, RichParagraph> {
    if ranges.is_empty() {
        return paragraph;
    }
    let mut runs = Vec::with_capacity(paragraph.runs.len() + ranges.len() * 2);
    let mut cursor = 0usize;
    for run in &paragraph.runs {
        let run_start = cursor;
        let run_end = cursor + run.text.len();
        cursor = run_end;

        let slice = |from: usize, to: usize| {
            let mut part = run.clone();
            part.text = run.text[from - run_start..to - run_start].to_string();
            part
        };
        let mut pos = run_start;
        for range in ranges {
            let (start, end) = (range.start.max(pos), range.end.min(run_end));
            if start >= end {
                continue;
            }
            if pos < start {
                runs.push(slice(pos, start));
            }
            let mut hit = slice(start, end);
            style(&mut hit);
            runs.push(hit);
            pos = end;
        }
        if pos < run_end {
            runs.push(slice(pos, run_end));
        }
    }

    Cow::Owned(RichParagraph {
        runs,
        text_align: paragraph.text_align,
        max_lines: paragraph.max_lines,
    })
}

/// Paints the active find match as part of the text itself, so it replaces an
/// inline code chip's background and ends where each line's glyphs do.
fn paint_match<'a>(
    paragraph: Cow<'a, RichParagraph>,
    ranges: &[Range<usize>],
    style: FindMatchStyle,
) -> Cow<'a, RichParagraph> {
    restyled(paragraph, ranges, |run| {
        run.background_color = style.background_color;
        run.color = style.color;
    })
}

pub(crate) fn subtract_ranges(base: Range<usize>, excluded: &[Range<usize>]) -> Vec<Range<usize>> {
    let mut parts = vec![base];
    for ex in excluded {
        let mut next = Vec::with_capacity(parts.len());
        for part in parts {
            if ex.end <= part.start || ex.start >= part.end {
                next.push(part);
                continue;
            }
            if part.start < ex.start {
                next.push(part.start..ex.start);
            }
            if ex.end < part.end {
                next.push(ex.end..part.end);
            }
        }
        parts = next;
    }
    parts
}

pub fn apply_hover_underline<'a>(
    paragraph: &'a RichParagraph,
    links: &[LinkSpan],
    image_atoms: &[ImageAtom],
    hovered_link_id: Option<usize>,
) -> Cow<'a, RichParagraph> {
    let Some(link_id) = hovered_link_id else {
        return Cow::Borrowed(paragraph);
    };
    let excluded: Vec<Range<usize>> = image_atoms
        .iter()
        .map(|atom| atom.byte_range.clone())
        .collect();
    let mut underline_ranges: Vec<Range<usize>> = Vec::new();
    for link in links {
        if link.info.id == link_id && link.byte_range.start < link.byte_range.end {
            underline_ranges.extend(subtract_ranges(link.byte_range.clone(), &excluded));
        }
    }
    underline_ranges.sort_by_key(|range| range.start);
    restyled(Cow::Borrowed(paragraph), &underline_ranges, |run| {
        run.underline = true
    })
}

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
    let hovered_link_id = interaction.hovered_link_id(node_tag, doc.content_hash);
    let mut next_hotspot_id = 0usize;
    let mut root = div()
        .relative()
        .w(px(doc.width.max(0.0)))
        .h(px(doc.height.max(0.0)));

    for (idx, item) in doc.items.iter().enumerate() {
        let element = match item {
            LaidOutItem::Paragraph(para) => {
                let paragraph = paint_match(
                    apply_hover_underline(
                        &para.paragraph,
                        &para.links,
                        &para.image_atoms,
                        hovered_link_id,
                    ),
                    &highlights.match_ranges(BlockSource::Paragraph(idx)),
                    doc.find_match,
                );
                div()
                    .absolute()
                    .left(px(para.x))
                    .top(px(para.y))
                    .w(px(para.width.max(0.0)))
                    .h(px(para.height.max(0.0)))
                    .child(selectable_text(
                        &paragraph,
                        para.width.max(0.0),
                        para.height.max(0.0),
                        highlights.rects(BlockSource::Paragraph(idx)),
                        selection_color,
                    ))
                    .into_any_element()
            }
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
                                family: cb.header_font_family.clone(),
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
                let code = paint_match(
                    Cow::Borrowed(&cb.paragraph),
                    &highlights.match_ranges(BlockSource::Code(idx)),
                    doc.find_match,
                );
                let code_canvas = selectable_text(
                    &code,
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
                    let source = BlockSource::TableCell {
                        item: idx,
                        cell: cell_idx,
                    };
                    let paragraph = paint_match(
                        apply_hover_underline(&cell.paragraph, &cell.links, &[], hovered_link_id),
                        &highlights.match_ranges(source),
                        doc.find_match,
                    );
                    cell_div = cell_div.child(selectable_text(
                        &paragraph,
                        text_w,
                        text_h,
                        highlights.rects(source),
                        selection_color,
                    ));
                    content = content.child(cell_div);
                }
                for link in &table.links {
                    let hotspot_id = next_hotspot_id;
                    next_hotspot_id += 1;
                    content = content.child(link_hotspot(
                        link,
                        link.x - table.x,
                        link.y - table.y,
                        node_tag,
                        doc.content_hash,
                        hotspot_id,
                        interaction,
                    ));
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
                object_fit,
                source,
                ..
            } => {
                let mut frame = div()
                    .absolute()
                    .left(px(*x))
                    .top(px(*y))
                    .w(px(width.max(0.0)))
                    .h(px(height.max(0.0)))
                    .overflow_hidden();
                if *border_radius > 0.0 {
                    frame = frame.rounded(px(*border_radius)).overflow_clips_corners();
                }
                match source {
                    Some(source) => {
                        let alt = alt_text.clone();
                        let (w, h) = (width.max(0.0), height.max(0.0));
                        frame = frame.child(
                            source
                                .picture_with_fit(*object_fit)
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

    // Add hoverable cursor hotspots over link rects and pointer cursor hotspots
    // over interactive images so hovering shows a pointer cursor instead of the
    // selectable I-beam.
    for link in &doc.links {
        let hotspot_id = next_hotspot_id;
        next_hotspot_id += 1;
        root = root.child(link_hotspot(
            link,
            link.x,
            link.y,
            node_tag,
            doc.content_hash,
            hotspot_id,
            interaction,
        ));
    }
    if doc.image_press_enabled {
        for image in &doc.images {
            root = root.child(pointer_hotspot(image.x, image.y, image.width, image.height));
        }
    }

    root.into_any_element()
}

fn emit_link_hover(node_tag: i32, link: Option<&HoveredLink>, window: &mut Window, cx: &mut App) {
    window.refresh();
    if let Some(store) = store_handle(cx) {
        store.dispatch_event(node_tag, "topLinkHover", &link_hover_payload(link), cx);
    }
}

fn is_hitbox_hovered(hitbox_id: gpui::HitboxId, window: &Window, cx: &App) -> bool {
    !cx.has_active_drag() && hitbox_id.is_hovered(window)
}

fn schedule_leave_if_hovered(
    interaction: &InteractionState,
    node_tag: i32,
    hotspot_id: usize,
    hitbox_id: gpui::HitboxId,
    window: &Window,
    cx: &mut App,
) {
    if !interaction.is_hovered_hotspot(node_tag, hotspot_id) {
        return;
    }
    let interaction = interaction.clone();
    window.defer(cx, move |window, cx| {
        // Re-check against the latest hit test so a rapid move back onto this link
        // (or a frame drawn while hover is frozen during scrolling) does not emit a
        // stale leave event.
        if is_hitbox_hovered(hitbox_id, window, cx) {
            return;
        }
        if interaction
            .clear_hovered_hotspot(node_tag, hotspot_id)
            .is_some()
        {
            emit_link_hover(node_tag, None, window, cx);
        }
    });
}

fn link_hotspot(
    link: &InteractiveLinkRect,
    left: f32,
    top: f32,
    node_tag: i32,
    content_hash: u64,
    hotspot_id: usize,
    interaction: &InteractionState,
) -> AnyElement {
    let width = link.width.max(1.0);
    let height = link.height.max(1.0);
    let interaction = interaction.clone();
    let info = link.info.clone();

    canvas(
        |bounds, window, _| window.insert_hitbox(bounds, HitboxBehavior::Normal),
        move |bounds, hitbox, window, cx| {
            window.set_cursor_style(CursorStyle::PointingHand, &hitbox);
            let hitbox_id = hitbox.id;

            // If this link moved, clipped, or lost hover without a MouseMove (e.g.
            // scroll, resize, or keyboard input), verify against the newly committed
            // hit test once the frame finishes.
            schedule_leave_if_hovered(&interaction, node_tag, hotspot_id, hitbox_id, window, cx);

            // Listen in Capture phase so later siblings painted after EnrichedMarkdown
            // that stop Bubble propagation on MouseMoveEvent (such as rn-gpui's
            // node_view mouse_move handler) cannot swallow link hover leave events.
            window.on_mouse_event({
                let interaction = interaction.clone();
                let info = info.clone();
                move |_: &MouseMoveEvent, phase, window, cx| {
                    if phase != DispatchPhase::Capture {
                        return;
                    }
                    if is_hitbox_hovered(hitbox_id, window, cx) {
                        let next = HoveredLink {
                            content_hash,
                            info: info.clone(),
                            x: f32::from(bounds.origin.x),
                            y: f32::from(bounds.origin.y),
                            width: f32::from(bounds.size.width),
                            height: f32::from(bounds.size.height),
                        };
                        if interaction.set_hovered_link(node_tag, hotspot_id, next.clone()) {
                            emit_link_hover(node_tag, Some(&next), window, cx);
                        }
                    } else {
                        schedule_leave_if_hovered(
                            &interaction,
                            node_tag,
                            hotspot_id,
                            hitbox_id,
                            window,
                            cx,
                        );
                    }
                }
            });

            window.on_mouse_event(move |_: &MouseExitEvent, phase, window, cx| {
                if phase == DispatchPhase::Capture
                    && interaction
                        .clear_hovered_hotspot(node_tag, hotspot_id)
                        .is_some()
                {
                    emit_link_hover(node_tag, None, window, cx);
                }
            });
        },
    )
    .absolute()
    .left(px(left))
    .top(px(top))
    .w(px(width))
    .h(px(height))
    .into_any_element()
}

fn pointer_hotspot(x: f32, y: f32, width: f32, height: f32) -> AnyElement {
    div()
        .absolute()
        .left(px(x))
        .top(px(y))
        .w(px(width.max(1.0)))
        .h(px(height.max(1.0)))
        .cursor(CursorStyle::PointingHand)
        .into_any_element()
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::layout::{ImageAtom, LinkInfo, LinkSpan};
    use std::borrow::Cow;
    use std::sync::Arc;

    #[test]
    fn hover_underline_marks_only_hovered_link_span_and_skips_adjacent_and_inline_images() {
        // Text: "αβ\u{a0}γ" — adjacent link 1 ("α"), link 2 ("β\u{a0}γ") with an inline image atom on "\u{a0}".
        let text = "αβ\u{a0}γ".to_string();
        let alpha_end = "α".len();
        let beta_end = "αβ".len();
        let img_end = "αβ\u{a0}".len();
        let paragraph = RichParagraph {
            runs: vec![RichTextRun {
                text: text.clone(),
                color: 0xFF25_63EB,
                underline: false,
                ..Default::default()
            }],
            text_align: RichTextAlign::Left,
            max_lines: 0,
        };
        let links = vec![
            LinkSpan {
                byte_range: 0..alpha_end,
                info: Arc::new(LinkInfo {
                    id: 1,
                    url: "https://example.com".to_string(),
                    source_type: "markdown".to_string(),
                    title: None,
                    text: "α".to_string(),
                }),
            },
            LinkSpan {
                byte_range: alpha_end..text.len(),
                info: Arc::new(LinkInfo {
                    id: 2,
                    url: "https://example.com".to_string(),
                    source_type: "markdown".to_string(),
                    title: None,
                    text: "β\u{a0}γ".to_string(),
                }),
            },
        ];
        let image_atoms = vec![ImageAtom {
            byte_range: beta_end..img_end,
            label: "icon".to_string(),
        }];

        // No hovered link borrows the original paragraph without allocating.
        assert!(matches!(
            apply_hover_underline(&paragraph, &links, &image_atoms, None),
            Cow::Borrowed(_)
        ));
        assert!(matches!(
            apply_hover_underline(&paragraph, &links, &image_atoms, Some(99)),
            Cow::Borrowed(_)
        ));

        // Hovering link 1 underlines only "α", leaving adjacent link 2 untouched.
        let first = apply_hover_underline(&paragraph, &links, &image_atoms, Some(1));
        assert_eq!(
            first
                .runs
                .iter()
                .map(|r| (r.text.as_str(), r.underline))
                .collect::<Vec<_>>(),
            vec![("α", true), ("β\u{a0}γ", false)]
        );

        // Hovering link 2 underlines "β" and "γ", skipping the inline image placeholder.
        let second = apply_hover_underline(&paragraph, &links, &image_atoms, Some(2));
        assert_eq!(
            second
                .runs
                .iter()
                .map(|r| (r.text.as_str(), r.underline))
                .collect::<Vec<_>>(),
            vec![("α", false), ("β", true), ("\u{a0}", false), ("γ", true)]
        );
    }
}

#[cfg(test)]
mod find_match_tests {
    use super::*;
    use crate::find::FindMatch;
    use crate::layout::layout_document;
    use crate::model::MarkdownSnapshot;
    use crate::selection::tests::text;
    use serde_json::{json, Value};

    /// `say `, a chip reading `needle here`, and ` after`, with `range` found.
    const FILL: u32 = 0xFFC0_9664;
    const INK: u32 = 0xFF18_1B1A;

    fn painted(range: Range<usize>) -> (RichParagraph, RichParagraph) {
        painted_with(range, json!({ "backgroundColor": FILL, "color": INK }))
    }

    fn painted_with(range: Range<usize>, find_match: Value) -> (RichParagraph, RichParagraph) {
        let snapshot: MarkdownSnapshot = serde_json::from_value(json!({
            "ast": { "type": "Document", "children": [{ "type": "Paragraph", "children": [
                text("say "),
                { "type": "Code", "content": "needle here" },
                text(" after"),
            ] }] },
            "style": {
                "code": { "backgroundColor": 0xFF22_2222u32 },
                "findMatch": find_match,
            },
        }))
        .expect("snapshot");
        let doc = layout_document(&snapshot, Some(600.0));
        let LaidOutItem::Paragraph(laid_out) = &doc.items[0] else {
            panic!("a paragraph");
        };
        let source = BlockSource::Paragraph(0);
        let highlights = Highlights::default().with_match(FindMatch { source, range });
        let painted = paint_match(
            Cow::Borrowed(&laid_out.paragraph),
            &highlights.match_ranges(source),
            doc.find_match,
        );
        (laid_out.paragraph.clone(), painted.into_owned())
    }

    fn text_where(paragraph: &RichParagraph, color: u32) -> String {
        let marked = paragraph.runs.iter();
        let marked = marked.filter(|run| run.background_color == color);
        marked.map(|run| run.text.as_str()).collect()
    }

    fn whole(paragraph: &RichParagraph) -> String {
        paragraph.runs.iter().map(|run| run.text.as_str()).collect()
    }

    #[test]
    fn the_match_replaces_the_inline_code_chip_behind_it() {
        // From the prose into the middle of the chip.
        let (plain, painted) = painted(0..10);
        let chip = plain.runs.iter().find(|run| run.background_color != 0);
        let chip = chip.expect("a chip").background_color;

        assert_eq!(text_where(&painted, FILL), "say needle");
        assert_eq!(text_where(&painted, chip), " here");
        assert!(painted
            .runs
            .iter()
            .filter(|run| run.background_color == FILL)
            .all(|run| run.color == INK));
    }

    #[test]
    fn the_app_can_choose_the_match_colors() {
        let (background, color) = (0xFF7C_3AEDu32, 0xFFFF_FFFFu32);
        let (_, painted) = painted_with(
            0..10,
            json!({ "backgroundColor": background, "color": color }),
        );

        assert_eq!(text_where(&painted, background), "say needle");
        assert!(painted
            .runs
            .iter()
            .filter(|run| run.background_color == background)
            .all(|run| run.color == color));
    }

    #[test]
    fn a_transparent_fill_stays_transparent() {
        let color = 0xFFDC_2626u32;
        let (_, painted) = painted_with(4..10, json!({ "backgroundColor": 0, "color": color }));

        let found = painted.runs.iter().find(|run| run.text == "needle");
        let found = found.expect("the match");
        assert_eq!((found.background_color, found.color), (0, color));
    }

    #[test]
    fn painting_the_match_leaves_the_text_as_it_was_shaped() {
        let (plain, painted) = painted(2..13);
        let metrics = |paragraph: &RichParagraph| {
            let runs = paragraph.runs.iter();
            runs.flat_map(|run| {
                let shape = (run.family.clone(), run.size.to_bits(), run.weight);
                run.text.chars().map(move |c| (c, shape.clone()))
            })
            .collect::<Vec<_>>()
        };

        assert_eq!(whole(&painted), whole(&plain));
        assert_eq!(metrics(&painted), metrics(&plain));
    }
}
