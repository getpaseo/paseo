//! Unit and headless `#[gpui::test]` suite for `rn-gpui-rich-prompt`.

use std::cell::RefCell;
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::atomic::{AtomicU64, Ordering};

use gpui::{
    AppContext as _, ClipboardEntry, ClipboardItem, ClipboardString, Entity,
    EntityInputHandler as _, ExternalPaths, Image, ImageFormat, IntoElement, ParentElement as _,
    Render, Styled as _, TestAppContext, VisualTestContext, Window, div, px,
};
use gpui_base::actions::SelectLeft;
use gpui_base::input::{Backspace, Copy, Cut, Delete, MoveLeft, MoveRight, Redo, Undo};

use crate::core::{
    KeyInput, MAX_PILL_WIDTH, PendingPaste, PillKind, PreCompositionSnapshot, ReservedKey,
    byte_to_utf16, canonical_event_key, compute_intrinsic_height, compute_row_bounds,
    detect_single_token_splice, is_ime_cancel_deletion, local_file_from_path, parse_css_color,
    parse_reserved_keys, resolve_tokens_json, should_capture_key, utf16_to_byte,
    write_temp_clipboard_image,
};
use crate::editor::{EditorConfig, EditorOutput, PromptEditorSurface};
use crate::file_icons::file_icon_svg;
use crate::pills::{PillTheme, cached_file_icon, pill_height, render_paseo_pill};

static TEST_DIR_COUNTER: AtomicU64 = AtomicU64::new(1);

fn unique_temp_dir(label: &str) -> PathBuf {
    let id = TEST_DIR_COUNTER.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!(
        "paseo-rich-prompt-test-{label}-{}-{id}",
        std::process::id()
    ))
}

fn token_json(id: &str, kind: &str, label: &str, text: &str, start_text: &str) -> String {
    let start_utf16 = start_text.encode_utf16().count();
    let end_utf16 = start_utf16 + text.encode_utf16().count();
    serde_json::json!([{
        "id": id,
        "kind": kind,
        "label": label,
        "text": text,
        "startUtf16": start_utf16,
        "endUtf16": end_utf16,
    }])
    .to_string()
}

fn tokens_json_for(source: &str, items: &[(&str, &str, &str, &str)]) -> String {
    let mut cursor = 0usize;
    let mut specs = Vec::new();
    for &(id, kind, label, needle) in items {
        let rel = source[cursor..]
            .find(needle)
            .unwrap_or_else(|| panic!("needle {needle:?} not found in {source:?} from {cursor}"));
        let byte_start = cursor + rel;
        let byte_end = byte_start + needle.len();
        cursor = byte_end;
        specs.push(serde_json::json!({
            "id": id,
            "kind": kind,
            "label": label,
            "text": needle,
            "startUtf16": byte_to_utf16(source, byte_start),
            "endUtf16": byte_to_utf16(source, byte_end),
        }));
    }
    serde_json::Value::Array(specs).to_string()
}

struct TestHarness {
    surface: Entity<PromptEditorSurface>,
    events: Rc<RefCell<Vec<EditorOutput>>>,
    temp_dir: PathBuf,
    visual: VisualTestContext,
}

struct RootView(Entity<PromptEditorSurface>);

impl Render for RootView {
    fn render(
        &mut self,
        _window: &mut Window,
        _cx: &mut gpui::Context<Self>,
    ) -> impl IntoElement {
        div().w(px(500.0)).h(px(400.0)).child(self.0.clone())
    }
}

impl TestHarness {
    fn build(cx: &mut TestAppContext, config: EditorConfig) -> Self {
        let events = Rc::new(RefCell::new(Vec::new()));
        let sink = events.clone();
        let emit = Rc::new(move |output: EditorOutput| {
            sink.borrow_mut().push(output);
        });
        let temp_dir = unique_temp_dir("harness");
        let dir_clone = temp_dir.clone();
        let surface_slot: Rc<RefCell<Option<Entity<PromptEditorSurface>>>> =
            Rc::new(RefCell::new(None));
        let slot_for_window = surface_slot.clone();
        let window_handle = cx.add_window(move |window, cx| {
            let entity = cx.new(|cx| {
                PromptEditorSurface::with_paste_dir(config, emit, dir_clone, window, cx)
            });
            slot_for_window.replace(Some(entity.clone()));
            RootView(entity)
        });
        let visual = VisualTestContext::from_window(window_handle.into(), cx);
        visual.run_until_parked();
        let surface = surface_slot
            .borrow_mut()
            .take()
            .expect("surface entity initialized");
        Self {
            surface,
            events,
            temp_dir,
            visual,
        }
    }

    fn focus(&mut self) {
        let surface = self.surface.clone();
        self.visual.update(|window, cx| {
            surface.update(cx, |s, cx| s.focus(window, cx));
        });
        self.visual.run_until_parked();
    }

    fn text(&self) -> String {
        self.surface
            .read_with(&self.visual, |s, cx| s.textarea().read(cx).value().to_string())
    }

    fn token_count(&self) -> usize {
        self.surface
            .read_with(&self.visual, |s, cx| s.textarea().read(cx).tokens().len())
    }

    fn token_labels(&self) -> Vec<String> {
        self.surface.read_with(&self.visual, |s, cx| {
            s.textarea()
                .read(cx)
                .tokens()
                .iter()
                .map(|t| t.token().label().as_ref().to_string())
                .collect()
        })
    }

    fn selection_bytes(&self) -> std::ops::Range<usize> {
        self.surface.read_with(&self.visual, |s, cx| {
            s.textarea().read(cx).selected_range()
        })
    }

    fn wrap_rows(&self) -> usize {
        self.surface.read_with(&self.visual, |s, cx| {
            s.textarea().read(cx).display_map().wrap_row_count()
        })
    }

    fn intrinsic_height(&self) -> f32 {
        self.surface
            .read_with(&self.visual, |s, cx| s.current_intrinsic_height(cx))
    }

    fn clear_events(&self) {
        self.events.borrow_mut().clear();
    }

    fn take_events(&self) -> Vec<EditorOutput> {
        std::mem::take(&mut *self.events.borrow_mut())
    }

    fn type_text(&mut self, text: &str) {
        let surface = self.surface.clone();
        self.visual.update(|window, cx| {
            surface.update(cx, |s, cx| {
                s.textarea().update(cx, |state, cx| {
                    state.replace_text_in_range(None, text, window, cx);
                });
            });
        });
        self.visual.run_until_parked();
    }

    fn undo(&mut self) {
        self.dispatch(Undo);
    }

    fn redo(&mut self) {
        self.dispatch(Redo);
    }

    fn dispatch<A: gpui::Action>(&mut self, action: A) {
        let surface = self.surface.clone();
        self.visual.update(|window, cx| {
            let focus = surface.read(cx).focus_handle(cx);
            focus.dispatch_action(&action, window, cx);
        });
        self.visual.run_until_parked();
    }

    fn simulate_key(&mut self, keystroke: &str) {
        self.visual.simulate_keystrokes(keystroke);
        self.visual.run_until_parked();
    }

    fn replace_text(&mut self, text: &str, tokens_json: &str, start: i32, end: i32, undoable: bool) {
        let surface = self.surface.clone();
        self.visual.update(|window, cx| {
            surface.update(cx, |s, cx| {
                s.replace_text(text, tokens_json, start, end, undoable, window, cx);
            });
        });
        self.visual.run_until_parked();
    }

    fn set_tokens(&mut self, expected_text: &str, tokens_json: &str) {
        let surface = self.surface.clone();
        self.visual.update(|window, cx| {
            surface.update(cx, |s, cx| {
                s.set_tokens(expected_text, tokens_json, window, cx);
            });
        });
        self.visual.run_until_parked();
    }

    fn set_selection_utf16(&mut self, start: i32, end: i32) {
        let surface = self.surface.clone();
        self.visual.update(|_window, cx| {
            surface.update(cx, |s, cx| {
                s.set_selection_utf16(start, end, cx);
            });
        });
        self.visual.run_until_parked();
    }

    fn apply_paste(&mut self, paste_seq: i32, text: &str) {
        let surface = self.surface.clone();
        self.visual.update(|window, cx| {
            surface.update(cx, |s, cx| {
                s.apply_paste(paste_seq, text, window, cx);
            });
        });
        self.visual.run_until_parked();
    }

    fn reset(&mut self, text: &str, tokens_json: &str) {
        let surface = self.surface.clone();
        self.visual.update(|window, cx| {
            surface.update(cx, |s, cx| {
                s.reset(text, tokens_json, window, cx);
            });
        });
        self.visual.run_until_parked();
    }

    fn is_focused(&mut self) -> bool {
        let surface = self.surface.clone();
        self.visual
            .update(|window, cx| surface.read(cx).focus_handle(cx).is_focused(window))
    }
}

impl Drop for TestHarness {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.temp_dir);
    }
}

// ---------- Pure core unit tests ----------

#[test]
fn utf16_roundtrip_handles_emoji_and_cjk() {
    let text = "hi 👋 世界 @\"a.ts\"";
    for (byte_idx, _) in text.char_indices() {
        let u16_off = byte_to_utf16(text, byte_idx);
        assert_eq!(utf16_to_byte(text, u16_off), byte_idx);
    }
    assert_eq!(byte_to_utf16(text, text.len()), text.encode_utf16().count());
    assert_eq!(utf16_to_byte(text, 999), text.len());
}

#[test]
fn resolve_tokens_drops_mismatched_and_overlapping_spans() {
    let source = "/plan @\"a.ts\" /gpui";
    let json = serde_json::json!([
        { "id": "plan", "kind": "command", "label": "/plan", "text": "/plan", "startUtf16": 0, "endUtf16": 5 },
        { "id": "bad", "kind": "file", "label": "bad", "text": "WRONG", "startUtf16": 6, "endUtf16": 13 },
        { "id": "overlap", "kind": "skill", "label": "/plan", "text": "/plan", "startUtf16": 0, "endUtf16": 5 },
        { "id": "gpui", "kind": "skill", "label": "/gpui", "text": "/gpui", "startUtf16": 14, "endUtf16": 19 }
    ])
    .to_string();
    let resolved = resolve_tokens_json(source, &json);
    assert_eq!(resolved.len(), 2);
    assert_eq!(resolved[0].encoded_id, "command:plan");
    assert_eq!(resolved[1].encoded_id, "skill:gpui");
}

#[test]
fn token_id_prefix_cannot_override_declared_pill_kind() {
    let source = "@\"README.md\"";
    let json = serde_json::json!([
        { "id": "skill:readme", "kind": "file", "label": "README.md", "text": source, "startUtf16": 0, "endUtf16": source.len() }
    ])
    .to_string();
    let resolved = resolve_tokens_json(source, &json);
    assert_eq!(resolved.len(), 1);
    assert_eq!(resolved[0].kind, PillKind::File);
    assert_eq!(resolved[0].encoded_id, "file:skill:readme");
    assert_eq!(PillKind::from_token_id(&resolved[0].encoded_id), PillKind::File);
}

#[test]
fn single_token_splice_rejects_removed_or_modified_surviving_tokens() {
    let old = "@a @b";
    let old_tokens = resolve_tokens_json(old, &tokens_json_for(old, &[("a", "skill", "@a", "@a")]));
    let new = "@a @bee ";
    let new_tokens =
        resolve_tokens_json(new, &tokens_json_for(new, &[("bee", "skill", "@bee", "@bee")]));
    assert!(
        detect_single_token_splice(old, &old_tokens, new, &new_tokens).is_none(),
        "must not take single-token splice when caller dropped surviving @a token"
    );
}

#[test]
fn single_token_splice_detects_autocomplete_with_trailing_space() {
    let old = "Hello @app";
    let new = "Hello @\"src/app.ts\" ";
    let new_tokens = resolve_tokens_json(
        new,
        &tokens_json_for(new, &[("src/app.ts", "file", "app.ts", "@\"src/app.ts\"")]),
    );
    let splice = detect_single_token_splice(old, &[], new, &new_tokens)
        .expect("should detect single-token splice");
    assert_eq!(&old[splice.old_range], "@app");
    assert_eq!(splice.token.encoded_id, "file:src/app.ts");
    assert_eq!(splice.trailing_text, " ");
}

#[test]
fn reserved_key_matching_respects_modifiers_and_passes_shift_enter() {
    let reserved = parse_reserved_keys(&[
        "Mod+Enter".into(),
        "ArrowUp".into(),
        "ArrowDown".into(),
        "Tab".into(),
        "Escape".into(),
    ]);
    assert!(reserved.contains(&ReservedKey::ModEnter));
    // Shift+Enter never captured even when reserveEnter is true.
    assert!(!should_capture_key(
        KeyInput {
            key: "enter",
            shift: true,
            alt: false,
            ctrl: false,
            meta: false,
            is_macos: true,
        },
        &reserved,
        true
    ));
    // Plain Enter captured when reserveEnter is true.
    assert!(should_capture_key(
        KeyInput {
            key: "enter",
            shift: false,
            alt: false,
            ctrl: false,
            meta: false,
            is_macos: false,
        },
        &reserved,
        true
    ));
    // Mod+Enter uses meta on macOS, ctrl elsewhere.
    assert!(should_capture_key(
        KeyInput {
            key: "enter",
            shift: false,
            alt: false,
            ctrl: false,
            meta: true,
            is_macos: true,
        },
        &reserved,
        false
    ));
    assert!(should_capture_key(
        KeyInput {
            key: "enter",
            shift: false,
            alt: false,
            ctrl: true,
            meta: false,
            is_macos: false,
        },
        &reserved,
        false
    ));
    assert!(!should_capture_key(
        KeyInput {
            key: "enter",
            shift: false,
            alt: false,
            ctrl: false,
            meta: true,
            is_macos: false,
        },
        &reserved,
        false
    ));
    assert_eq!(canonical_event_key("up"), "ArrowUp");
    assert_eq!(canonical_event_key("down"), "ArrowDown");
    assert_eq!(canonical_event_key("enter"), "Enter");
}

#[test]
fn file_icons_are_desaturated_and_match_paseo_palette() {
    let (ts_key, ts_svg) = file_icon_svg("index.ts");
    assert_eq!(ts_key, "typescript");
    assert!(
        ts_svg.contains("#4a87b6"),
        "expected OKLab 0.65 toned TS blue, got {ts_svg}"
    );
    let (tsx_key, _) = file_icon_svg("App.tsx");
    assert_eq!(tsx_key, "react_ts");
    let (rs_key, rs_svg) = file_icon_svg("editor.rs");
    assert_eq!(rs_key, "rust");
    assert!(rs_svg.contains("#e2866a"));
    let (md_key, md_svg) = file_icon_svg("README.md");
    assert_eq!(md_key, "markdown");
    assert!(md_svg.contains("#6ba4d7"));
    let (fallback_key, _) = file_icon_svg("Makefile");
    assert_eq!(fallback_key, "_default");
}

#[test]
fn color_and_height_helpers_work() {
    assert_eq!(parse_css_color("#fff"), Some([255, 255, 255, 255]));
    assert_eq!(parse_css_color("#4ade80"), Some([0x4a, 0xde, 0x80, 0xff]));
    assert_eq!(
        parse_css_color("rgba(255, 255, 255, 0.5)"),
        Some([255, 255, 255, 128])
    );
    assert_eq!(parse_css_color("rgb(10, 20, 30)"), Some([10, 20, 30, 255]));
    assert_eq!(compute_row_bounds(32.0, 132.0, 20.0, 6.0), (1, 6));
    assert_eq!(
        compute_intrinsic_height(4, 20.0, 6.0, 32.0, 132.0, false),
        92.0
    );
    assert_eq!(
        compute_intrinsic_height(10, 20.0, 6.0, 32.0, 132.0, false),
        132.0
    );
    assert_eq!(
        compute_intrinsic_height(10, 20.0, 6.0, 32.0, 132.0, true),
        212.0
    );
}

#[test]
fn pending_paste_guard_and_temp_image_helper() {
    let pending = PendingPaste {
        seq: 3,
        doc_revision: 7,
        doc_text: "hello".into(),
        doc_selection: 5..5,
    };
    assert!(pending.matches(3, 7, "hello", &(5..5)));
    assert!(!pending.matches(2, 7, "hello", &(5..5)));
    assert!(!pending.matches(3, 8, "hello", &(5..5)));
    assert!(!pending.matches(3, 7, "hello!", &(5..5)));
    assert!(!pending.matches(3, 7, "hello", &(0..5)));

    let dir = unique_temp_dir("paste-helper");
    let png = [0x89u8, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    let (path, info) =
        write_temp_clipboard_image(&dir, &png, "png", "image/png").expect("write temp png");
    assert!(path.exists());
    assert!(info.uri.starts_with("file://"));
    assert!(info.file_name.ends_with(".png"));
    assert_eq!(info.file_size, png.len() as f64);
    assert_eq!(info.mime_type, "image/png");
    let from_disk = local_file_from_path(&path);
    assert_eq!(from_disk.file_size, png.len() as f64);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn ime_cancel_deletion_predicate_matches_only_exact_selection_drop() {
    let pre = PreCompositionSnapshot {
        text: "Check @\"src/next.ts\" with /gpui".into(),
        tokens: Vec::new(),
        selection: 6..20,
    };
    assert!(is_ime_cancel_deletion(&pre, "Check  with /gpui", &(6..6)));
    assert!(!is_ime_cancel_deletion(&pre, "Check 漢字 with /gpui", &(12..12)));
    assert!(!is_ime_cancel_deletion(&pre, "Check  with /gpui", &(7..7)));
}

// ---------- Headless #[gpui::test] integration tests ----------

#[gpui::test]
fn pills_render_all_three_kinds_with_zero_line_height_inflation(cx: &mut TestAppContext) {
    let plain_text = "Line one\nLine two\nLine three";
    let plain = TestHarness::build(
        cx,
        EditorConfig {
            initial_text: plain_text.into(),
            min_height: 32.0,
            max_height: 200.0,
            line_height: 20.0,
            ..Default::default()
        },
    );

    let rich_text = "/plan inspect @\"packages/app/src/very-long-component-filename-for-truncation.tsx\"\nsecond line @\"src/main.rs\"\nthird line /gpui";
    let rich_tokens = tokens_json_for(
        rich_text,
        &[
            ("plan", "command", "/plan", "/plan"),
            (
                "packages/app/src/very-long-component-filename-for-truncation.tsx",
                "file",
                "very-long-component-filename-for-truncation.tsx",
                "@\"packages/app/src/very-long-component-filename-for-truncation.tsx\"",
            ),
            ("src/main.rs", "file", "main.rs", "@\"src/main.rs\""),
            ("gpui", "skill", "/gpui", "/gpui"),
        ],
    );
    let rich = TestHarness::build(
        cx,
        EditorConfig {
            initial_text: rich_text.into(),
            initial_tokens_json: rich_tokens,
            min_height: 32.0,
            max_height: 200.0,
            line_height: 20.0,
            ..Default::default()
        },
    );

    assert_eq!(rich.token_count(), 4);
    assert_eq!(plain.wrap_rows(), 3);
    assert_eq!(rich.wrap_rows(), 3);
    assert_eq!(plain.intrinsic_height(), rich.intrinsic_height());
    assert_eq!(pill_height(px(20.0)), px(18.0));

    // Icon cache returns the same Arc for repeated lookups of the same extension.
    let icon_a = cached_file_icon("foo.ts");
    let icon_b = cached_file_icon("bar.ts");
    assert!(std::sync::Arc::ptr_eq(&icon_a, &icon_b));

    // Constructing all 3 pill kinds (selected and unselected, long basename) succeeds cleanly.
    let theme = PillTheme::default();
    let _ = render_paseo_pill(
        PillKind::File,
        "very-long-component-filename-for-truncation.tsx",
        true,
        px(20.0),
        px(MAX_PILL_WIDTH),
        &theme,
    );
    let _ = render_paseo_pill(PillKind::Command, "/plan", false, px(20.0), px(220.0), &theme);
    let _ = render_paseo_pill(PillKind::Skill, "/gpui", true, px(20.0), px(220.0), &theme);
}

#[gpui::test]
fn atomic_pill_caret_stepping_delete_copy_cut_and_undo(cx: &mut TestAppContext) {
    let source = "/plan @\"src/app.ts\" end";
    let tokens = tokens_json_for(
        source,
        &[
            ("plan", "command", "/plan", "/plan"),
            ("src/app.ts", "file", "app.ts", "@\"src/app.ts\""),
        ],
    );
    let mut h = TestHarness::build(
        cx,
        EditorConfig {
            initial_text: source.into(),
            initial_tokens_json: tokens,
            ..Default::default()
        },
    );
    h.focus();

    // Place caret right before the file pill (index 6) and step right over the entire pill atomically.
    h.set_selection_utf16(6, 6);
    h.dispatch(MoveRight);
    assert_eq!(h.selection_bytes(), 19..19);

    // Step left back over the pill atomically.
    h.dispatch(MoveLeft);
    assert_eq!(h.selection_bytes(), 6..6);

    // Select left? No — move past pill, Shift+Left selects the whole pill atomically.
    h.dispatch(MoveRight);
    h.dispatch(SelectLeft);
    assert_eq!(h.selection_bytes(), 6..19);

    // Copy copies exact raw source.
    h.dispatch(Copy);
    let copied = h
        .visual
        .read_from_clipboard()
        .and_then(|item| item.text())
        .unwrap_or_default();
    assert_eq!(copied, "@\"src/app.ts\"");

    // Cut removes the pill atomically and places raw source on clipboard; Undo restores pill.
    h.dispatch(Cut);
    assert_eq!(h.text(), "/plan  end");
    assert_eq!(h.token_count(), 1);
    h.undo();
    assert_eq!(h.text(), source);
    assert_eq!(h.token_count(), 2);

    // Backspace from end of pill deletes the whole pill in one press.
    h.set_selection_utf16(19, 19);
    h.dispatch(Backspace);
    assert_eq!(h.text(), "/plan  end");
    h.undo();
    assert_eq!(h.text(), source);

    // Forward Delete from start of pill deletes the whole pill in one press.
    h.set_selection_utf16(6, 6);
    h.dispatch(Delete);
    assert_eq!(h.text(), "/plan  end");
    h.undo();
    assert_eq!(h.text(), source);
}

#[gpui::test]
fn replace_text_non_undoable_rebases_prefix_and_drops_overlapping_history(cx: &mut TestAppContext) {
    // 1. Prefix insertion before retained edit: Undo/Redo must keep exact coordinates!
    let mut h = TestHarness::build(
        cx,
        EditorConfig {
            initial_text: "ab".into(),
            ..Default::default()
        },
    );
    h.focus();
    h.set_selection_utf16(2, 2);
    h.type_text("X");
    assert_eq!(h.text(), "abX");

    h.clear_events();
    let prefixed = "!abX";
    let len = prefixed.encode_utf16().count() as i32;
    h.replace_text(prefixed, "[]", len, len, false);
    assert_eq!(h.text(), prefixed);
    let emitted = h.take_events();
    assert!(
        !emitted.iter().any(|e| matches!(
            e,
            EditorOutput::ChangeText { .. } | EditorOutput::SelectionChange { .. }
        )),
        "replaceText must be silent, got {emitted:?}"
    );

    h.undo();
    assert_eq!(h.text(), "!ab", "undo must remove X without touching b");
    h.redo();
    assert_eq!(h.text(), "!abX", "redo must restore X at its rebased offset");

    // 2. Suffix insertion after retained edit leaves offsets intact.
    let mut h_suffix = TestHarness::build(
        cx,
        EditorConfig {
            initial_text: "Hello".into(),
            ..Default::default()
        },
    );
    h_suffix.focus();
    h_suffix.set_selection_utf16(5, 5);
    h_suffix.type_text(" world");
    let suffixed = "Hello world [draft]";
    let slen = suffixed.encode_utf16().count() as i32;
    h_suffix.replace_text(suffixed, "[]", slen, slen, false);
    h_suffix.undo();
    assert_eq!(h_suffix.text(), "Hello [draft]");
    h_suffix.redo();
    assert_eq!(h_suffix.text(), suffixed);

    // 3. Overlapping silent replacement invalidates the overlapped undo entry instead of corrupting text.
    let mut h_overlap = TestHarness::build(
        cx,
        EditorConfig {
            initial_text: "ab".into(),
            ..Default::default()
        },
    );
    h_overlap.focus();
    h_overlap.set_selection_utf16(2, 2);
    h_overlap.type_text("X");
    h_overlap.replace_text("abY", "[]", 3, 3, false);
    h_overlap.undo();
    assert_eq!(h_overlap.text(), "abY");

    // 4. Multi-step undo/redo translates the silent edit through each intervening step.
    let mut h_multi = TestHarness::build(
        cx,
        EditorConfig {
            initial_text: "ab".into(),
            ..Default::default()
        },
    );
    h_multi.focus();
    h_multi.set_selection_utf16(2, 2);
    h_multi.type_text("X");
    assert_eq!(h_multi.text(), "abX");
    h_multi.set_selection_utf16(0, 0);
    h_multi.type_text("Y");
    assert_eq!(h_multi.text(), "YabX");
    h_multi.replace_text("Yab!X", "[]", 5, 5, false);
    assert_eq!(h_multi.text(), "Yab!X");
    h_multi.undo();
    assert_eq!(h_multi.text(), "ab!X", "first undo must remove Y");
    h_multi.undo();
    assert_eq!(h_multi.text(), "ab!", "second undo must remove X without touching !");
    h_multi.redo();
    assert_eq!(h_multi.text(), "ab!X", "first redo must restore X at its rebased offset");
    h_multi.redo();
    assert_eq!(h_multi.text(), "Yab!X", "second redo must restore Y");

    // 5. Pending redo stack rebasing: silently edit while redo entries are queued.
    let mut h_redo = TestHarness::build(
        cx,
        EditorConfig {
            initial_text: "ab".into(),
            ..Default::default()
        },
    );
    h_redo.focus();
    h_redo.set_selection_utf16(0, 0);
    h_redo.type_text("Y");
    assert_eq!(h_redo.text(), "Yab");
    h_redo.set_selection_utf16(2, 2);
    h_redo.type_text("X");
    assert_eq!(h_redo.text(), "YaXb");
    h_redo.undo();
    assert_eq!(h_redo.text(), "Yab");
    h_redo.undo();
    assert_eq!(h_redo.text(), "ab");
    h_redo.replace_text("!ab", "[]", 3, 3, false);
    assert_eq!(h_redo.text(), "!ab");
    h_redo.redo();
    assert_eq!(h_redo.text(), "!Yab", "first redo must insert Y after silent prefix");
    h_redo.redo();
    assert_eq!(h_redo.text(), "!YaXb", "second redo must insert X between a and b");

    // 6. Silent replacement inside an existing pill expands to the whole pill boundary.
    let initial_pill = "@cat";
    let initial_pill_tokens = tokens_json_for(initial_pill, &[("cat", "skill", "@cat", "@cat")]);
    let mut h_pill = TestHarness::build(
        cx,
        EditorConfig {
            initial_text: initial_pill.into(),
            initial_tokens_json: initial_pill_tokens,
            ..Default::default()
        },
    );
    h_pill.focus();
    let next_pill = "@car";
    let next_pill_tokens = tokens_json_for(next_pill, &[("car", "skill", "@car", "@car")]);
    h_pill.replace_text(next_pill, &next_pill_tokens, 4, 4, false);
    assert_eq!(h_pill.text(), "@car", "unchanged prefix inside pill must be preserved");
    assert_eq!(h_pill.token_count(), 1);
    assert_eq!(h_pill.token_labels(), vec!["@car"]);
}

#[gpui::test]
fn replace_text_drops_removed_surviving_pills(cx: &mut TestAppContext) {
    let initial = "@a @b";
    let initial_tokens = tokens_json_for(initial, &[("a", "skill", "@a", "@a")]);
    let mut h = TestHarness::build(
        cx,
        EditorConfig {
            initial_text: initial.into(),
            initial_tokens_json: initial_tokens,
            ..Default::default()
        },
    );
    h.focus();
    let next = "@a @bee ";
    let next_tokens = tokens_json_for(next, &[("bee", "skill", "@bee", "@bee")]);
    let end = next.encode_utf16().count() as i32;
    h.replace_text(next, &next_tokens, end, end, true);

    assert_eq!(h.text(), next);
    assert_eq!(h.token_count(), 1);
    assert_eq!(h.token_labels(), vec!["@bee"]);
}

#[gpui::test]
fn autocomplete_pill_plus_trailing_space_is_one_undo_step(cx: &mut TestAppContext) {
    let mut h = TestHarness::build(
        cx,
        EditorConfig {
            initial_text: "Check @app".into(),
            ..Default::default()
        },
    );
    h.focus();
    let after = "Check @\"src/app.ts\" ";
    let tokens = tokens_json_for(
        after,
        &[("src/app.ts", "file", "app.ts", "@\"src/app.ts\"")],
    );

    h.clear_events();
    let end = after.encode_utf16().count() as i32;
    h.replace_text(after, &tokens, end, end, true);
    assert_eq!(h.text(), after);
    assert_eq!(h.token_count(), 1);
    assert_eq!(h.token_labels(), vec!["app.ts"]);
    assert!(h.take_events().iter().all(|e| !matches!(
        e,
        EditorOutput::ChangeText { .. } | EditorOutput::SelectionChange { .. }
    )));

    // Strictly 1 Undo reverts BOTH the trailing space AND the pill!
    h.undo();
    assert_eq!(h.text(), "Check @app");
    assert_eq!(h.token_count(), 0);

    // Strictly 1 Redo restores BOTH the pill AND the trailing space!
    h.redo();
    assert_eq!(h.text(), after);
    assert_eq!(h.token_count(), 1);
    assert_eq!(h.token_labels(), vec!["app.ts"]);
}

#[gpui::test]
fn set_tokens_stale_guard_and_undo_redo_token_replay(cx: &mut TestAppContext) {
    let mut h = TestHarness::build(
        cx,
        EditorConfig {
            initial_text: "Hello ".into(),
            ..Default::default()
        },
    );
    h.focus();
    h.set_selection_utf16(6, 6);
    let typed = "@\"src/bar.ts\" /gpui ";
    h.type_text(typed);
    let full = h.text();
    assert_eq!(full, "Hello @\"src/bar.ts\" /gpui ");
    assert_eq!(h.token_count(), 0);

    // Stale expected text is silently ignored.
    let stale_tokens = token_json("src/bar.ts", "file", "bar.ts", "@\"src/bar.ts\"", "Hello ");
    h.set_tokens("Hello STALE", &stale_tokens);
    assert_eq!(h.token_count(), 0);

    // Matching expected text installs tokens silently without touching undo stack.
    let tokens = tokens_json_for(
        &full,
        &[
            ("src/bar.ts", "file", "bar.ts", "@\"src/bar.ts\""),
            ("gpui", "skill", "/gpui", "/gpui"),
        ],
    );
    h.clear_events();
    h.set_tokens(&full, &tokens);
    assert_eq!(h.token_count(), 2);
    assert!(h.take_events().iter().all(|e| !matches!(
        e,
        EditorOutput::ChangeText { .. } | EditorOutput::SelectionChange { .. }
    )));

    // Undo and Redo emit ChangeText so JS re-applies derived tokens (`gpui-base`'s `set_tokens`
    // deliberately stays outside the undo stack).
    h.clear_events();
    h.undo();
    assert_eq!(h.text(), "Hello ");
    assert_eq!(h.token_count(), 0);
    assert!(h.take_events().iter().any(|e| matches!(
        e,
        EditorOutput::ChangeText { text } if text == "Hello "
    )));

    h.clear_events();
    h.redo();
    assert_eq!(h.text(), full);
    assert!(h.take_events().iter().any(|e| matches!(
        e,
        EditorOutput::ChangeText { text } if text == &full
    )));
    h.set_tokens(&full, &tokens);
    assert_eq!(h.token_count(), 2);
}

#[gpui::test]
fn ime_composition_suppresses_events_and_cancel_over_pill_restores_state(cx: &mut TestAppContext) {
    let source = "Check @\"src/next.ts\" with /gpui now";
    let tokens = tokens_json_for(
        source,
        &[
            ("src/next.ts", "file", "next.ts", "@\"src/next.ts\""),
            ("gpui", "skill", "/gpui", "/gpui"),
        ],
    );
    let mut h = TestHarness::build(
        cx,
        EditorConfig {
            initial_text: source.into(),
            initial_tokens_json: tokens,
            reserve_enter: true,
            reserved_keys: vec![ReservedKey::Enter, ReservedKey::ArrowUp],
            ..Default::default()
        },
    );
    h.focus();

    // 1. Compose BEFORE pill and commit.
    h.set_selection_utf16(0, 0);
    h.clear_events();
    let surface = h.surface.clone();
    h.visual.update(|window, cx| {
        surface.update(cx, |s, cx| {
            s.textarea().update(cx, |state, cx| {
                state.replace_and_mark_text_in_range(None, "にほん", None, window, cx);
            });
        });
    });
    h.visual.run_until_parked();
    // Reserved keys must yield while IME is active (zero KeyPress events emitted).
    // Note: in headless TestAppContext there is no OS IME popup to consume `enter`, so we
    // test `up` (must emit zero events) and verify `enter` does not emit `KeyPress` before
    // restoring preedit for the commit check below.
    h.simulate_key("up");
    let during_up = h.take_events();
    assert!(
        during_up.iter().all(|e| !matches!(
            e,
            EditorOutput::ChangeText { .. }
                | EditorOutput::SelectionChange { .. }
                | EditorOutput::KeyPress { .. }
        )),
        "IME must suppress change, selection, and keyPress events, got {during_up:?}"
    );
    h.simulate_key("enter");
    let during_enter = h.take_events();
    assert!(
        during_enter
            .iter()
            .all(|e| !matches!(e, EditorOutput::KeyPress { .. })),
        "reserved Enter must yield to IME instead of emitting KeyPress, got {during_enter:?}"
    );
    // Reset to clean state for commit-before-pill, commit-after-pill, and cancel-over-pill.
    h.reset(source, &tokens_json_for(
        source,
        &[
            ("src/next.ts", "file", "next.ts", "@\"src/next.ts\""),
            ("gpui", "skill", "/gpui", "/gpui"),
        ],
    ));
    h.set_selection_utf16(0, 0);
    h.clear_events();
    h.visual.update(|window, cx| {
        surface.update(cx, |s, cx| {
            s.textarea().update(cx, |state, cx| {
                state.replace_and_mark_text_in_range(None, "にほん", None, window, cx);
            });
        });
    });
    h.visual.run_until_parked();
    assert!(
        h.take_events().iter().all(|e| !matches!(
            e,
            EditorOutput::ChangeText { .. } | EditorOutput::SelectionChange { .. }
        )),
        "marked preedit must not emit change or selection events"
    );
    h.visual.update(|window, cx| {
        surface.update(cx, |s, cx| {
            s.textarea().update(cx, |state, cx| {
                state.replace_text_in_range(None, "日本 ", window, cx);
            });
        });
    });
    h.visual.run_until_parked();
    assert_eq!(h.text(), format!("日本 {source}"));
    assert_eq!(h.token_count(), 2);

    // 2. Compose AFTER pill and commit.
    let end_u16 = h.text().encode_utf16().count() as i32;
    h.set_selection_utf16(end_u16, end_u16);
    h.visual.update(|window, cx| {
        surface.update(cx, |s, cx| {
            s.textarea().update(cx, |state, cx| {
                state.replace_and_mark_text_in_range(None, "てすと", None, window, cx);
                state.replace_text_in_range(None, " テスト", window, cx);
            });
        });
    });
    h.visual.run_until_parked();
    assert!(h.text().ends_with(" テスト"));
    assert_eq!(h.token_count(), 2);

    // 3. Cancel IME composition over a SELECTED pill -> auto-restores exact text, tokens, and selection!
    let before_text = h.text();
    let pill_start_u16 = byte_to_utf16(&before_text, before_text.find("@\"src/next.ts\"").unwrap());
    let pill_end_u16 = pill_start_u16 + "@\"src/next.ts\"".encode_utf16().count();
    let pill_start_byte = utf16_to_byte(&before_text, pill_start_u16);
    let pill_end_byte = utf16_to_byte(&before_text, pill_end_u16);

    h.set_selection_utf16(pill_start_u16 as i32, pill_end_u16 as i32);

    h.visual.update(|window, cx| {
        surface.update(cx, |s, cx| {
            s.textarea().update(cx, |state, cx| {
                state.replace_and_mark_text_in_range(None, "にほん", None, window, cx);
            });
        });
    });
    h.visual.run_until_parked();

    h.clear_events();
    h.visual.update(|window, cx| {
        surface.update(cx, |s, cx| {
            s.textarea().update(cx, |state, cx| {
                state.replace_and_mark_text_in_range(None, "", None, window, cx);
            });
        });
    });
    h.visual.run_until_parked();

    assert_eq!(h.text(), before_text);
    assert_eq!(h.token_count(), 2);
    assert_eq!(h.selection_bytes(), pill_start_byte..pill_end_byte);
    assert!(
        h.take_events().iter().all(|e| !matches!(
            e,
            EditorOutput::ChangeText { .. } | EditorOutput::SelectionChange { .. }
        )),
        "IME cancel auto-restore must be silent"
    );
}

#[gpui::test]
fn declarative_key_capture_has_zero_caret_jump_and_passes_shift_enter(cx: &mut TestAppContext) {
    let mut h = TestHarness::build(
        cx,
        EditorConfig {
            initial_text: "Hello world\nLine two".into(),
            reserve_enter: true,
            reserved_keys: vec![
                ReservedKey::Enter,
                ReservedKey::ModEnter,
                ReservedKey::ArrowUp,
                ReservedKey::ArrowDown,
                ReservedKey::Tab,
                ReservedKey::Escape,
            ],
            ..Default::default()
        },
    );
    h.focus();
    h.set_selection_utf16(20, 20);
    h.clear_events();

    let mod_enter = if cfg!(target_os = "macos") {
        "cmd-enter"
    } else {
        "ctrl-enter"
    };
    for key in ["up", "down", "tab", "enter", "escape", mod_enter] {
        h.simulate_key(key);
    }
    let captured: Vec<String> = h
        .take_events()
        .into_iter()
        .filter_map(|e| match e {
            EditorOutput::KeyPress {
                key,
                selection_start,
                selection_end,
                ..
            } => {
                assert_eq!((selection_start, selection_end), (20, 20));
                Some(key)
            }
            _ => None,
        })
        .collect();
    assert_eq!(
        captured,
        vec!["ArrowUp", "ArrowDown", "Tab", "Enter", "Escape", "Enter"]
    );
    // Zero caret jump across all 6 captured keys.
    assert_eq!(h.selection_bytes(), 20..20);

    // Shift+Enter passes through and inserts a newline.
    h.simulate_key("shift-enter");
    assert_eq!(h.text(), "Hello world\nLine two\n");
}

#[gpui::test]
fn paste_interception_handles_text_images_external_paths_and_stale_guard(cx: &mut TestAppContext) {
    let paste_chord = if cfg!(target_os = "macos") {
        "cmd-v"
    } else {
        "ctrl-v"
    };
    let mut h = TestHarness::build(
        cx,
        EditorConfig {
            initial_text: "Hello".into(),
            has_on_paste: true,
            ..Default::default()
        },
    );
    h.focus();
    h.set_selection_utf16(5, 5);

    // 1. Platform paste chord with BOTH image and text emits ONE event and does not insert yet.
    let img_bytes = vec![0x89u8, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01];
    h.visual.write_to_clipboard(ClipboardItem {
        entries: vec![
            ClipboardEntry::String(ClipboardString::new(" pasted".into())),
            ClipboardEntry::Image(Image::from_bytes(ImageFormat::Png, img_bytes.clone())),
        ],
    });
    h.clear_events();
    h.simulate_key(paste_chord);
    assert_eq!(h.text(), "Hello", "paste chord must not insert before applyPaste");
    let seq = match h.take_events().into_iter().next() {
        Some(EditorOutput::Paste {
            paste_seq,
            text,
            files,
        }) => {
            assert_eq!(text, " pasted");
            assert_eq!(files.len(), 1);
            assert!(files[0].uri.starts_with("file://"));
            assert!(files[0].file_name.ends_with(".png"));
            assert_eq!(files[0].file_size, img_bytes.len() as f64);
            assert_eq!(files[0].mime_type, "image/png");
            paste_seq
        }
        other => panic!("expected combined Paste event, got {other:?}"),
    };
    // Stale sequence is ignored.
    h.apply_paste(seq - 1, " WRONG");
    assert_eq!(h.text(), "Hello");
    // Fresh sequence applies text.
    h.apply_paste(seq, " pasted");
    assert_eq!(h.text(), "Hello pasted");

    // 2. Delayed paste reply is dropped if selection moved after paste was emitted.
    h.set_selection_utf16(12, 12);
    h.visual
        .write_to_clipboard(ClipboardItem::new_string("!".into()));
    h.clear_events();
    h.simulate_key(paste_chord);
    let moved_seq = match h.take_events().into_iter().next() {
        Some(EditorOutput::Paste { paste_seq, .. }) => paste_seq,
        other => panic!("expected Paste event, got {other:?}"),
    };
    h.set_selection_utf16(0, 5);
    h.apply_paste(moved_seq, "REPLACED");
    assert_eq!(h.text(), "Hello pasted", "delayed paste must not overwrite moved selection");

    // 3. Plain-text mode (`has_on_paste: false`) never writes discarded clipboard images to disk,
    //    suppresses spurious filename insertion for external paths, and inserts plain text directly.
    let sample_path = h.temp_dir.join("sample.png");
    std::fs::create_dir_all(&h.temp_dir).unwrap();
    std::fs::write(&sample_path, &img_bytes).unwrap();
    let mut h_direct = TestHarness::build(
        cx,
        EditorConfig {
            initial_text: "Keep".into(),
            has_on_paste: false,
            ..Default::default()
        },
    );
    h_direct.focus();
    h_direct.visual.write_to_clipboard(ClipboardItem {
        entries: vec![ClipboardEntry::Image(Image::from_bytes(
            ImageFormat::Png,
            img_bytes.clone(),
        ))],
    });
    h_direct.simulate_key(paste_chord);
    assert!(
        !h_direct.temp_dir.exists(),
        "has_on_paste=false must not write discarded clipboard images to disk"
    );

    h_direct.visual.write_to_clipboard(ClipboardItem {
        entries: vec![ClipboardEntry::ExternalPaths(ExternalPaths(
            vec![sample_path].into(),
        ))],
    });
    h_direct.simulate_key(paste_chord);
    assert_eq!(h_direct.text(), "Keep");

    h_direct
        .visual
        .write_to_clipboard(ClipboardItem::new_string("!".into()));
    h_direct.set_selection_utf16(4, 4);
    h_direct.simulate_key(paste_chord);
    assert_eq!(h_direct.text(), "Keep!");
}

#[gpui::test]
fn auto_grow_trailing_inset_fullscreen_rendered_lines_and_readonly(cx: &mut TestAppContext) {
    let mut h = TestHarness::build(
        cx,
        EditorConfig {
            initial_text: "Line 1".into(),
            min_height: 32.0,
            max_height: 132.0,
            line_height: 20.0,
            report_rendered_lines: true,
            ..Default::default()
        },
    );
    h.focus();
    h.clear_events();

    // Growing across 8 lines clamps to max_height = 132 and emits rendered lines updates.
    h.replace_text("L1\nL2\nL3\nL4\nL5\nL6\nL7\nL8", "[]", 0, 0, true);
    assert_eq!(h.wrap_rows(), 8);
    assert_eq!(h.intrinsic_height(), 132.0);
    assert!(h.take_events().iter().any(|e| matches!(
        e,
        EditorOutput::RenderedLinesChange { lines: 8 }
    )));

    // Trailing inset reduces available line width and causes extra wrapping at fixed width.
    let long_line = "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu";
    let no_inset = TestHarness::build(
        cx,
        EditorConfig {
            initial_text: long_line.into(),
            min_height: 32.0,
            max_height: 300.0,
            trailing_inset: 0.0,
            line_height: 20.0,
            ..Default::default()
        },
    );
    let with_inset = TestHarness::build(
        cx,
        EditorConfig {
            initial_text: long_line.into(),
            min_height: 32.0,
            max_height: 300.0,
            trailing_inset: 220.0,
            line_height: 20.0,
            ..Default::default()
        },
    );
    assert!(
        with_inset.wrap_rows() > no_inset.wrap_rows(),
        "trailing_inset must wrap earlier ({} vs {})",
        with_inset.wrap_rows(),
        no_inset.wrap_rows()
    );

    // Fullscreen ignores max_height clamping.
    let h_fs = TestHarness::build(
        cx,
        EditorConfig {
            initial_text: "L1\nL2\nL3\nL4\nL5\nL6\nL7\nL8".into(),
            min_height: 32.0,
            max_height: 132.0,
            fullscreen: true,
            line_height: 20.0,
            ..Default::default()
        },
    );
    assert!(h_fs.intrinsic_height() > 132.0);

    // Non-editable editor stays focusable and copyable while rejecting edits.
    let mut ro = TestHarness::build(
        cx,
        EditorConfig {
            initial_text: "Readonly copy me".into(),
            editable: false,
            ..Default::default()
        },
    );
    ro.focus();
    assert!(ro.is_focused());
    ro.set_selection_utf16(0, 8);
    ro.dispatch(Copy);
    let copied = ro
        .visual
        .read_from_clipboard()
        .and_then(|i| i.text())
        .unwrap_or_default();
    assert_eq!(copied, "Readonly");
    ro.type_text("NOPE");
    assert_eq!(ro.text(), "Readonly copy me");

    // Reset clears undo history, places the caret at end of text, and preserves focus.
    h.reset("Fresh", "[]");
    assert_eq!(h.text(), "Fresh");
    assert_eq!(h.selection_bytes(), 5..5, "reset must place caret at end of text");
    assert!(h.is_focused(), "reset must preserve focus");
    h.undo();
    assert_eq!(h.text(), "Fresh");
}

#[gpui::test]
fn sync_ime_state_during_render_never_swallows_change_text_or_selection(cx: &mut TestAppContext) {
    let mut h = TestHarness::build(
        cx,
        EditorConfig {
            initial_text: "hi".into(),
            ..Default::default()
        },
    );
    h.focus();
    h.set_selection_utf16(2, 2);
    h.clear_events();

    // Mutate the textarea and run `sync_ime_state` (just as `render()` does when racing ahead
    // of the deferred `InputEvent::Change` notification), then let parked effects deliver.
    let surface = h.surface.clone();
    h.visual.update(|window, cx| {
        surface.update(cx, |s, cx| {
            s.textarea().update(cx, |state, cx| {
                state.replace_text_in_range(None, "!", window, cx);
            });
            s.sync_ime_state(window, cx);
        });
    });
    h.visual.run_until_parked();

    let events = h.take_events();
    assert!(
        events
            .iter()
            .any(|event| matches!(event, EditorOutput::ChangeText { text } if text == "hi!")),
        "expected ChangeText(\"hi!\") even after sync_ime_state ran first, got: {events:?}"
    );
    assert!(
        events.iter().any(|event| matches!(
            event,
            EditorOutput::SelectionChange { start: 3, end: 3 }
        )),
        "expected SelectionChange(3, 3) even after sync_ime_state ran first, got: {events:?}"
    );
}

#[gpui::test]
fn sync_wrap_rows_emits_on_mount_reset_and_report_enable(cx: &mut TestAppContext) {
    let mut h = TestHarness::build(
        cx,
        EditorConfig {
            initial_text: "line 1\nline 2".into(),
            report_rendered_lines: true,
            ..Default::default()
        },
    );
    h.visual.update(|window, _| window.refresh());
    h.visual.run_until_parked();
    let h_rows = h.wrap_rows();
    let mounted = h.take_events();
    assert!(
        mounted
            .iter()
            .any(|event| matches!(event, EditorOutput::RenderedLinesChange { lines: 2 })),
        "expected initial RenderedLinesChange(2) on mount (wrap_rows={h_rows}), got: {mounted:?}"
    );

    // Resetting to a different prompt with the same row count still re-emits.
    h.reset("alpha\nbeta", "[]");
    let after_reset = h.take_events();
    assert!(
        after_reset
            .iter()
            .any(|event| matches!(event, EditorOutput::RenderedLinesChange { lines: 2 })),
        "expected RenderedLinesChange(2) after reset with same row count, got: {after_reset:?}"
    );

    // Enabling report_rendered_lines from false -> true publishes the current row count.
    let mut disabled = TestHarness::build(
        cx,
        EditorConfig {
            initial_text: "one\ntwo\nthree".into(),
            report_rendered_lines: false,
            ..Default::default()
        },
    );
    disabled.visual.update(|window, _| window.refresh());
    disabled.visual.run_until_parked();
    assert!(
        !disabled
            .take_events()
            .iter()
            .any(|event| matches!(event, EditorOutput::RenderedLinesChange { .. })),
        "must not emit RenderedLinesChange while disabled"
    );
    let surface = disabled.surface.clone();
    disabled.visual.update(|window, cx| {
        surface.update(cx, |s, cx| {
            s.update_config(
                EditorConfig {
                    initial_text: "one\ntwo\nthree".into(),
                    report_rendered_lines: true,
                    ..Default::default()
                },
                window,
                cx,
            );
        });
    });
    let after_enable = disabled.take_events();
    assert!(
        after_enable
            .iter()
            .any(|event| matches!(event, EditorOutput::RenderedLinesChange { lines: 3 })),
        "expected RenderedLinesChange(3) when report_rendered_lines flips false -> true, got: {after_enable:?}"
    );
}
