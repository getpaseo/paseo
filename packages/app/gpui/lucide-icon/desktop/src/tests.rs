use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Arc;

use gpui::{
    AvailableSpace, Bounds, Context, IntoElement, ParentElement as _, Render, RenderImage, Styled as _,
    TestAppContext, Window, canvas, div, point, px, size,
};

use crate::icons::{icon_count, lookup_icon_body};
use crate::svg::{
    PassKind, argb_to_hsla, build_svg_document, cache_key, format_stroke_width,
    quantize_stroke_width, resolve_render_plan,
};
use crate::view::{LucideIconElement, paint_plan};

const WHITE: u32 = 0xffff_ffff;
const SURFACE0: u32 = 0xff11_1315;
const AMBER: u32 = 0xfff5_9e0b;
const MUTED: u32 = 0xff8a_9099;
const TRANSPARENT: u32 = 0x00ff_0000;

#[test]
fn icon_table_decompresses_all_lucide_icons() {
    assert!(
        icon_count() >= 1800,
        "expected >= 1800 Lucide icons, got {}",
        icon_count()
    );
    assert!(lookup_icon_body("circle-alert").is_some());
    assert!(lookup_icon_body("palette").is_some());
    assert!(lookup_icon_body("tag").is_some());
    assert!(lookup_icon_body("key-round").is_some());
    assert!(lookup_icon_body("square").is_some());
    assert!(lookup_icon_body("chevron-right").is_some());
    assert!(lookup_icon_body("settings").is_some());
    assert!(lookup_icon_body("").is_none());
    assert!(lookup_icon_body("definitely-not-a-lucide-icon").is_none());
}

#[test]
fn stroke_width_quantizes_and_formats_cleanly() {
    assert_eq!(quantize_stroke_width(1.5), 150);
    assert_eq!(format_stroke_width(150), "1.5");
    assert_eq!(quantize_stroke_width(2.0), 200);
    assert_eq!(format_stroke_width(200), "2");
    assert_eq!(quantize_stroke_width(2.5714285), 257);
    assert_eq!(format_stroke_width(257), "2.57");
    assert_eq!(quantize_stroke_width(f32::NAN), 200);
    assert_eq!(quantize_stroke_width(-1.0), 200);
}

#[test]
fn outline_icon_uses_single_pass_and_excludes_color_from_cache_key() {
    let plan_a = resolve_render_plan("settings", Some(WHITE), None, 1.5);
    let plan_b = resolve_render_plan("settings", Some(MUTED), None, 1.5);

    let pass_a = plan_a.pass1.as_ref().expect("outline icon has pass1");
    assert!(plan_a.pass2.is_none());
    let pass_b = plan_b.pass1.as_ref().expect("outline icon has pass1");
    assert!(plan_b.pass2.is_none());

    // Hover/theme color change must share the exact same atlas key and cached SVG bytes.
    assert_eq!(pass_a.svg.path.as_ref(), "lucide:settings:s:150");
    assert_eq!(pass_a.svg.path, pass_b.svg.path);
    assert!(Arc::ptr_eq(&pass_a.svg.bytes, &pass_b.svg.bytes));
    assert_ne!(pass_a.color, pass_b.color);

    let xml = std::str::from_utf8(&pass_a.svg.bytes).unwrap();
    assert!(xml.contains(r##"fill="none""##));
    assert!(xml.contains(r##"stroke="#000""##));
    assert!(xml.contains(r##"stroke-width="1.5""##));
    assert!(xml.contains(r##"color="#000""##));
}

#[test]
fn internal_current_color_icons_render_in_single_pass_for_outline_and_split_for_dual_color() {
    for slug in ["palette", "tag", "key-round"] {
        let body = lookup_icon_body(slug).expect("icon exists");
        assert!(
            body.contains(r#"fill="currentColor""#),
            "{slug} should contain fill=\"currentColor\""
        );

        let outline = resolve_render_plan(slug, Some(WHITE), None, 1.5);
        let p1 = outline.pass1.as_ref().expect("single pass");
        assert!(outline.pass2.is_none());
        let xml = std::str::from_utf8(&p1.svg.bytes).unwrap();
        assert!(xml.contains(r##"color="#000""##));
        assert!(xml.contains(r##"fill="currentColor""##));

        // Dual-color splits caller fill into pass 1 (suppressing internal currentColor dots)
        // and stroke + internal currentColor dots into pass 2.
        let dual = resolve_render_plan(slug, Some(SURFACE0), Some(AMBER), 1.5);
        let fill_pass = dual.pass1.as_ref().expect("fill pass");
        let stroke_pass = dual.pass2.as_ref().expect("stroke pass");
        let fill_xml = std::str::from_utf8(&fill_pass.svg.bytes).unwrap();
        assert!(!fill_xml.contains(r#"fill="currentColor""#));
        assert!(fill_xml.contains(r#"fill="none""#));
        assert!(fill_xml.contains(r#"stroke="none""#));
        let stroke_xml = std::str::from_utf8(&stroke_pass.svg.bytes).unwrap();
        assert!(stroke_xml.contains(r#"fill="currentColor""#));
    }
}

#[test]
fn monochrome_filled_icon_merges_into_single_pass() {
    let plan = resolve_render_plan("square", Some(WHITE), Some(WHITE), 2.5);
    let p1 = plan.pass1.as_ref().expect("merged single pass");
    assert!(plan.pass2.is_none());
    assert_eq!(p1.svg.path.as_ref(), "lucide:square:sf:250");
    let xml = std::str::from_utf8(&p1.svg.bytes).unwrap();
    assert!(xml.contains(r##"fill="#000""##));
    assert!(xml.contains(r##"stroke="#000""##));
    assert!(xml.contains(r##"stroke-width="2.5""##));
}

#[test]
fn dual_color_circle_alert_splits_fill_then_stroke_with_shared_stroke_key() {
    let dual = resolve_render_plan("circle-alert", Some(SURFACE0), Some(AMBER), 1.5);
    let fill_pass = dual.pass1.as_ref().expect("pass1 fill");
    let stroke_pass = dual.pass2.as_ref().expect("pass2 stroke");

    assert_eq!(fill_pass.svg.path.as_ref(), "lucide:circle-alert:f");
    assert_eq!(stroke_pass.svg.path.as_ref(), "lucide:circle-alert:s:150");
    assert_eq!(fill_pass.color, argb_to_hsla(AMBER));
    assert_eq!(stroke_pass.color, argb_to_hsla(SURFACE0));

    // Stroke pass shares the exact same SVG bytes as an outline-only CircleAlert!
    let outline = resolve_render_plan("circle-alert", Some(WHITE), None, 1.5);
    let outline_pass = outline.pass1.as_ref().expect("outline pass");
    assert!(Arc::ptr_eq(&stroke_pass.svg.bytes, &outline_pass.svg.bytes));
}

#[test]
fn transparent_fill_and_unknown_icons_handle_gracefully() {
    // Explicit transparent fill (alpha == 0) produces single stroke-only pass.
    let plan = resolve_render_plan("play", Some(WHITE), Some(TRANSPARENT), 1.5);
    assert!(plan.pass1.is_some());
    assert!(plan.pass2.is_none());
    assert_eq!(plan.pass1.as_ref().unwrap().svg.path.as_ref(), "lucide:play:s:150");

    // Both transparent -> empty plan.
    let empty = resolve_render_plan("play", Some(TRANSPARENT), Some(TRANSPARENT), 1.5);
    assert!(empty.is_empty());

    // Unknown icon -> empty plan (no panic).
    let unknown = resolve_render_plan("does-not-exist", Some(WHITE), Some(AMBER), 1.5);
    assert!(unknown.is_empty());
}

#[test]
fn cache_key_never_encodes_color_and_fill_ignores_stroke_width() {
    assert_eq!(cache_key("circle-alert", 150, PassKind::Fill), "lucide:circle-alert:f");
    assert_eq!(cache_key("circle-alert", 250, PassKind::Fill), "lucide:circle-alert:f");
    assert_eq!(cache_key("circle-alert", 150, PassKind::Stroke), "lucide:circle-alert:s:150");
    assert_eq!(
        cache_key("circle-alert", 150, PassKind::StrokeAndFill),
        "lucide:circle-alert:sf:150"
    );
    let xml = build_svg_document(r#"<circle cx="12" cy="12" r="10"/>"#, 150, PassKind::Stroke);
    assert!(xml.starts_with("<svg "));
    assert!(xml.ends_with("</svg>"));
}

struct TestIconHost {
    plan: crate::svg::RenderPlan,
}

impl Render for TestIconHost {
    fn render(&mut self, _window: &mut Window, _cx: &mut Context<Self>) -> impl IntoElement {
        div()
            .w(px(16.0))
            .h(px(16.0))
            .child(LucideIconElement {
                plan: self.plan.clone(),
            })
    }
}

fn opaque_pixel_count(image: &RenderImage) -> usize {
    image
        .as_bytes(0)
        .expect("rendered frame 0 exists")
        .chunks_exact(4)
        .filter(|px| px[3] > 0)
        .count()
}

fn pixel_alpha_at(image: &RenderImage, viewbox_x: f32, viewbox_y: f32) -> u8 {
    let size = image.size(0);
    let w = size.width.0 as u32;
    let h = size.height.0 as u32;
    let x = ((viewbox_x / 24.0) * w as f32).round().clamp(0.0, (w - 1) as f32) as usize;
    let y = ((viewbox_y / 24.0) * h as f32).round().clamp(0.0, (h - 1) as f32) as usize;
    let bytes = image.as_bytes(0).expect("rendered frame 0 exists");
    bytes[(y * w as usize + x) * 4 + 3]
}

#[gpui::test]
fn paints_single_and_dual_pass_lucide_icons_with_verified_raster_output(cx: &mut TestAppContext) {
    let dual_plan = resolve_render_plan("circle-alert", Some(SURFACE0), Some(AMBER), 1.5);
    let palette_plan = resolve_render_plan("palette", Some(WHITE), None, 1.5);
    let dual_palette_plan = resolve_render_plan("palette", Some(SURFACE0), Some(AMBER), 1.5);
    let square_plan = resolve_render_plan("square", Some(WHITE), Some(WHITE), 2.5);
    let empty_plan = resolve_render_plan("does-not-exist", Some(WHITE), None, 1.5);

    // 1. Verify actual SVG mask rasterization through GPUI's SvgRenderer (same usvg/resvg engine
    //    used by Window::paint_svg).
    cx.read(|app| {
        let renderer = app.svg_renderer();

        let fill_img = renderer
            .render_single_frame(&dual_plan.pass1.as_ref().unwrap().svg.bytes, 2.0)
            .expect("circle-alert fill pass rasterizes");
        let stroke_img = renderer
            .render_single_frame(&dual_plan.pass2.as_ref().unwrap().svg.bytes, 2.0)
            .expect("circle-alert stroke pass rasterizes");
        assert!(
            opaque_pixel_count(&fill_img) > opaque_pixel_count(&stroke_img),
            "solid circle fill mask should cover more pixels than hollow stroke mask"
        );
        assert!(
            opaque_pixel_count(&stroke_img) > 50,
            "circle-alert stroke mask should paint visible ring and exclamation pixels"
        );
        // Interior off-center inside circle is solid in fill pass, transparent in stroke pass.
        assert_eq!(pixel_alpha_at(&fill_img, 8.0, 12.0), 255);
        assert_eq!(pixel_alpha_at(&stroke_img, 8.0, 12.0), 0);
        // Exterior corner is transparent in both passes.
        assert_eq!(pixel_alpha_at(&fill_img, 0.5, 0.5), 0);
        assert_eq!(pixel_alpha_at(&stroke_img, 0.5, 0.5), 0);

        // Palette internal `fill="currentColor"` dot at (13.5, 6.5) is opaque in stroke pass
        // and suppressed from dual-color fill pass.
        let palette_outline = renderer
            .render_single_frame(&palette_plan.pass1.as_ref().unwrap().svg.bytes, 2.0)
            .expect("palette outline rasterizes");
        let palette_dual_fill = renderer
            .render_single_frame(&dual_palette_plan.pass1.as_ref().unwrap().svg.bytes, 2.0)
            .expect("palette dual-color fill rasterizes");
        assert_eq!(pixel_alpha_at(&palette_outline, 13.5, 6.5), 255);
        assert!(opaque_pixel_count(&palette_dual_fill) > opaque_pixel_count(&palette_outline));

        let square_img = renderer
            .render_single_frame(&square_plan.pass1.as_ref().unwrap().svg.bytes, 2.0)
            .expect("monochrome filled square rasterizes");
        assert_eq!(pixel_alpha_at(&square_img, 12.0, 12.0), 255);
    });

    // 2. Verify LucideIconElement layout and real Window::paint_svg pass execution with zero errors.
    let (_, visual_cx) = cx.add_window_view(|_, _| TestIconHost {
        plan: dual_plan.clone(),
    });
    let painted_counts: Rc<RefCell<Vec<usize>>> = Rc::new(RefCell::new(Vec::new()));
    let counts_ref = painted_counts.clone();
    let dual_for_paint = dual_plan.clone();
    let palette_for_paint = palette_plan.clone();
    let empty_for_paint = empty_plan.clone();

    visual_cx.draw(
        point(px(0.0), px(0.0)),
        size(AvailableSpace::Definite(px(16.0)), AvailableSpace::Definite(px(16.0))),
        move |_window, _cx| {
            let counts = counts_ref.clone();
            let dual = dual_for_paint.clone();
            let palette = palette_for_paint.clone();
            let empty = empty_for_paint.clone();
            canvas(
                move |_bounds, _window, _cx| (),
                move |bounds, (), window, cx| {
                    assert_eq!(bounds.size.width, px(16.0));
                    assert_eq!(bounds.size.height, px(16.0));
                    counts.borrow_mut().push(
                        paint_plan(&dual, bounds, window, cx).expect("dual-color paint_svg succeeds"),
                    );
                    counts.borrow_mut().push(
                        paint_plan(&palette, bounds, window, cx).expect("outline paint_svg succeeds"),
                    );
                    counts.borrow_mut().push(
                        paint_plan(&empty, bounds, window, cx).expect("empty plan succeeds"),
                    );
                    counts.borrow_mut().push(
                        paint_plan(&dual, Bounds::new(bounds.origin, size(px(0.0), px(0.0))), window, cx)
                            .expect("zero-size bounds no-op succeeds"),
                    );
                },
            )
            .w(px(16.0))
            .h(px(16.0))
        },
    );

    assert_eq!(*painted_counts.borrow(), vec![2, 1, 0, 0]);
}
