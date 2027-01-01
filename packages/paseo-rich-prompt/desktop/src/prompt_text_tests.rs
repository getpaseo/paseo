//! Pure unit and headless `#[gpui::test]` suite for `PaseoPromptTextView`.

use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Arc;

use gpui::{IntoElement, ParentElement as _, Render, Styled as _, TestAppContext, VisualTestContext, Window, div, px};
use react_native_gpui::extensions::input::{ButtonSet, CursorStyle, EditCommand};
use react_native_gpui::extensions::{ComponentNode, ComponentRenderer};

use crate::core::{
    MAX_PILL_WIDTH, PILL_GAP, PILL_ICON_SIZE, PILL_PADDING_X, byte_to_utf16, clamp_pill_max_width,
    resolve_tokens_json,
};
use crate::prompt_text::{
    GpuiTextSystemMeasurer, PromptTextElement, PromptTextRegistry, PromptTextRenderer,
    PromptTextStyle, build_pill_content,
};
use crate::text_core::{
    HighlightSpan, LaidOutRun, PromptSegment, RunHighlight, SelectionState, TextMeasurer,
    build_segments, expand_highlights_to_pills, layout_prompt_text, pill_match_highlight,
    resolve_highlights_json, text_run_highlights,
};

/// Fixed-width character grid measurer (each char = 10px) for deterministic pure tests.
struct FixedGrid(f32);

impl TextMeasurer for FixedGrid {
    fn measure_advance(&self, text: &str) -> f32 {
        text.chars().count() as f32 * self.0
    }

    fn closest_byte_index(&self, text: &str, x: f32) -> usize {
        if x <= 0.0 || text.is_empty() {
            return 0;
        }
        let target = (x / self.0).round() as usize;
        text.char_indices()
            .nth(target)
            .map_or(text.len(), |(idx, _)| idx)
    }

    fn x_for_byte_index(&self, text: &str, byte_offset: usize) -> f32 {
        text[..byte_offset.min(text.len())].chars().count() as f32 * self.0
    }
}

fn tokens_json_for(source: &str, items: &[(&str, &str, &str, &str, Option<&str>)]) -> String {
    let mut cursor = 0usize;
    let mut specs = Vec::new();
    for &(id, kind, label, needle, title) in items {
        let rel = source[cursor..]
            .find(needle)
            .unwrap_or_else(|| panic!("needle {needle:?} not found in {source:?} from {cursor}"));
        let byte_start = cursor + rel;
        let byte_end = byte_start + needle.len();
        cursor = byte_end;
        let mut obj = serde_json::json!({
            "id": id,
            "kind": kind,
            "label": label,
            "text": needle,
            "startUtf16": byte_to_utf16(source, byte_start),
            "endUtf16": byte_to_utf16(source, byte_end),
        });
        if let Some(t) = title {
            obj["title"] = serde_json::Value::String(t.to_string());
        }
        specs.push(obj);
    }
    serde_json::Value::Array(specs).to_string()
}

fn pill_center(doc: &crate::text_core::LaidOutPrompt, token_index: usize) -> (f32, f32) {
    for line in &doc.lines {
        for run in &line.runs {
            if let LaidOutRun::Pill {
                token_index: idx,
                x,
                width,
                ..
            } = run
            {
                if *idx == token_index {
                    return (x + width * 0.5, line.y + line.height * 0.5);
                }
            }
        }
    }
    panic!("pill {token_index} not found in laid out prompt");
}

fn pill_bounds(doc: &crate::text_core::LaidOutPrompt, token_index: usize) -> (f32, f32, f32, f32) {
    for line in &doc.lines {
        for run in &line.runs {
            if let LaidOutRun::Pill {
                token_index: idx,
                x,
                width,
                ..
            } = run
            {
                if *idx == token_index {
                    return (*x, line.y, *width, line.height);
                }
            }
        }
    }
    panic!("pill {token_index} not found in laid out prompt");
}

// ---------- Pure unit tests ----------

#[test]
fn literal_markdown_tokens_are_preserved_verbatim() {
    let source = "Check *markdown* _tokens_ and #heading in @\"dir/file.ts\"";
    let tokens = resolve_tokens_json(
        source,
        &tokens_json_for(
            source,
            &[(
                "dir/file.ts",
                "file",
                "file.ts",
                "@\"dir/file.ts\"",
                Some("dir/file.ts"),
            )],
        ),
    );
    let segments = build_segments(source, &tokens);
    let mut reconstructed = String::new();
    for seg in &segments {
        match seg {
            PromptSegment::Text { range } | PromptSegment::Pill { range, .. } => {
                reconstructed.push_str(&source[range.clone()]);
            }
        }
    }
    assert_eq!(reconstructed, source);
    assert!(matches!(
        &segments[0],
        PromptSegment::Text { range } if &source[range.clone()] == "Check *markdown* _tokens_ and #heading in "
    ));
    assert!(matches!(
        &segments[1],
        PromptSegment::Pill { token_index: 0, .. }
    ));
    assert_eq!(tokens[0].display_title(), "dir/file.ts");
}

#[test]
fn display_title_prefers_explicit_title_and_unwraps_file_mentions() {
    let source = "@\"packages/app/foo.ts\" /plan";
    let tokens = resolve_tokens_json(
        source,
        &tokens_json_for(
            source,
            &[
                ("packages/app/foo.ts", "file", "foo.ts", "@\"packages/app/foo.ts\"", None),
                ("plan", "command", "/plan", "/plan", None),
            ],
        ),
    );
    assert_eq!(tokens[0].display_title(), "packages/app/foo.ts");
    assert_eq!(tokens[1].display_title(), "/plan");

    let with_title = resolve_tokens_json(
        source,
        &tokens_json_for(
            source,
            &[(
                "packages/app/foo.ts",
                "file",
                "foo.ts",
                "@\"packages/app/foo.ts\"",
                Some("custom/full/path.ts"),
            )],
        ),
    );
    assert_eq!(with_title[0].display_title(), "custom/full/path.ts");
}

#[test]
fn layout_preserves_exact_line_height_for_single_multiline_and_wrapped_prompts() {
    let grid = FixedGrid(10.0);
    let lh = 20.0;

    // Empty source has zero height.
    let empty = layout_prompt_text("", &[], Vec::new(), lh, Some(300.0), &grid);
    assert_eq!(empty.height, 0.0);
    assert!(empty.lines.is_empty());

    // Single line with all 3 pill kinds has exact height == 1 * line_height.
    let single = "/plan @\"src/app.ts\" /gpui";
    let single_tokens = resolve_tokens_json(
        single,
        &tokens_json_for(
            single,
            &[
                ("plan", "command", "/plan", "/plan", None),
                ("src/app.ts", "file", "app.ts", "@\"src/app.ts\"", Some("src/app.ts")),
                ("gpui", "skill", "/gpui", "/gpui", None),
            ],
        ),
    );
    let laid_single = layout_prompt_text(single, &single_tokens, Vec::new(), lh, Some(600.0), &grid);
    assert_eq!(laid_single.lines.len(), 1);
    assert_eq!(laid_single.height, lh);
    assert_eq!(laid_single.lines[0].height, lh);

    // Trailing newline adds an extra empty line.
    let trailing = "one\ntwo\n";
    let laid_trailing = layout_prompt_text(trailing, &[], Vec::new(), lh, Some(400.0), &grid);
    assert_eq!(laid_trailing.lines.len(), 3);
    assert_eq!(laid_trailing.height, 3.0 * lh);

    // Long file basename pill is clamped to MAX_PILL_WIDTH.
    let long_pill_source = "@\"packages/very-long-directory/this-is-an-extremely-long-component-filename-for-truncation.tsx\"";
    let long_tokens = resolve_tokens_json(
        long_pill_source,
        &tokens_json_for(
            long_pill_source,
            &[(
                "long",
                "file",
                "this-is-an-extremely-long-component-filename-for-truncation.tsx",
                long_pill_source,
                Some("packages/very-long-directory/this-is-an-extremely-long-component-filename-for-truncation.tsx"),
            )],
        ),
    );
    let laid_long =
        layout_prompt_text(long_pill_source, &long_tokens, Vec::new(), lh, Some(500.0), &grid);
    let expected_unclamped = PILL_PADDING_X * 2.0
        + PILL_ICON_SIZE
        + PILL_GAP
        + grid.measure_advance(&long_tokens[0].label);
    assert!(expected_unclamped > MAX_PILL_WIDTH);
    let (_, _, pill_w, _) = pill_bounds(&laid_long, 0);
    assert_eq!(pill_w, MAX_PILL_WIDTH);
    assert_eq!(laid_long.height, lh);

    // Soft-wrapped prompt wraps cleanly across multiple lines without inflating row height.
    let wrapped = "alpha beta gamma @\"dir/file.ts\" delta epsilon zeta";
    let wrapped_tokens = resolve_tokens_json(
        wrapped,
        &tokens_json_for(
            wrapped,
            &[("dir/file.ts", "file", "file.ts", "@\"dir/file.ts\"", None)],
        ),
    );
    let laid_wrapped =
        layout_prompt_text(wrapped, &wrapped_tokens, Vec::new(), lh, Some(180.0), &grid);
    assert!(laid_wrapped.lines.len() >= 3);
    assert_eq!(laid_wrapped.height, laid_wrapped.lines.len() as f32 * lh);
    for (idx, line) in laid_wrapped.lines.iter().enumerate() {
        assert_eq!(line.y, idx as f32 * lh);
        assert_eq!(line.height, lh);
    }
}

#[test]
fn chat_find_expands_hidden_directory_match_to_entire_pill_and_distinguishes_active() {
    let source = "Open @\"packages/app/src/secret/editor.ts\" and /gpui";
    let tokens = resolve_tokens_json(
        source,
        &tokens_json_for(
            source,
            &[
                (
                    "packages/app/src/secret/editor.ts",
                    "file",
                    "editor.ts",
                    "@\"packages/app/src/secret/editor.ts\"",
                    Some("packages/app/src/secret/editor.ts"),
                ),
                ("gpui", "skill", "/gpui", "/gpui", None),
            ],
        ),
    );
    // Match "secret" inside the hidden directory prefix of the abbreviated file pill.
    let secret_start = source.find("secret").expect("secret in source");
    let secret_end = secret_start + "secret".len();
    let gpui_start = source.find("/gpui").expect("/gpui in source");
    let gpui_end = gpui_start + "/gpui".len();

    let json = serde_json::json!([
        {
            "startUtf16": byte_to_utf16(source, secret_start),
            "endUtf16": byte_to_utf16(source, secret_end),
        },
        {
            "startUtf16": byte_to_utf16(source, gpui_start),
            "endUtf16": byte_to_utf16(source, gpui_end),
        },
    ])
    .to_string();

    // Index 0 active -> file pill is ActiveMatch (expanded to full pill), /gpui is Match.
    let highlights = resolve_highlights_json(source, &tokens, &json, 0);
    assert_eq!(highlights.len(), 2);
    assert_eq!(highlights[0].range, tokens[0].range);
    assert!(highlights[0].active);
    assert_eq!(highlights[1].range, tokens[1].range);
    assert!(!highlights[1].active);

    let grid = FixedGrid(10.0);
    let doc = layout_prompt_text(source, &tokens, highlights, 20.0, Some(800.0), &grid);
    assert_eq!(pill_match_highlight(&doc, 0), RunHighlight::ActiveMatch);
    assert_eq!(pill_match_highlight(&doc, 1), RunHighlight::Match);

    // When both inactive and active overlap the same pill, ActiveMatch wins.
    let overlapping = expand_highlights_to_pills(
        source.len(),
        &tokens,
        &[
            HighlightSpan {
                range: secret_start..secret_end,
                active: false,
            },
            HighlightSpan {
                range: (secret_start + 1)..(secret_end + 1),
                active: true,
            },
        ],
    );
    let doc_overlap = layout_prompt_text(source, &tokens, overlapping, 20.0, Some(800.0), &grid);
    assert_eq!(pill_match_highlight(&doc_overlap, 0), RunHighlight::ActiveMatch);

    // Text run highlight slice distinguishes active vs inactive matches.
    let plain = "foo bar foo";
    let slices = text_run_highlights(
        plain,
        &(0..plain.len()),
        &[
            HighlightSpan {
                range: 0..3,
                active: false,
            },
            HighlightSpan {
                range: 8..11,
                active: true,
            },
        ],
        None,
        &grid,
    );
    assert_eq!(slices.len(), 2);
    assert_eq!(slices[0].kind, RunHighlight::Match);
    assert_eq!(slices[0].x, 0.0);
    assert_eq!(slices[0].width, 30.0);
    assert_eq!(slices[1].kind, RunHighlight::ActiveMatch);
    assert_eq!(slices[1].x, 80.0);
    assert_eq!(slices[1].width, 30.0);
}

#[test]
fn chat_find_handles_utf16_emoji_offsets_and_ignores_empty_or_inverted_ranges() {
    let source = "👋 @\"a/b.ts\"";
    let tokens = resolve_tokens_json(
        source,
        &tokens_json_for(
            source,
            &[("a/b.ts", "file", "b.ts", "@\"a/b.ts\"", Some("a/b.ts"))],
        ),
    );
    // Emoji is 2 UTF-16 code units; "a/" starts at UTF-16 index 5.
    let a_start = source.find("a/").expect("a/ in source");
    let json = serde_json::json!([
        { "startUtf16": 2, "endUtf16": 2 },
        { "startUtf16": 6, "endUtf16": 4 },
        {
            "startUtf16": byte_to_utf16(source, a_start),
            "endUtf16": byte_to_utf16(source, a_start + 2),
        },
    ])
    .to_string();
    let highlights = resolve_highlights_json(source, &tokens, &json, 2);
    assert_eq!(highlights.len(), 1);
    assert_eq!(highlights[0].range, tokens[0].range);
    assert!(highlights[0].active);
}

#[test]
fn drag_double_triple_click_copy_and_collapsed_edge_semantics() {
    let source = "Hi @\"dir/file.ts\" ok\nsecond /cmd line";
    let tokens = resolve_tokens_json(
        source,
        &tokens_json_for(
            source,
            &[
                ("dir/file.ts", "file", "file.ts", "@\"dir/file.ts\"", Some("dir/file.ts")),
                ("cmd", "command", "/cmd", "/cmd", None),
            ],
        ),
    );
    let grid = FixedGrid(10.0);
    let doc = layout_prompt_text(source, &tokens, Vec::new(), 20.0, Some(800.0), &grid);
    let sel = SelectionState::default();

    let (pill_x, pill_y, pill_w, pill_h) = pill_bounds(&doc, 0);
    let mid_y = pill_y + pill_h * 0.5;

    // 1. Single click (collapsed) on pill edge or interior copies nothing (None -> "").
    sel.press(1, &doc, &grid, (pill_x, mid_y), 1);
    sel.finish(1);
    assert!(!sel.has_selection(1, &doc));
    assert_eq!(sel.selected_text(1, &doc), None);

    sel.press(1, &doc, &grid, (pill_x + pill_w * 0.5, mid_y), 1);
    sel.finish(1);
    assert!(!sel.has_selection(1, &doc));
    assert_eq!(sel.selected_text(1, &doc), None);

    // 2. Selection resting strictly on left outside edge ("Hi ") excludes the pill.
    sel.press(1, &doc, &grid, (0.0, mid_y), 1);
    sel.extend(1, &doc, &grid, (pill_x, mid_y));
    sel.finish(1);
    assert_eq!(sel.selected_text(1, &doc).as_deref(), Some("Hi "));
    assert_eq!(sel.pill_highlight(1, &doc, 0), RunHighlight::None);

    // 3. Dragging from before the pill into any interior pixel expands to the whole pill.
    sel.press(1, &doc, &grid, (0.0, mid_y), 1);
    sel.extend(1, &doc, &grid, (pill_x + 4.0, mid_y));
    sel.finish(1);
    assert_eq!(
        sel.selected_text(1, &doc).as_deref(),
        Some("Hi @\"dir/file.ts\"")
    );
    assert_eq!(sel.pill_highlight(1, &doc, 0), RunHighlight::Selected);

    // 4. Dragging within a single pill selects the entire pill and copies exact raw source.
    sel.press(1, &doc, &grid, (pill_x + 2.0, mid_y), 1);
    sel.extend(1, &doc, &grid, (pill_x + 10.0, mid_y));
    sel.finish(1);
    assert_eq!(sel.selected_text(1, &doc).as_deref(), Some("@\"dir/file.ts\""));

    // 5. Double-clicking a pill selects the whole pill.
    sel.press(1, &doc, &grid, pill_center(&doc, 0), 2);
    sel.finish(1);
    assert_eq!(sel.selected_text(1, &doc).as_deref(), Some("@\"dir/file.ts\""));

    // 6. Double-clicking a word selects only the word without bleeding into adjacent pill.
    sel.press(1, &doc, &grid, (5.0, mid_y), 2);
    sel.finish(1);
    assert_eq!(sel.selected_text(1, &doc).as_deref(), Some("Hi"));

    // 7. Triple-clicking selects the entire logical line including pills on that line.
    sel.press(1, &doc, &grid, (5.0, mid_y), 3);
    sel.finish(1);
    assert_eq!(
        sel.selected_text(1, &doc).as_deref(),
        Some("Hi @\"dir/file.ts\" ok")
    );

    // 8. Selection handoff: pressing tag 2 clears tag 1.
    sel.press(2, &doc, &grid, pill_center(&doc, 1), 2);
    sel.finish(2);
    assert!(!sel.has_selection(1, &doc));
    assert_eq!(sel.selected_text(2, &doc).as_deref(), Some("/cmd"));

    // 9. Select All copies the entire raw source verbatim.
    sel.select_all(2, &doc);
    assert_eq!(sel.selected_text(2, &doc).as_deref(), Some(source));

    // 10. Stale content_hash clears selection safely.
    let updated_source = "short";
    let updated_doc = layout_prompt_text(updated_source, &[], Vec::new(), 20.0, Some(800.0), &grid);
    assert_eq!(sel.selected_text(2, &updated_doc), None);
}

#[test]
fn dragging_across_consecutive_and_leading_blank_lines_preserves_exact_newlines() {
    let grid = FixedGrid(10.0);
    let lh = 20.0;
    let sel = SelectionState::default();

    // Consecutive blank lines in the middle: "a\n\n\nb"
    // row 0: "a" (0..1), row 1: "" (offset 2), row 2: "" (offset 3), row 3: "b" (4..5)
    let mid_blank = "a\n\n\nb";
    let mid_doc = layout_prompt_text(mid_blank, &[], Vec::new(), lh, Some(400.0), &grid);
    assert_eq!(mid_doc.lines.len(), 4);
    assert_eq!(mid_doc.lines[1].start_offset, 2);
    assert_eq!(mid_doc.lines[2].start_offset, 3);

    sel.press(1, &mid_doc, &grid, (0.0, 10.0), 1);
    sel.extend(1, &mid_doc, &grid, (0.0, 2.0 * lh + 10.0));
    sel.finish(1);
    assert_eq!(sel.selected_text(1, &mid_doc).as_deref(), Some("a\n\n"));

    // Leading blank lines: "\n\na"
    // row 0: "" (offset 0), row 1: "" (offset 1), row 2: "a" (2..3)
    let lead_blank = "\n\na";
    let lead_doc = layout_prompt_text(lead_blank, &[], Vec::new(), lh, Some(400.0), &grid);
    assert_eq!(lead_doc.lines.len(), 3);
    assert_eq!(lead_doc.lines[0].start_offset, 0);
    assert_eq!(lead_doc.lines[1].start_offset, 1);

    sel.press(2, &lead_doc, &grid, (0.0, 10.0), 1);
    sel.extend(2, &lead_doc, &grid, (0.0, lh + 10.0));
    sel.finish(2);
    assert_eq!(sel.selected_text(2, &lead_doc).as_deref(), Some("\n"));
}

#[test]
fn pill_max_width_clamps_consistently_below_48px() {
    assert_eq!(clamp_pill_max_width(30.0), 30.0);
    assert_eq!(clamp_pill_max_width(120.0), 120.0);
    assert_eq!(clamp_pill_max_width(500.0), MAX_PILL_WIDTH);
    assert_eq!(clamp_pill_max_width(-5.0), 0.0);

    let grid = FixedGrid(10.0);
    let source = "@\"dir/filename.ts\"";
    let tokens = resolve_tokens_json(
        source,
        &tokens_json_for(
            source,
            &[("dir/filename.ts", "file", "filename.ts", source, Some("dir/filename.ts"))],
        ),
    );
    let laid = layout_prompt_text(source, &tokens, Vec::new(), 20.0, Some(30.0), &grid);
    let (_, _, pill_w, _) = pill_bounds(&laid, 0);
    assert!(pill_w <= 30.0, "expected pill width <= 30px, got {pill_w}");
}

// ---------- Headless #[gpui::test] integration tests ----------

#[gpui::test]
fn live_prompt_text_element_paints_non_default_font_pill_and_selection_overlay(
    cx: &mut TestAppContext,
) {
    let style = PromptTextStyle {
        font_size: 24.0,
        line_height: 32.0,
        ..Default::default()
    };
    let lh = style.effective_line_height();
    let source = "/plan *markdown* @\"packages/app/src/editor.tsx\" after";
    let tokens = resolve_tokens_json(
        source,
        &tokens_json_for(
            source,
            &[
                ("plan", "command", "/plan", "/plan", None),
                (
                    "packages/app/src/editor.tsx",
                    "file",
                    "editor.tsx",
                    "@\"packages/app/src/editor.tsx\"",
                    Some("packages/app/src/editor.tsx"),
                ),
            ],
        ),
    );

    let registry = Arc::new(PromptTextRegistry::default());
    let reg_for_window = registry.clone();
    let src: Arc<str> = Arc::from(source);
    let toks = Arc::new(tokens);
    let style_for_window = style.clone();
    let window_handle = cx.add_window(move |_window, _cx| NarrowPromptHost {
        tag: 42,
        width: 800.0,
        source: src,
        tokens: toks,
        highlights_json: Arc::from("[]"),
        active_index: -1,
        style: style_for_window,
        registry: reg_for_window,
        layout_cache: Rc::new(RefCell::new(None)),
    });
    let visual = VisualTestContext::from_window(window_handle.into(), cx);
    visual.run_until_parked();

    let laid = registry
        .layout_of(42)
        .expect("PromptTextElement prepaint must populate registry");
    assert_eq!(laid.lines.len(), 1);
    assert_eq!(laid.height, lh);
    assert_eq!(crate::pills::pill_height(px(lh)), px(lh - 2.0));

    let (pill0_x, _, pill0_w, _) = pill_bounds(&laid, 0);
    let (pill1_x, _, pill1_w, _) = pill_bounds(&laid, 1);
    let expected_pill_h = lh - 2.0;
    let expected_pill_y = (lh - expected_pill_h) * 0.5;

    // Helper: inspect the real GPUI painted quads from the rendered frame.
    let inspect_quads = |handle: gpui::WindowHandle<NarrowPromptHost>, app: &mut TestAppContext| {
        handle
            .update(app, |_, window, _| {
                let scale = window.scale_factor();
                window
                    .painted_quads()
                    .into_iter()
                    .map(|q| {
                        (
                            q.bounds.origin.x.0 / scale,
                            q.bounds.origin.y.0 / scale,
                            q.bounds.size.width.0 / scale,
                            q.bounds.size.height.0 / scale,
                            q.background,
                            q.border_color,
                            q.border_widths.top.0 / scale,
                        )
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap()
    };

    // Unselected frame: verify painted pill background quads sit at exact geometry and no
    // selection overlay fill or outline quad is painted. (`Style::paint` emits fill and border
    // as separate quads.)
    type PaintedQuadTuple = (f32, f32, f32, f32, gpui::Background, gpui::Hsla, f32);
    let unselected_quads = inspect_quads(window_handle, cx);
    let has_fill_quad = |quads: &[PaintedQuadTuple],
                         ex: f32,
                         ey: f32,
                         ew: f32,
                         eh: f32,
                         bg: gpui::Hsla| {
        quads.iter().any(|(x, y, w, h, qbg, _, bw)| {
            (x - ex).abs() < 0.5
                && (y - ey).abs() < 0.5
                && (w - ew).abs() < 0.5
                && (h - eh).abs() < 0.5
                && *qbg == gpui::Background::from(bg)
                && *bw < 0.1
        })
    };
    let has_border_quad = |quads: &[PaintedQuadTuple],
                           ex: f32,
                           ey: f32,
                           ew: f32,
                           eh: f32,
                           color: gpui::Hsla,
                           border_w: f32| {
        quads.iter().any(|(x, y, w, h, _, bc, bw)| {
            (x - ex).abs() < 0.5
                && (y - ey).abs() < 0.5
                && (w - ew).abs() < 0.5
                && (h - eh).abs() < 0.5
                && *bc == color
                && (bw - border_w).abs() < 0.1
        })
    };

    assert!(
        has_fill_quad(
            &unselected_quads,
            pill0_x,
            expected_pill_y,
            pill0_w,
            expected_pill_h,
            style.pill_theme.accent_bg,
        ),
        "expected command pill background quad at ({pill0_x}, {expected_pill_y}, {pill0_w}, {expected_pill_h})"
    );
    assert!(
        has_fill_quad(
            &unselected_quads,
            pill1_x,
            expected_pill_y,
            pill1_w,
            expected_pill_h,
            style.pill_theme.file_bg,
        ),
        "expected file pill background quad at ({pill1_x}, {expected_pill_y}, {pill1_w}, {expected_pill_h})"
    );
    assert!(
        !has_fill_quad(
            &unselected_quads,
            pill0_x,
            expected_pill_y,
            pill0_w,
            expected_pill_h,
            style.pill_theme.selection_bg,
        ),
        "unselected command pill must not paint selection_bg fill quad"
    );
    assert!(
        !has_border_quad(
            &unselected_quads,
            pill0_x,
            expected_pill_y,
            pill0_w,
            expected_pill_h,
            style.pill_theme.outline,
            1.0,
        ),
        "unselected command pill must not paint 1px selection outline quad"
    );
    assert!(
        !has_fill_quad(
            &unselected_quads,
            pill1_x,
            expected_pill_y,
            pill1_w,
            expected_pill_h,
            style.pill_theme.selection_bg,
        ),
        "unselected file pill must not paint selection_bg fill quad"
    );
    assert!(
        !has_border_quad(
            &unselected_quads,
            pill1_x,
            expected_pill_y,
            pill1_w,
            expected_pill_h,
            style.pill_theme.outline,
            1.0,
        ),
        "unselected file pill must not paint 1px selection outline quad"
    );

    // Select all and re-render: real painted scene must now contain both the selection_bg fill
    // quad and the 1px outline border quad over both pills.
    registry.selection().select_all(42, &laid);
    window_handle
        .update(cx, |_, window, cx| {
            cx.notify();
            window.refresh();
        })
        .unwrap();
    visual.run_until_parked();

    let selected_quads = inspect_quads(window_handle, cx);
    assert!(
        has_fill_quad(
            &selected_quads,
            pill0_x,
            expected_pill_y,
            pill0_w,
            expected_pill_h,
            style.pill_theme.selection_bg,
        ),
        "selected command pill must paint selection_bg fill quad in scene (quads: {selected_quads:?})"
    );
    assert!(
        has_border_quad(
            &selected_quads,
            pill0_x,
            expected_pill_y,
            pill0_w,
            expected_pill_h,
            style.pill_theme.outline,
            1.0,
        ),
        "selected command pill must paint 1px outline border quad in scene (quads: {selected_quads:?})"
    );
    assert!(
        has_fill_quad(
            &selected_quads,
            pill1_x,
            expected_pill_y,
            pill1_w,
            expected_pill_h,
            style.pill_theme.selection_bg,
        ),
        "selected file pill must paint selection_bg fill quad in scene (quads: {selected_quads:?})"
    );
    assert!(
        has_border_quad(
            &selected_quads,
            pill1_x,
            expected_pill_y,
            pill1_w,
            expected_pill_h,
            style.pill_theme.outline,
            1.0,
        ),
        "selected file pill must paint 1px outline border quad in scene (quads: {selected_quads:?})"
    );

    // Measure the pill content's *natural* width (no outer fixed width) inside a 14px inherited
    // text style during a real `request_layout` pass. If `.text_size(px(24.0))` were dropped from
    // `build_pill_content`, this shrinks to the 14px width and fails immediately.
    struct NaturalPillProbe {
        laid: Arc<crate::text_core::LaidOutPrompt>,
        style: PromptTextStyle,
        out_width: Rc<RefCell<Option<f32>>>,
    }
    impl IntoElement for NaturalPillProbe {
        type Element = Self;
        fn into_element(self) -> Self {
            self
        }
    }
    impl gpui::Element for NaturalPillProbe {
        type RequestLayoutState = ();
        type PrepaintState = ();
        fn id(&self) -> Option<gpui::ElementId> {
            None
        }
        fn source_location(&self) -> Option<&'static core::panic::Location<'static>> {
            None
        }
        fn request_layout(
            &mut self,
            _: Option<&gpui::GlobalElementId>,
            _: Option<&gpui::InspectorElementId>,
            window: &mut Window,
            cx: &mut gpui::App,
        ) -> (gpui::LayoutId, ()) {
            let parent_14 = gpui::TextStyleRefinement {
                font_size: Some(px(14.0).into()),
                ..Default::default()
            };
            let min_space = gpui::size(
                gpui::AvailableSpace::MinContent,
                gpui::AvailableSpace::Definite(px(self.style.effective_line_height() - 2.0)),
            );
            let sel = SelectionState::default();
            let width = window.with_text_style(Some(parent_14), |window| {
                let mut el = build_pill_content(42, &self.laid, &self.style, &sel, 0, 220.0)
                    .expect("pill content");
                f32::from(el.layout_as_root(min_space, window, cx).width)
            });
            self.out_width.replace(Some(width));
            (window.request_layout(gpui::Style::default(), [], cx), ())
        }
        fn prepaint(
            &mut self,
            _: Option<&gpui::GlobalElementId>,
            _: Option<&gpui::InspectorElementId>,
            _: gpui::Bounds<gpui::Pixels>,
            _: &mut (),
            _: &mut Window,
            _: &mut gpui::App,
        ) {
        }
        fn paint(
            &mut self,
            _: Option<&gpui::GlobalElementId>,
            _: Option<&gpui::InspectorElementId>,
            _: gpui::Bounds<gpui::Pixels>,
            _: &mut (),
            _: &mut (),
            _: &mut Window,
            _: &mut gpui::App,
        ) {
        }
    }
    struct ProbeView {
        laid: Arc<crate::text_core::LaidOutPrompt>,
        style: PromptTextStyle,
        out_width: Rc<RefCell<Option<f32>>>,
    }
    impl Render for ProbeView {
        fn render(&mut self, _: &mut Window, _: &mut gpui::Context<Self>) -> impl IntoElement {
            NaturalPillProbe {
                laid: self.laid.clone(),
                style: self.style.clone(),
                out_width: self.out_width.clone(),
            }
        }
    }
    let measure_natural_width = |probe_style: PromptTextStyle, app: &mut TestAppContext| {
        let out = Rc::new(RefCell::new(None));
        let out_clone = out.clone();
        let laid_clone = laid.clone();
        let wh = app.add_window(move |_, _| ProbeView {
            laid: laid_clone,
            style: probe_style,
            out_width: out_clone,
        });
        let pv = VisualTestContext::from_window(wh.into(), app);
        pv.run_until_parked();
        let width = out.borrow().expect("probe measured natural pill width");
        width
    };
    let natural_24_w = measure_natural_width(style.clone(), cx);
    let natural_14_w = measure_natural_width(
        PromptTextStyle {
            font_size: 14.0,
            line_height: 32.0,
            ..style.clone()
        },
        cx,
    );
    assert!(
        natural_24_w > natural_14_w + 5.0,
        "24px pill natural width ({natural_24_w}) must exceed 14px inherited width ({natural_14_w})"
    );
    assert!(
        (natural_24_w - pill0_w).abs() < 2.0,
        "24px pill natural width ({natural_24_w}) must match laid-out pill width ({pill0_w})"
    );
}

#[gpui::test]
fn component_renderer_wires_cursor_copy_select_all_and_clear(cx: &mut TestAppContext) {
    let ts = cx.update(|app| app.text_system().clone());
    let style = PromptTextStyle::default();
    let source = "Check *md* @\"src/file.ts\" /skill";
    let tokens = resolve_tokens_json(
        source,
        &tokens_json_for(
            source,
            &[
                ("src/file.ts", "file", "file.ts", "@\"src/file.ts\"", Some("src/file.ts")),
                ("skill", "skill", "/skill", "/skill", None),
            ],
        ),
    );
    let measurer = GpuiTextSystemMeasurer::new(
        &ts,
        &style.font_family,
        style.effective_font_size(),
        style.text_color,
    );
    let doc = Arc::new(layout_prompt_text(
        source,
        &tokens,
        Vec::new(),
        style.effective_line_height(),
        Some(600.0),
        &measurer,
    ));

    let registry = Arc::new(PromptTextRegistry::default());
    registry.store(7, doc.clone(), style, ts);
    let renderer = PromptTextRenderer::new(registry.clone());

    let node = ComponentNode {
        component: "PaseoPromptTextView".to_string(),
        tag: 7,
        frame: Default::default(),
        scale: (1.0, 1.0),
        props: Arc::new(serde_json::json!({})),
        parent: None,
        children: Vec::new(),
    };

    let spec = renderer.input(&node);
    assert_eq!(spec.mouse_buttons, ButtonSet::all());
    assert!(spec.drag);
    assert!(spec.context_menu);
    assert_eq!(spec.cursor, Some(CursorStyle::Text));
    assert!(renderer.claims_press(&node));

    // SelectAll selects full raw source and returns true (request repaint).
    let repainted = cx.update(|app| renderer.on_edit_command(&node, EditCommand::SelectAll, app));
    assert!(repainted);
    assert_eq!(
        registry.selection().selected_text(7, &doc).as_deref(),
        Some(source)
    );

    // Copy writes exact raw source verbatim to clipboard.
    cx.update(|app| renderer.on_edit_command(&node, EditCommand::Copy, app));
    let copied = cx.update(|app| {
        app.read_from_clipboard()
            .and_then(|item| item.text())
            .unwrap_or_default()
    });
    assert_eq!(copied, source);

    // clear_selection drops selection (called when ActiveSelection moves elsewhere).
    cx.update(|app| renderer.clear_selection(&node, app));
    assert!(!registry.selection().has_selection(7, &doc));

    // Copy with no selection writes empty string "".
    cx.update(|app| renderer.on_edit_command(&node, EditCommand::Copy, app));
    let copied_empty = cx.update(|app| {
        app.read_from_clipboard()
            .and_then(|item| item.text())
            .unwrap_or_default()
    });
    assert_eq!(copied_empty, "");
}

struct NarrowPromptHost {
    tag: i32,
    width: f32,
    source: Arc<str>,
    tokens: Arc<Vec<crate::core::ResolvedToken>>,
    highlights_json: Arc<str>,
    active_index: i32,
    style: PromptTextStyle,
    registry: Arc<PromptTextRegistry>,
    layout_cache: Rc<RefCell<Option<crate::prompt_text::CachedLayout>>>,
}

impl Render for NarrowPromptHost {
    fn render(&mut self, _window: &mut Window, cx: &mut gpui::Context<Self>) -> impl IntoElement {
        let ts = cx.text_system().clone();
        div()
            .w(px(self.width))
            .h(px(200.0))
            .child(PromptTextElement {
                tag: self.tag,
                source: self.source.clone(),
                tokens: self.tokens.clone(),
                highlights_json: self.highlights_json.clone(),
                active_index: self.active_index,
                style: self.style.clone(),
                registry: self.registry.clone(),
                text_system: ts,
                layout_cache: self.layout_cache.clone(),
            })
    }
}

#[gpui::test]
fn prompt_text_element_wraps_to_container_bounds_not_window_viewport(cx: &mut TestAppContext) {
    let source = "alpha beta gamma delta @\"packages/app/src/editor.ts\" epsilon zeta eta theta";
    let tokens = resolve_tokens_json(
        source,
        &tokens_json_for(
            source,
            &[(
                "packages/app/src/editor.ts",
                "file",
                "editor.ts",
                "@\"packages/app/src/editor.ts\"",
                Some("packages/app/src/editor.ts"),
            )],
        ),
    );
    let registry = Arc::new(PromptTextRegistry::default());
    let reg_for_window = registry.clone();
    let src: Arc<str> = Arc::from(source);
    let toks = Arc::new(tokens);
    let window_handle = cx.add_window(move |_window, _cx| NarrowPromptHost {
        tag: 99,
        width: 200.0,
        source: src,
        tokens: toks,
        highlights_json: Arc::from("[]"),
        active_index: -1,
        style: PromptTextStyle::default(),
        registry: reg_for_window,
        layout_cache: Rc::new(RefCell::new(None)),
    });
    let visual = VisualTestContext::from_window(window_handle.into(), cx);
    visual.run_until_parked();

    let laid = registry
        .layout_of(99)
        .expect("PromptTextElement prepaint must populate registry");
    assert!(
        laid.lines.len() >= 3,
        "expected wrapping inside 200px container (got {} lines)",
        laid.lines.len()
    );
    assert!(laid.width <= 200.0);
    assert_eq!(laid.height, laid.lines.len() as f32 * 20.0);
}
