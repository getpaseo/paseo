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
    GpuiLineWrapBackend, GpuiTextSystemMeasurer, MAX_CACHE_BYTES, MAX_CACHE_ENTRIES,
    PaintCullStats, PromptLayoutKey, PromptTextElement, PromptTextRegistry, PromptTextRenderer,
    PromptTextStyle, PromptTextView, SharedPromptLayoutCache, build_pill_content,
    capture_app_text_system, effective_default_font_family, shared_layout_cache,
};
use crate::{PaseoPromptTextViewProps, PaseoPromptTextViewSpec};
use crate::text_core::{
    HighlightSpan, LaidOutRun, PromptSegment, RunHighlight, SelectionState, TextMeasurer,
    build_segments, expand_highlights_to_pills, layout_prompt_text,
    layout_prompt_text_with_wrapper, pill_match_highlight, resolve_highlights_json,
    text_run_highlights, visible_line_range,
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
    for line in doc.lines.iter() {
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
    for line in doc.lines.iter() {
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
                content_hash: crate::text_core::prompt_content_hash(&self.source, &self.tokens),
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

/// Fixed-width character grid measurer that counts `measure_advance` calls and total bytes measured.
struct CountingGrid {
    char_width: f32,
    calls: std::cell::Cell<usize>,
    measured_bytes: std::cell::Cell<usize>,
}

impl CountingGrid {
    fn new(char_width: f32) -> Self {
        Self {
            char_width,
            calls: std::cell::Cell::new(0),
            measured_bytes: std::cell::Cell::new(0),
        }
    }
}

impl TextMeasurer for CountingGrid {
    fn measure_advance(&self, text: &str) -> f32 {
        self.calls.set(self.calls.get() + 1);
        self.measured_bytes.set(self.measured_bytes.get() + text.len());
        text.chars().count() as f32 * self.char_width
    }

    fn closest_byte_index(&self, text: &str, x: f32) -> usize {
        if x <= 0.0 || text.is_empty() {
            return 0;
        }
        let target = (x / self.char_width).round() as usize;
        text.char_indices()
            .nth(target)
            .map_or(text.len(), |(idx, _)| idx)
    }

    fn x_for_byte_index(&self, text: &str, byte_offset: usize) -> f32 {
        text[..byte_offset.min(text.len())].chars().count() as f32 * self.char_width
    }
}

#[test]
fn oversized_word_fallback_uses_logarithmic_calls_not_linear_scan() {
    let source = "x".repeat(50_000);
    let grid = CountingGrid::new(10.0);
    // 5000px wide => 500 chars/line => 100 visual lines.
    // Linear scan does ~50,000 calls; galloping + binary search does O(log k) per line (~2,000 calls).
    let laid = layout_prompt_text(&source, &[], Vec::new(), 20.0, Some(5_000.0), &grid);
    assert_eq!(laid.lines.len(), 100);
    assert_eq!(laid.height, 2_000.0);
    let total_bytes: usize = laid
        .lines
        .iter()
        .flat_map(|line| line.runs.iter())
        .map(|run| run.range().len())
        .sum();
    assert_eq!(total_bytes, source.len());

    let calls = grid.calls.get();
    assert!(
        calls < 3_000,
        "expected O(log W) fallback call count (< 3,000) for 50K word across 100 lines, got {calls}"
    );
}

#[test]
fn multi_word_fallback_avoids_quadratic_prefix_reshaping() {
    // 100 words of 8 chars separated by spaces on one wide line (no wrapping).
    let words: Vec<String> = (0..100).map(|i| format!("word{i:04}")).collect();
    let source = words.join(" ");
    let grid = CountingGrid::new(10.0);
    let laid = layout_prompt_text(&source, &[], Vec::new(), 20.0, Some(20_000.0), &grid);
    assert_eq!(laid.lines.len(), 1);
    assert_eq!(laid.width, source.len() as f32 * 10.0);

    let measured_bytes = grid.measured_bytes.get();
    // Without prefix re-shaping, every byte is measured once (== source.len()).
    // With prefix re-shaping, total measured bytes is ~90,000 (quadratic!).
    assert_eq!(
        measured_bytes,
        source.len(),
        "expected zero prefix re-shaping (measured {measured_bytes} bytes vs {} source bytes)",
        source.len()
    );
}

#[gpui::test]
fn clip_culled_paint_only_paints_visible_lines_and_pills(cx: &mut TestAppContext) {
    let lh = 20.0;
    let mut lines: Vec<String> = (0..200).map(|i| format!("line {i:03} plain text")).collect();
    lines[1] = "line 001 HIT_VIS @\"src/vis.ts\"".to_string();
    lines[150] = "line 150 HIT_OFF @\"src/off.ts\"".to_string();
    let source = lines.join("\n");
    let tokens = resolve_tokens_json(
        &source,
        &tokens_json_for(
            &source,
            &[
                (
                    "src/vis.ts",
                    "file",
                    "vis.ts",
                    "@\"src/vis.ts\"",
                    Some("src/vis.ts"),
                ),
                (
                    "src/off.ts",
                    "file",
                    "off.ts",
                    "@\"src/off.ts\"",
                    Some("src/off.ts"),
                ),
            ],
        ),
    );
    let vis_start = source.find("HIT_VIS").unwrap();
    let off_start = source.find("HIT_OFF").unwrap();
    let highlights_json = serde_json::json!([
        {
            "startUtf16": byte_to_utf16(&source, vis_start),
            "endUtf16": byte_to_utf16(&source, vis_start + 7),
        },
        {
            "startUtf16": byte_to_utf16(&source, off_start),
            "endUtf16": byte_to_utf16(&source, off_start + 7),
        },
    ])
    .to_string();

    let style = PromptTextStyle {
        line_height: lh,
        ..Default::default()
    };
    let registry = Arc::new(PromptTextRegistry::default());
    let reg_for_window = registry.clone();
    let src: Arc<str> = Arc::from(source);
    let toks = Arc::new(tokens);
    let hl_json: Arc<str> = Arc::from(highlights_json);
    let style_for_window = style.clone();

    struct ClippedHost {
        inner: NarrowPromptHost,
        clip_height: f32,
    }
    impl Render for ClippedHost {
        fn render(
            &mut self,
            _window: &mut Window,
            cx: &mut gpui::Context<Self>,
        ) -> impl IntoElement {
            let ts = cx.text_system().clone();
            div()
                .w(px(600.0))
                .h(px(self.clip_height))
                .overflow_hidden()
                .child(PromptTextElement {
                    tag: self.inner.tag,
                    source: self.inner.source.clone(),
                    tokens: self.inner.tokens.clone(),
                    content_hash: crate::text_core::prompt_content_hash(
                        &self.inner.source,
                        &self.inner.tokens,
                    ),
                    highlights_json: self.inner.highlights_json.clone(),
                    active_index: self.inner.active_index,
                    style: self.inner.style.clone(),
                    registry: self.inner.registry.clone(),
                    text_system: ts,
                    layout_cache: self.inner.layout_cache.clone(),
                })
        }
    }

    let window_handle = cx.add_window(move |_window, _cx| ClippedHost {
        clip_height: 100.0, // 5 visible lines (0..5) of 20px each
        inner: NarrowPromptHost {
            tag: 77,
            width: 600.0,
            source: src,
            tokens: toks,
            highlights_json: hl_json,
            active_index: 0,
            style: style_for_window,
            registry: reg_for_window,
            layout_cache: Rc::new(RefCell::new(None)),
        },
    });
    let visual = VisualTestContext::from_window(window_handle.into(), cx);
    visual.run_until_parked();

    let quads: Vec<(f32, gpui::Background)> = window_handle
        .update(cx, |_, window, _| {
            let scale = window.scale_factor();
            window
                .painted_quads()
                .into_iter()
                .map(|q| (q.bounds.origin.y.0 / scale, q.background))
                .collect()
        })
        .unwrap();

    let active_bg = gpui::Background::from(style.pill_theme.active_match_bg);
    let match_bg = gpui::Background::from(style.pill_theme.match_bg);
    let file_bg = gpui::Background::from(style.pill_theme.file_bg);

    // Visible line 1 (y = 20..40) must have active highlight and file pill quads.
    assert!(
        quads
            .iter()
            .any(|(y, bg)| (*y - 20.0).abs() < 1.0 && *bg == active_bg),
        "expected visible active highlight quad at line 1"
    );
    assert!(
        quads
            .iter()
            .any(|(y, bg)| *y >= 19.0 && *y <= 25.0 && *bg == file_bg),
        "expected visible file pill quad at line 1"
    );
    // Off-screen line 150 (y = 3000..3020) must NOT be visited or painted at all.
    assert!(
        !quads
            .iter()
            .any(|(y, bg)| *y >= 2990.0 && (*bg == match_bg || *bg == file_bg)),
        "off-screen line 150 highlight or pill must be clip-culled"
    );
    assert_eq!(
        registry.paint_stats_of(77),
        Some(PaintCullStats {
            visited_lines: vec![0, 1, 2, 3, 4],
            prepainted_pills: 1,
        }),
        "expected only lines 0..5 and 1 visible pill to be visited"
    );
}

#[test]
fn visible_line_range_clips_uniform_lines_accurately() {
    // Collapsed 258px bubble starting at y=96 over 1,500 20px lines.
    assert_eq!(visible_line_range(1_500, 20.0, 96.0, 96.0, 354.0), 0..13);
    // Scrolled into the middle (origin at -500, mask 0..100 => rel 500..600 => lines 25..30).
    assert_eq!(visible_line_range(1_500, 20.0, -500.0, 0.0, 100.0), 25..30);
    // Partial-pixel overlap on both edges pulls in boundary lines.
    assert_eq!(visible_line_range(100, 20.0, 0.0, 39.5, 60.5), 1..4);
    // Completely above or below mask yields empty slice.
    assert_eq!(visible_line_range(100, 20.0, 200.0, 0.0, 100.0), 0..0);
    assert_eq!(visible_line_range(100, 20.0, -2_500.0, 0.0, 100.0), 100..100);
    // Degenerate inputs.
    assert_eq!(visible_line_range(0, 20.0, 0.0, 0.0, 100.0), 0..0);
    assert_eq!(visible_line_range(10, 0.0, 0.0, 0.0, 100.0), 0..0);
    assert_eq!(visible_line_range(10, 20.0, 0.0, 100.0, 100.0), 0..0);
    assert_eq!(visible_line_range(10, 20.0, 0.0, f32::NAN, 100.0), 0..0);
}

#[test]
fn shared_lru_cache_enforces_entry_and_byte_bounds_and_lru_order() {
    let grid = FixedGrid(10.0);
    let style = PromptTextStyle::default();
    let make_doc = |src: &str| Arc::new(layout_prompt_text(src, &[], Vec::new(), 20.0, Some(800.0), &grid));
    let make_key = |doc: &crate::text_core::LaidOutPrompt| {
        PromptLayoutKey::new(doc.content_hash, Some(800.0), &style, "Inter")
    };

    // Entry cap: 65 distinct inserts evict the LRU entry; touching entry 0 promotes it so entry 1 is evicted.
    let mut cache = SharedPromptLayoutCache::new(MAX_CACHE_ENTRIES, MAX_CACHE_BYTES);
    let docs: Vec<_> = (0..=MAX_CACHE_ENTRIES)
        .map(|i| make_doc(&format!("prompt-{i}")))
        .collect();
    for doc in &docs[..MAX_CACHE_ENTRIES] {
        cache.insert(make_key(doc), doc.clone());
    }
    assert_eq!(cache.len(), MAX_CACHE_ENTRIES);
    // Promote entry 0 to MRU.
    assert!(cache.get_verified(&make_key(&docs[0]), &docs[0].source, &docs[0].tokens).is_some());
    // Insert entry 64 -> entry 1 (now LRU) is evicted; entry 0 remains.
    cache.insert(make_key(&docs[MAX_CACHE_ENTRIES]), docs[MAX_CACHE_ENTRIES].clone());
    assert_eq!(cache.len(), MAX_CACHE_ENTRIES);
    assert!(cache.get_verified(&make_key(&docs[0]), &docs[0].source, &docs[0].tokens).is_some());
    assert!(cache.get_verified(&make_key(&docs[1]), &docs[1].source, &docs[1].tokens).is_none());

    // Re-inserting an existing entry updates in place without double-counting bytes.
    let bytes_before = cache.total_bytes();
    cache.insert(make_key(&docs[0]), docs[0].clone());
    assert_eq!(cache.len(), MAX_CACHE_ENTRIES);
    assert_eq!(cache.total_bytes(), bytes_before);

    // Spare capacity must be counted: a doc with reserved empty run slots is rejected
    // under a budget that admits the compact copy while fitting less than the reserved Vec.
    let compact = make_doc("capacity-check");
    let mut probe = SharedPromptLayoutCache::new(MAX_CACHE_ENTRIES, usize::MAX);
    probe.insert(make_key(&compact), compact.clone());
    let compact_bytes = probe.total_bytes();
    let extra_slots = 64usize;
    let extra_bytes = extra_slots * std::mem::size_of::<LaidOutRun>();
    let tight_budget = compact_bytes + extra_bytes / 2;
    let mut padded = (*compact).clone();
    let mut padded_lines = padded.lines.to_vec();
    padded_lines[0].runs.reserve(extra_slots);
    padded.lines = Arc::from(padded_lines);
    let padded = Arc::new(padded);
    let mut cap_cache = SharedPromptLayoutCache::new(MAX_CACHE_ENTRIES, tight_budget);
    cap_cache.insert(make_key(&padded), padded.clone());
    assert!(
        cap_cache
            .get_verified(&make_key(&padded), &padded.source, &padded.tokens)
            .is_none(),
        "doc with reserved spare run capacity must exceed tight budget and be rejected"
    );
    cap_cache.insert(make_key(&compact), compact.clone());
    assert!(
        cap_cache
            .get_verified(&make_key(&compact), &compact.source, &compact.tokens)
            .is_some(),
        "compact doc must fit inside tight budget"
    );

    // Byte cap: test with a compact budget sized from one real entry's retained capacity.
    let body = "a".repeat(600);
    let big1 = make_doc(&format!("1{body}"));
    let big2 = make_doc(&format!("2{body}"));
    let big3 = make_doc(&format!("3{body}"));
    let mut probe2 = SharedPromptLayoutCache::new(MAX_CACHE_ENTRIES, usize::MAX);
    probe2.insert(make_key(&big1), big1.clone());
    let one_entry_bytes = probe2.total_bytes();
    let byte_budget = one_entry_bytes * 2 + 1;
    let mut byte_cache = SharedPromptLayoutCache::new(MAX_CACHE_ENTRIES, byte_budget);
    byte_cache.insert(make_key(&big1), big1.clone());
    byte_cache.insert(make_key(&big2), big2.clone());
    assert_eq!(byte_cache.len(), 2);
    assert!(byte_cache.total_bytes() <= byte_budget);
    byte_cache.insert(make_key(&big3), big3.clone());
    assert_eq!(byte_cache.len(), 2);
    assert!(byte_cache.total_bytes() <= byte_budget);
    assert!(
        byte_cache
            .get_verified(&make_key(&big1), &big1.source, &big1.tokens)
            .is_none()
    );
    assert!(
        byte_cache
            .get_verified(&make_key(&big3), &big3.source, &big3.tokens)
            .is_some()
    );

    // Single entry exceeding byte budget is skipped cleanly.
    let huge = make_doc(&"h".repeat(byte_budget + 256));
    byte_cache.insert(make_key(&huge), huge.clone());
    assert!(byte_cache.total_bytes() <= byte_budget);
    assert!(
        byte_cache
            .get_verified(&make_key(&huge), &huge.source, &huge.tokens)
            .is_none()
    );
}

#[test]
fn shared_lru_cache_is_safe_under_hash_collisions() {
    let grid = FixedGrid(10.0);
    let style = PromptTextStyle::default();
    let mut cache = SharedPromptLayoutCache::new(MAX_CACHE_ENTRIES, MAX_CACHE_BYTES);

    let shared_key = PromptLayoutKey::new(0xDEAD_BEEF_CAFE_BABE, Some(400.0), &style, "Inter");
    let mut doc_a = layout_prompt_text("alpha", &[], Vec::new(), 20.0, Some(400.0), &grid);
    doc_a.content_hash = shared_key.content_hash;
    let doc_a = Arc::new(doc_a);

    let mut doc_b = layout_prompt_text("bravo", &[], Vec::new(), 20.0, Some(400.0), &grid);
    doc_b.content_hash = shared_key.content_hash;
    let doc_b = Arc::new(doc_b);

    let tok_src = "/cmd";
    let tokens_c = resolve_tokens_json(
        tok_src,
        &tokens_json_for(tok_src, &[("cmd", "command", "/cmd", "/cmd", None)]),
    );
    let mut doc_c = layout_prompt_text(tok_src, &tokens_c, Vec::new(), 20.0, Some(400.0), &grid);
    doc_c.content_hash = shared_key.content_hash;
    let doc_c = Arc::new(doc_c);

    cache.insert(shared_key.clone(), doc_a.clone());
    cache.insert(shared_key.clone(), doc_b.clone());
    cache.insert(shared_key.clone(), doc_c.clone());

    assert!(Arc::ptr_eq(
        &cache.get_verified(&shared_key, "alpha", &[]).expect("doc_a"),
        &doc_a
    ));
    assert!(Arc::ptr_eq(
        &cache.get_verified(&shared_key, "bravo", &[]).expect("doc_b"),
        &doc_b
    ));
    assert!(Arc::ptr_eq(
        &cache.get_verified(&shared_key, tok_src, &tokens_c).expect("doc_c"),
        &doc_c
    ));
    // Same source and key, different tokens -> must miss.
    assert!(cache.get_verified(&shared_key, tok_src, &[]).is_none());
    // Unknown source with colliding hash -> must miss.
    assert!(cache.get_verified(&shared_key, "charlie", &[]).is_none());
}

#[test]
fn shared_lru_cache_reuses_entry_when_yoga_shrinks_prompt_to_measured_width() {
    let grid = FixedGrid(10.0);
    let style = PromptTextStyle::default();
    let mut cache = SharedPromptLayoutCache::new(MAX_CACHE_ENTRIES, MAX_CACHE_BYTES);

    // 320px offered width with 10px glyphs and a word that leaves 20px slack (290px actual).
    let source = "x".repeat(58);
    let doc = Arc::new(layout_prompt_text(&source, &[], Vec::new(), 20.0, Some(295.0), &grid));
    assert_eq!(doc.lines.len(), 2);
    assert_eq!(doc.width, 290.0);

    let offered_key = PromptLayoutKey::new(doc.content_hash, Some(295.0), &style, "Inter");
    cache.insert(offered_key, doc.clone());

    // Shrunk to measured width (290px): must hit the cached layout.
    let shrunk_key = PromptLayoutKey::new(doc.content_hash, Some(290.0), &style, "Inter");
    assert!(Arc::ptr_eq(
        &cache.get_verified(&shrunk_key, &source, &[]).expect("shrunk width hit"),
        &doc
    ));
    // Narrower than measured width (200px) or wider than offered width (400px): must miss.
    let narrower_key = PromptLayoutKey::new(doc.content_hash, Some(200.0), &style, "Inter");
    assert!(cache.get_verified(&narrower_key, &source, &[]).is_none());
    let wider_key = PromptLayoutKey::new(doc.content_hash, Some(400.0), &style, "Inter");
    assert!(cache.get_verified(&wider_key, &source, &[]).is_none());

    // With inline pills, shrunk-width reuse hits at `req >= MAX_PILL_WIDTH` (guaranteed exact
    // by `min_wrap_width` and identical `clamp_pill_max_width`) and misses below `MAX_PILL_WIDTH`.
    let pill_src = "AVATAR /a";
    let one_pill = resolve_tokens_json(
        pill_src,
        &tokens_json_for(pill_src, &[("a", "command", "/a", "/a", None)]),
    );
    let pill_doc = Arc::new(layout_prompt_text(
        pill_src,
        &one_pill,
        Vec::new(),
        20.0,
        Some(400.0),
        &grid,
    ));
    let pill_offered = PromptLayoutKey::new(pill_doc.content_hash, Some(400.0), &style, "Inter");
    cache.insert(pill_offered, pill_doc.clone());
    let pill_shrunk_safe = PromptLayoutKey::new(pill_doc.content_hash, Some(300.0), &style, "Inter");
    assert!(
        Arc::ptr_eq(
            &cache
                .get_verified(&pill_shrunk_safe, pill_src, &one_pill)
                .expect("pill shrunk width >= MAX_PILL_WIDTH must hit"),
            &pill_doc
        ),
        "pill prompt must reuse cached layout when shrunk width >= MAX_PILL_WIDTH"
    );
    let pill_shrunk_below_cap =
        PromptLayoutKey::new(pill_doc.content_hash, Some(MAX_PILL_WIDTH - 10.0), &style, "Inter");
    assert!(
        cache
            .get_verified(&pill_shrunk_below_cap, pill_src, &one_pill)
            .is_none(),
        "pill prompt must miss shrunk-width lookup below MAX_PILL_WIDTH"
    );
}

#[test]
fn kerning_narrowed_prefix_preserves_measured_width_so_pill_height_fits() {
    // Models a prefix whose char-sum wrap width (310px) exceeds its exact shaped width (300px),
    // followed by a pill that wraps at 320px.
    struct NarrowPrefixBackend;
    impl crate::text_core::LineWrapBackend for NarrowPrefixBackend {
        fn wrap_plain_line(&mut self, _line: &str, _max_width: f32) -> Vec<usize> {
            Vec::new()
        }
        fn measure_chars_width(&mut self, text: &str) -> f32 {
            text.chars().count() as f32 * 10.0
        }
        fn measure_exact_advance(&self, text: &str) -> f32 {
            if text == "aaaaaaaaaaaaaaaaaaaa bbbbbbbbb " {
                300.0
            } else {
                text.chars().count() as f32 * 10.0
            }
        }
    }

    let source = "aaaaaaaaaaaaaaaaaaaa bbbbbbbbb /plan";
    let tokens = resolve_tokens_json(
        source,
        &tokens_json_for(source, &[("plan", "command", "/plan", "/plan", None)]),
    );
    let mut backend = NarrowPrefixBackend;
    let at_320 = layout_prompt_text_with_wrapper(source, &tokens, Vec::new(), 20.0, Some(320.0), &mut backend);
    assert_eq!(at_320.lines.len(), 2);
    assert_eq!(at_320.width, 310.0, "measured width must preserve unrefined prefix width");

    // Re-laying out at the returned measured width (310px) must fit within the measured height (2 lines).
    let at_measured = layout_prompt_text_with_wrapper(
        source,
        &tokens,
        Vec::new(),
        20.0,
        Some(at_320.width),
        &mut backend,
    );
    assert_eq!(at_measured.lines.len(), at_320.lines.len());
    assert_eq!(at_measured.height, at_320.height);
}

#[gpui::test]
fn shared_lru_cache_reuses_layout_from_measure_to_prepaint_and_layers_highlights(
    cx: &mut TestAppContext,
) {
    cx.update(capture_app_text_system);
    let style = PromptTextStyle {
        font_size: 15.0,
        line_height: 21.0,
        ..Default::default()
    };
    let default_font = effective_default_font_family();
    let source = "unique-measure-prepaint-reuse needle text for cache test";
    let key = PromptLayoutKey::new(
        crate::text_core::prompt_content_hash(source, &[]),
        Some(320.0),
        &style,
        &default_font,
    );
    assert!(
        shared_layout_cache()
            .lock()
            .unwrap()
            .get_verified(&key, source, &[])
            .is_none(),
        "entry must not exist before PromptTextView::measure"
    );

    // Exercise the registered component measure path directly with JSON props and constraint.
    let mut prop_map = serde_json::Map::new();
    prop_map.insert("source".to_string(), serde_json::json!(source));
    prop_map.insert("tokensJson".to_string(), serde_json::json!("[]"));
    prop_map.insert("fontFamily".to_string(), serde_json::json!(style.font_family));
    prop_map.insert("fontSize".to_string(), serde_json::json!(style.font_size));
    prop_map.insert("lineHeight".to_string(), serde_json::json!(style.line_height));
    let props = PaseoPromptTextViewProps::from_json(&prop_map);
    let constraint = react_native_gpui::host_component::MeasureConstraint {
        min_width: 0.0,
        min_height: 0.0,
        max_width: 320.0,
        max_height: f32::INFINITY,
    };
    let measured_size = <PromptTextView as PaseoPromptTextViewSpec>::measure(&props, &constraint)
        .expect("PromptTextView::measure must return MeasuredSize");

    let measured_arc = shared_layout_cache()
        .lock()
        .unwrap()
        .get_verified(&key, source, &[])
        .expect("PromptTextView::measure must populate shared LRU cache");
    assert_eq!(measured_size.width, measured_arc.width.ceil().min(320.0));
    assert_eq!(measured_size.height, measured_arc.height.ceil());
    assert!(measured_arc.highlights.is_empty());

    // Prepaint without highlights must reuse the exact same Arc pointer (zero re-layout).
    let registry = Arc::new(PromptTextRegistry::default());
    let reg_for_window = registry.clone();
    let src: Arc<str> = Arc::from(source);
    let style_for_window = style.clone();
    let window_handle = cx.add_window(move |_window, _cx| NarrowPromptHost {
        tag: 121,
        width: 320.0,
        source: src,
        tokens: Arc::new(Vec::new()),
        highlights_json: Arc::from("[]"),
        active_index: -1,
        style: style_for_window,
        registry: reg_for_window,
        layout_cache: Rc::new(RefCell::new(None)),
    });
    let visual = VisualTestContext::from_window(window_handle.into(), cx);
    visual.run_until_parked();
    let prepainted = registry.layout_of(121).expect("prepainted doc");
    assert!(
        Arc::ptr_eq(&measured_arc, &prepainted),
        "prepaint without highlights must reuse the exact Arc produced by measure"
    );

    // Prepaint with highlights layers highlights without mutating the cached base geometry.
    let needle_start = source.find("needle").unwrap();
    let hl_json = serde_json::json!([
        {
            "startUtf16": byte_to_utf16(source, needle_start),
            "endUtf16": byte_to_utf16(source, needle_start + 6),
        }
    ])
    .to_string();
    let registry2 = Arc::new(PromptTextRegistry::default());
    let reg2 = registry2.clone();
    let src2: Arc<str> = Arc::from(source);
    let window_handle2 = cx.add_window(move |_window, _cx| NarrowPromptHost {
        tag: 122,
        width: 320.0,
        source: src2,
        tokens: Arc::new(Vec::new()),
        highlights_json: Arc::from(hl_json),
        active_index: 0,
        style,
        registry: reg2,
        layout_cache: Rc::new(RefCell::new(None)),
    });
    let visual2 = VisualTestContext::from_window(window_handle2.into(), cx);
    visual2.run_until_parked();
    let highlighted = registry2.layout_of(122).expect("highlighted doc");
    assert_eq!(highlighted.highlights.len(), 1);
    assert!(
        Arc::ptr_eq(&measured_arc.lines, &highlighted.lines),
        "attach_highlights must share the lines Arc without deep-cloning"
    );
    assert!(
        measured_arc.highlights.is_empty(),
        "cached base geometry must remain free of highlights"
    );
}

fn measure_and_fetch_cached(
    source: &str,
    tokens_json: &str,
    tokens: &[crate::core::ResolvedToken],
    style: &PromptTextStyle,
    default_font: &str,
    offered_w: f32,
) -> (
    react_native_gpui::host_component::MeasuredSize,
    Arc<crate::text_core::LaidOutPrompt>,
) {
    let hash = crate::text_core::prompt_content_hash(source, tokens);
    let mut prop_map = serde_json::Map::new();
    prop_map.insert("source".to_string(), serde_json::json!(source));
    prop_map.insert("tokensJson".to_string(), serde_json::json!(tokens_json));
    prop_map.insert("fontFamily".to_string(), serde_json::json!(style.font_family));
    prop_map.insert("fontSize".to_string(), serde_json::json!(style.font_size));
    prop_map.insert("lineHeight".to_string(), serde_json::json!(style.line_height));
    let props = PaseoPromptTextViewProps::from_json(&prop_map);
    let constraint = react_native_gpui::host_component::MeasureConstraint {
        min_width: 0.0,
        min_height: 0.0,
        max_width: offered_w,
        max_height: f32::INFINITY,
    };
    let measured = <PromptTextView as PaseoPromptTextViewSpec>::measure(&props, &constraint)
        .expect("PromptTextView::measure must return MeasuredSize");
    let key = PromptLayoutKey::new(hash, Some(offered_w), style, default_font);
    let cached = shared_layout_cache()
        .lock()
        .unwrap()
        .get_verified(&key, source, tokens)
        .expect("PromptTextView::measure must populate shared LRU cache");
    (measured, cached)
}

#[gpui::test]
fn measure_ceil_and_pill_shrink_wrap_reuse_cached_layout_at_1x_and_2x(
    cx: &mut TestAppContext,
) {
    cx.update(capture_app_text_system);
    let style = PromptTextStyle {
        font_size: 14.0,
        line_height: 20.0,
        ..Default::default()
    };
    let default_font = effective_default_font_family();
    let offered_w = 772.0;

    // 1. Plain-text prompt under a wide offered width: Yoga shrinks to measured width rounded
    // to physical pixels (no forceCeil on NodeType::Default). Because `measure()` ceils to
    // integer DIPs, both 1x and 2x pixel-grid rounding preserve `width >= laid.width`, reuse
    // the exact cached Arc, and add zero extra wrap lines.
    let plain = "shrink-wrap-1x-2x alpha beta gamma delta epsilon zeta";
    let (plain_measured, plain_arc) =
        measure_and_fetch_cached(plain, "[]", &[], &style, &default_font, offered_w);
    assert_eq!(plain_measured.width, plain_arc.width.ceil().min(offered_w));
    assert!(plain_measured.width >= plain_arc.width);

    for (tag, scale) in [(201, 1.0f32), (202, 2.0f32)] {
        // Simulate right-aligned Yoga rounding: round(x*s) - round((x - w)*s) / s.
        let right_edge = 1000.3f32;
        let rounded_w = ((right_edge * scale).round()
            - ((right_edge - plain_measured.width) * scale).round())
            / scale;
        let reg = Arc::new(PromptTextRegistry::default());
        let reg_w = reg.clone();
        let src: Arc<str> = Arc::from(plain);
        let st = style.clone();
        let wh = cx.add_window(move |_window, _cx| NarrowPromptHost {
            tag,
            width: rounded_w,
            source: src,
            tokens: Arc::new(Vec::new()),
            highlights_json: Arc::from("[]"),
            active_index: -1,
            style: st,
            registry: reg_w,
            layout_cache: Rc::new(RefCell::new(None)),
        });
        let visual = VisualTestContext::from_window(wh.into(), cx);
        visual.run_until_parked();
        let prepainted = reg.layout_of(tag).expect("prepainted plain doc");
        assert!(
            Arc::ptr_eq(&plain_arc, &prepainted),
            "scale {scale}x rounded width {rounded_w} must reuse measured Arc"
        );
        assert_eq!(prepainted.lines.len(), plain_arc.lines.len());
        assert_eq!(prepainted.height, plain_arc.height);
    }

    // 2. Pill prompt wrapped under offered=772px where measured width < 772px and >= MAX_PILL_WIDTH
    // must also reuse the exact cached Arc in prepaint (no duplicate layout / double cache entry).
    let pill_prompt = format!("/delegate shrink-wrap-pill {}", "longword ".repeat(20));
    let pill_json = tokens_json_for(
        &pill_prompt,
        &[("delegate", "command", "/delegate", "/delegate", None)],
    );
    let pill_tokens = resolve_tokens_json(&pill_prompt, &pill_json);
    let (pill_measured, pill_arc) = measure_and_fetch_cached(
        &pill_prompt,
        &pill_json,
        &pill_tokens,
        &style,
        &default_font,
        offered_w,
    );
    assert!(pill_measured.width >= MAX_PILL_WIDTH && pill_measured.width < offered_w);

    let pill_reg = Arc::new(PromptTextRegistry::default());
    let pill_reg_w = pill_reg.clone();
    let pill_src: Arc<str> = Arc::from(pill_prompt.as_str());
    let pill_toks = Arc::new(pill_tokens);
    let pill_wh = cx.add_window(move |_window, _cx| NarrowPromptHost {
        tag: 203,
        width: pill_measured.width,
        source: pill_src,
        tokens: pill_toks,
        highlights_json: Arc::from("[]"),
        active_index: -1,
        style,
        registry: pill_reg_w,
        layout_cache: Rc::new(RefCell::new(None)),
    });
    let pill_visual = VisualTestContext::from_window(pill_wh.into(), cx);
    pill_visual.run_until_parked();
    let pill_prepainted = pill_reg.layout_of(203).expect("prepainted pill doc");
    assert!(
        Arc::ptr_eq(&pill_arc, &pill_prepainted),
        "shrink-wrapped pill prompt at {}px must reuse measured Arc from offered {}px",
        pill_measured.width,
        offered_w
    );
}

#[test]
fn effective_line_height_matches_layout_clamp_and_ignores_end_boundary() {
    let sub_one = PromptTextStyle {
        line_height: 0.5,
        ..Default::default()
    };
    assert_eq!(sub_one.effective_line_height(), 1.0);
    let inf = PromptTextStyle {
        line_height: f32::INFINITY,
        ..Default::default()
    };
    assert_eq!(inf.effective_line_height(), crate::core::DEFAULT_LINE_HEIGHT);
    let nan = PromptTextStyle {
        line_height: f32::NAN,
        ..Default::default()
    };
    assert_eq!(nan.effective_line_height(), crate::core::DEFAULT_LINE_HEIGHT);

    // Custom backend returning `line.len()` as a boundary must not append a trailing empty line.
    struct EndBoundaryBackend;
    impl crate::text_core::LineWrapBackend for EndBoundaryBackend {
        fn wrap_plain_line(&mut self, line: &str, _max_width: f32) -> Vec<usize> {
            vec![line.len()]
        }
        fn measure_chars_width(&mut self, text: &str) -> f32 {
            text.chars().count() as f32 * 10.0
        }
        fn measure_exact_advance(&self, text: &str) -> f32 {
            text.chars().count() as f32 * 10.0
        }
    }
    let mut backend = EndBoundaryBackend;
    let laid = layout_prompt_text_with_wrapper("hello", &[], Vec::new(), 20.0, Some(200.0), &mut backend);
    assert_eq!(laid.lines.len(), 1);
}

#[gpui::test]
fn gpui_line_wrapper_handles_100k_prompt_and_50k_word_with_zero_shape_calls(
    cx: &mut TestAppContext,
) {
    let ts = cx.update(|app| app.text_system().clone());
    let style = PromptTextStyle::default();
    let default_font = effective_default_font_family();

    // 1. 100K-char multi-line / multi-word prompt.
    let mut prompt_100k = String::with_capacity(102_000);
    for i in 0..1_000 {
        prompt_100k.push_str(&format!(
            "line {i:04} alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi\n"
        ));
    }
    let mut backend = GpuiLineWrapBackend::new(
        &ts,
        &style.font_family,
        &default_font,
        style.effective_font_size(),
        style.text_color,
    );
    let t0 = std::time::Instant::now();
    let laid_100k = layout_prompt_text_with_wrapper(
        &prompt_100k,
        &[],
        Vec::new(),
        style.effective_line_height(),
        Some(772.0),
        &mut backend,
    );
    let elapsed_100k = t0.elapsed();
    assert_eq!(backend.exact_advance_calls(), 0);
    assert!(laid_100k.lines.len() >= 1_000);
    assert_eq!(laid_100k.height, laid_100k.lines.len() as f32 * style.effective_line_height());
    let bytes_100k: usize = laid_100k
        .lines
        .iter()
        .flat_map(|line| line.runs.iter())
        .map(|run| run.range().len())
        .sum();
    // Every byte except the 1,000 hard '\n' separators is preserved in runs.
    assert_eq!(bytes_100k + 1_000, prompt_100k.len());

    // 2. 50K-char single unbroken word.
    let word_50k = "x".repeat(50_000);
    let mut backend2 = GpuiLineWrapBackend::new(
        &ts,
        &style.font_family,
        &default_font,
        style.effective_font_size(),
        style.text_color,
    );
    let t1 = std::time::Instant::now();
    let laid_50k = layout_prompt_text_with_wrapper(
        &word_50k,
        &[],
        Vec::new(),
        style.effective_line_height(),
        Some(772.0),
        &mut backend2,
    );
    let elapsed_50k = t1.elapsed();
    assert_eq!(backend2.exact_advance_calls(), 0);
    assert!(laid_50k.lines.len() > 100);
    let bytes_50k: usize = laid_50k
        .lines
        .iter()
        .flat_map(|line| line.runs.iter())
        .map(|run| run.range().len())
        .sum();
    assert_eq!(bytes_50k, word_50k.len());
    eprintln!(
        "gpui_line_wrapper bench: 100k={} lines in {:.2}ms, 50k_word={} lines in {:.2}ms",
        laid_100k.lines.len(),
        elapsed_100k.as_secs_f64() * 1000.0,
        laid_50k.lines.len(),
        elapsed_50k.as_secs_f64() * 1000.0
    );
}

#[gpui::test]
fn inline_pill_alignment_matches_exact_shaped_advance_on_short_and_huge_prompts(
    cx: &mut TestAppContext,
) {
    let ts = cx.update(|app| app.text_system().clone());
    let style = PromptTextStyle::default();
    let default_font = effective_default_font_family();
    let exact_measurer = GpuiTextSystemMeasurer::new(
        &ts,
        &style.font_family,
        style.effective_font_size(),
        style.text_color,
    );

    // Short prompt with kerning-sensitive prefix before inline pills.
    let short = "AVATAR To /plan and @\"src/app.ts\" end";
    let short_tokens = resolve_tokens_json(
        short,
        &tokens_json_for(
            short,
            &[
                ("plan", "command", "/plan", "/plan", None),
                ("src/app.ts", "file", "app.ts", "@\"src/app.ts\"", Some("src/app.ts")),
            ],
        ),
    );
    let mut short_backend = GpuiLineWrapBackend::new(
        &ts,
        &style.font_family,
        &default_font,
        style.effective_font_size(),
        style.text_color,
    );
    let laid_short = layout_prompt_text_with_wrapper(
        short,
        &short_tokens,
        Vec::new(),
        style.effective_line_height(),
        Some(800.0),
        &mut short_backend,
    );
    assert_eq!(laid_short.lines.len(), 1);
    let (pill0_x, _, _, _) = pill_bounds(&laid_short, 0);
    let expected_p0_x = exact_measurer.measure_advance("AVATAR To ");
    assert!(
        (pill0_x - expected_p0_x).abs() < 0.01,
        "short pill 0 x ({pill0_x}) must match exact shaped advance ({expected_p0_x})"
    );
    let (pill1_x, _, _, _) = pill_bounds(&laid_short, 1);
    let pill0_w = pill_bounds(&laid_short, 0).2;
    let expected_p1_x = expected_p0_x + pill0_w + exact_measurer.measure_advance(" and ");
    assert!(
        (pill1_x - expected_p1_x).abs() < 0.01,
        "short pill 1 x ({pill1_x}) must match exact shaped advance ({expected_p1_x})"
    );
    // 1 refine + 1 label call per pill = 4 total exact shape calls.
    assert_eq!(short_backend.exact_advance_calls(), 4);

    // Huge prompt mirroring seq 26293: leading pill + 80K-char unbroken word + mid-line pill after kerning text.
    let huge = format!(
        "/delegate {} \nAVATAR To @\"src/mid.ts\" tail {}",
        "z".repeat(80_000),
        "word ".repeat(4_000)
    );
    let huge_tokens = resolve_tokens_json(
        &huge,
        &tokens_json_for(
            &huge,
            &[
                ("delegate", "command", "/delegate", "/delegate", None),
                ("src/mid.ts", "file", "mid.ts", "@\"src/mid.ts\"", Some("src/mid.ts")),
            ],
        ),
    );
    let mut huge_backend = GpuiLineWrapBackend::new(
        &ts,
        &style.font_family,
        &default_font,
        style.effective_font_size(),
        style.text_color,
    );
    let laid_huge = layout_prompt_text_with_wrapper(
        &huge,
        &huge_tokens,
        Vec::new(),
        style.effective_line_height(),
        Some(772.0),
        &mut huge_backend,
    );
    let (huge_p0_x, _, _, _) = pill_bounds(&laid_huge, 0);
    assert_eq!(huge_p0_x, 0.0);
    let (huge_p1_x, _, _, _) = pill_bounds(&laid_huge, 1);
    assert!(
        (huge_p1_x - expected_p0_x).abs() < 0.01,
        "huge prompt mid-line pill x ({huge_p1_x}) must match exact shaped advance ({expected_p0_x})"
    );
    // Leading pill has no preceding text run (1 label call); mid pill has 1 refine + 1 label = 3 total calls!
    assert_eq!(huge_backend.exact_advance_calls(), 3);
    let huge_bytes: usize = laid_huge
        .lines
        .iter()
        .flat_map(|line| line.runs.iter())
        .map(|run| run.range().len())
        .sum();
    assert_eq!(huge_bytes + 1, huge.len());
}

#[gpui::test]
fn plain_text_and_inline_pill_glyphs_share_identical_baseline_on_single_and_multi_line_prompts(
    cx: &mut TestAppContext,
) {
    let font_size = 15.0f32;
    let lh = 21.0f32;
    let text_color: gpui::Hsla = gpui::rgba(0xfafafaff).into();
    let accent_fg: gpui::Hsla = gpui::rgba(0x7ccba0ff).into();
    let file_fg: gpui::Hsla = gpui::rgba(0x93c5fdff).into();
    let ref_color: gpui::Hsla = gpui::rgba(0xffaa33ff).into();

    let mut style = PromptTextStyle {
        font_family: "normal".to_string(),
        font_size,
        line_height: lh,
        text_color,
        ..Default::default()
    };
    style.pill_theme.accent_fg = accent_fg;
    style.pill_theme.file_fg = file_fg;

    // Host renders `PromptTextElement` beside a standard GPUI text sibling inside an underlined
    // container so GPUI's own `ShapedLine::paint` and `WrappedLine::paint` emit real scene
    // underlines at `origin.y + (line_height - ascent - descent)/2 + ascent + descent * k`
    // (observed directly via `window.painted_underlines()` with zero test-only paint hooks).
    struct UnderlinedBaselineHost {
        tag: i32,
        width: f32,
        source: Arc<str>,
        tokens: Arc<Vec<crate::core::ResolvedToken>>,
        highlights_json: Arc<str>,
        active_index: i32,
        style: PromptTextStyle,
        registry: Arc<PromptTextRegistry>,
        layout_cache: Rc<RefCell<Option<crate::prompt_text::CachedLayout>>>,
        ref_color: gpui::Hsla,
    }

    impl Render for UnderlinedBaselineHost {
        fn render(
            &mut self,
            _window: &mut Window,
            cx: &mut gpui::Context<Self>,
        ) -> impl IntoElement {
            let ts = cx.text_system().clone();
            let resolved_font = react_native_gpui::host_component::resolve_font(
                &self.style.font_family,
                &effective_default_font_family(),
            );
            div()
                .flex()
                .flex_row()
                .underline()
                .w(px(self.width + 200.0))
                .h(px(120.0))
                .child(
                    div().w(px(self.width)).h(px(120.0)).child(PromptTextElement {
                        tag: self.tag,
                        source: self.source.clone(),
                        tokens: self.tokens.clone(),
                        content_hash: crate::text_core::prompt_content_hash(
                            &self.source,
                            &self.tokens,
                        ),
                        highlights_json: self.highlights_json.clone(),
                        active_index: self.active_index,
                        style: self.style.clone(),
                        registry: self.registry.clone(),
                        text_system: ts,
                        layout_cache: self.layout_cache.clone(),
                    }),
                )
                .child(
                    div()
                        .w(px(200.0))
                        .h(px(120.0))
                        .font(resolved_font)
                        .text_size(px(self.style.effective_font_size()))
                        .line_height(px(self.style.effective_line_height()))
                        .text_color(self.ref_color)
                        .child("epic"),
                )
        }
    }

    fn collect_scene_underlines(
        scene: &gpui::Scene,
        scale: f32,
        out: &mut Vec<(f32, f32, f32, gpui::Hsla)>,
    ) {
        for u in &scene.underlines {
            out.push((
                u.bounds.origin.x.0 / scale,
                u.bounds.origin.y.0 / scale,
                u.bounds.size.width.0 / scale,
                u.color,
            ));
        }
        // `gpui-fast` splits rounded `overflow_hidden()` subtrees (such as pill bodies) into
        // `tile_size == 0` clip-group `LayerFrame` scenes whose coordinates stay in window space.
        for frame in &scene.layers.frames {
            if frame.tile_size == 0 {
                if let Some(child) = frame.content.scene() {
                    collect_scene_underlines(child, scale, out);
                }
            }
        }
    }

    // 1. Verify `build_pill_content` applies the resolved GPUI font (never raw `"normal"`).
    let expected_font = react_native_gpui::host_component::resolve_font(
        &style.font_family,
        &effective_default_font_family(),
    );
    assert_ne!(
        expected_font.family.as_ref(),
        "normal",
        "resolve_font must normalize CSS 'normal' to the platform default font"
    );

    // 2. Single-line exact repro: `/plan epic` alongside a standard GPUI text sibling at y=0.
    let single_src = "/plan epic";
    let single_tokens = resolve_tokens_json(
        single_src,
        &tokens_json_for(single_src, &[("plan", "command", "/plan", "/plan", None)]),
    );
    let single_reg = Arc::new(PromptTextRegistry::default());
    let single_window = cx.add_window({
        let reg = single_reg.clone();
        let st = style.clone();
        move |_window, _cx| UnderlinedBaselineHost {
            tag: 301,
            width: 400.0,
            source: Arc::from(single_src),
            tokens: Arc::new(single_tokens),
            highlights_json: Arc::from("[]"),
            active_index: -1,
            style: st,
            registry: reg,
            layout_cache: Rc::new(RefCell::new(None)),
            ref_color,
        }
    });
    let single_visual = VisualTestContext::from_window(single_window.into(), cx);
    single_visual.run_until_parked();

    {
        let doc = single_reg.layout_of(301).expect("mounted single-line prompt");
        let mut pill_el = crate::prompt_text::build_pill_content(
            301,
            &doc,
            &style,
            single_reg.selection(),
            0,
            400.0,
        )
        .expect("pill element");
        let pill_div = pill_el
            .downcast_mut::<gpui::Stateful<gpui::Div>>()
            .expect("pill wrapper should be Stateful<Div>");
        assert_eq!(
            pill_div.style().text.font_family.as_deref(),
            Some(expected_font.family.as_ref()),
            "pill wrapper must apply resolved font family instead of raw style.font_family"
        );
    }

    let (single_underlines, single_quads) = single_window
        .update(cx, |_, window, _| {
            let scale = window.scale_factor();
            let mut underlines = Vec::new();
            collect_scene_underlines(window.painted_scene(), scale, &mut underlines);
            let quads: Vec<(f32, f32, f32, f32, gpui::Background)> = window
                .painted_quads()
                .into_iter()
                .map(|q| {
                    (
                        q.bounds.origin.x.0 / scale,
                        q.bounds.origin.y.0 / scale,
                        q.bounds.size.width.0 / scale,
                        q.bounds.size.height.0 / scale,
                        q.background,
                    )
                })
                .collect();
            (underlines, quads)
        })
        .unwrap();

    let plain_y = single_underlines
        .iter()
        .find(|(_, _, _, c)| *c == text_color)
        .map(|(_, y, _, _)| *y)
        .expect("expected painted plain text underline from ShapedLine::paint");
    let pill_y = single_underlines
        .iter()
        .find(|(_, _, _, c)| *c == accent_fg)
        .map(|(_, y, _, _)| *y)
        .expect("expected painted /plan pill underline inside rounded-clip layer");
    let ref_y = single_underlines
        .iter()
        .find(|(_, _, _, c)| *c == ref_color)
        .map(|(_, y, _, _)| *y)
        .expect("expected painted standard GPUI text underline");

    // Plain text rendered by `ShapedLine::paint` must land at the exact same vertical baseline
    // as both the `/plan` pill label and the standard GPUI text sibling.
    assert!(
        (plain_y - pill_y).abs() < 0.01,
        "rendered plain text underline y ({plain_y}) must match /plan pill underline y ({pill_y})"
    );
    assert!(
        (plain_y - ref_y).abs() < 0.01,
        "rendered plain text underline y ({plain_y}) must match standard GPUI text underline y ({ref_y})"
    );

    // Pill chip quad must sit symmetrically centered inside [0, lh].
    let accent_bg = gpui::Background::from(style.pill_theme.accent_bg);
    let (_, pill_box_y, _, pill_box_h, _) = single_quads
        .iter()
        .find(|(_, _, _, _, bg)| *bg == accent_bg)
        .copied()
        .expect("expected /plan pill background quad");
    assert!(
        (pill_box_y - (lh - pill_box_h) * 0.5).abs() < 0.01,
        "pill chip top ({pill_box_y}) must center pill height ({pill_box_h}) inside line_height ({lh})"
    );

    // 3. Multi-line prompt with command, file, and skill pills + Chat Find highlights on both lines.
    let multi_src = "/plan epic\nCheck @\"src/file.ts\" /delegate go!";
    let multi_tokens = resolve_tokens_json(
        multi_src,
        &tokens_json_for(
            multi_src,
            &[
                ("plan", "command", "/plan", "/plan", None),
                ("src/file.ts", "file", "file.ts", "@\"src/file.ts\"", Some("src/file.ts")),
                ("delegate", "skill", "/delegate", "/delegate", None),
            ],
        ),
    );
    let epic_start = multi_src.find("epic").unwrap();
    let go_start = multi_src.find("go!").unwrap();
    let multi_hl_json = serde_json::json!([
        {
            "startUtf16": byte_to_utf16(multi_src, epic_start),
            "endUtf16": byte_to_utf16(multi_src, epic_start + 4),
        },
        {
            "startUtf16": byte_to_utf16(multi_src, go_start),
            "endUtf16": byte_to_utf16(multi_src, go_start + 3),
        },
    ])
    .to_string();

    let multi_reg = Arc::new(PromptTextRegistry::default());
    let multi_window = cx.add_window({
        let reg = multi_reg.clone();
        let st = style.clone();
        move |_window, _cx| UnderlinedBaselineHost {
            tag: 302,
            width: 500.0,
            source: Arc::from(multi_src),
            tokens: Arc::new(multi_tokens),
            highlights_json: Arc::from(multi_hl_json),
            active_index: 1,
            style: st,
            registry: reg,
            layout_cache: Rc::new(RefCell::new(None)),
            ref_color,
        }
    });
    let multi_visual = VisualTestContext::from_window(multi_window.into(), cx);
    multi_visual.run_until_parked();

    let (multi_underlines, multi_quads) = multi_window
        .update(cx, |_, window, _| {
            let scale = window.scale_factor();
            let mut raw = Vec::new();
            collect_scene_underlines(window.painted_scene(), scale, &mut raw);
            let underlines: Vec<(f32, gpui::Hsla)> = raw.into_iter().map(|(_, y, _, c)| (y, c)).collect();
            let quads: Vec<(f32, f32, gpui::Background)> = window
                .painted_quads()
                .into_iter()
                .map(|q| (q.bounds.origin.y.0 / scale, q.bounds.size.height.0 / scale, q.background))
                .collect();
            (underlines, quads)
        })
        .unwrap();

    let line0_plain_y = multi_underlines
        .iter()
        .find(|(y, c)| *c == text_color && *y < lh)
        .map(|(y, _)| *y)
        .expect("line 0 plain text underline");
    let line0_pill_y = multi_underlines
        .iter()
        .find(|(y, c)| *c == accent_fg && *y < lh)
        .map(|(y, _)| *y)
        .expect("line 0 /plan pill underline");
    let line1_plain_ys: Vec<f32> = multi_underlines
        .iter()
        .filter(|(y, c)| *c == text_color && *y >= lh)
        .map(|(y, _)| *y)
        .collect();
    let line1_file_pill_y = multi_underlines
        .iter()
        .find(|(y, c)| *c == file_fg && *y >= lh)
        .map(|(y, _)| *y)
        .expect("line 1 file pill underline");
    let line1_skill_pill_y = multi_underlines
        .iter()
        .find(|(y, c)| *c == accent_fg && *y >= lh)
        .map(|(y, _)| *y)
        .expect("line 1 /delegate pill underline");

    assert!(!line1_plain_ys.is_empty(), "expected line 1 plain text underlines");
    assert!(
        (line0_plain_y - line0_pill_y).abs() < 0.01,
        "line 0 plain ({line0_plain_y}) must match line 0 pill ({line0_pill_y})"
    );
    for plain_y in &line1_plain_ys {
        assert!(
            (*plain_y - line1_file_pill_y).abs() < 0.01,
            "line 1 plain ({plain_y}) must match line 1 file pill ({line1_file_pill_y})"
        );
        assert!(
            (*plain_y - line1_skill_pill_y).abs() < 0.01,
            "line 1 plain ({plain_y}) must match line 1 skill pill ({line1_skill_pill_y})"
        );
    }
    assert!(
        ((line1_plain_ys[0] - line0_plain_y) - lh).abs() < 0.01,
        "line 1 baseline must step by exact line_height ({lh}), got {}",
        line1_plain_ys[0] - line0_plain_y
    );

    // Search highlights on line 0 (`epic`) and line 1 (`go!`) must span [row_y, row_y + lh].
    let match_bg = gpui::Background::from(style.pill_theme.match_bg);
    let active_bg = gpui::Background::from(style.pill_theme.active_match_bg);
    assert!(
        multi_quads
            .iter()
            .any(|(y, h, bg)| (*y - 0.0).abs() < 0.01 && (*h - lh).abs() < 0.01 && *bg == match_bg),
        "line 0 match highlight must span [0, {lh}]"
    );
    assert!(
        multi_quads
            .iter()
            .any(|(y, h, bg)| (*y - lh).abs() < 0.01 && (*h - lh).abs() < 0.01 && *bg == active_bg),
        "line 1 active highlight must span [{lh}, {}]",
        lh * 2.0
    );
}

#[test]
fn kerning_tight_pill_label_width_covers_line_wrapper_sum_without_truncation() {
    // Models a kerning-tight label like `/plan` where shaped advance (33.2px) is narrower than
    // GPUI `LineWrapper::truncate_line`'s unkerned char-width sum (34.4px). Pill width must
    // cover the ceiled max (35px) + horizontal padding so `text_ellipsis()` never fires.
    struct KerningTightLabelBackend;
    impl crate::text_core::LineWrapBackend for KerningTightLabelBackend {
        fn wrap_plain_line(&mut self, _line: &str, _max_width: f32) -> Vec<usize> {
            Vec::new()
        }
        fn measure_chars_width(&mut self, text: &str) -> f32 {
            if text == "/plan" {
                34.4
            } else {
                text.chars().count() as f32 * 8.0
            }
        }
        fn measure_exact_advance(&self, text: &str) -> f32 {
            if text == "/plan" {
                33.2
            } else {
                text.chars().count() as f32 * 8.0
            }
        }
    }

    let source = "/plan epic";
    let tokens = resolve_tokens_json(
        source,
        &tokens_json_for(source, &[("plan", "command", "/plan", "/plan", None)]),
    );
    let mut backend = KerningTightLabelBackend;
    let laid = layout_prompt_text_with_wrapper(source, &tokens, Vec::new(), 21.0, Some(400.0), &mut backend);
    let (_, _, pill_w, _) = pill_bounds(&laid, 0);
    let expected = PILL_PADDING_X * 2.0 + 35.0;
    assert_eq!(
        pill_w, expected,
        "pill width ({pill_w}) must cover ceiled max(shaped, char_sum) + padding ({expected})"
    );
}
