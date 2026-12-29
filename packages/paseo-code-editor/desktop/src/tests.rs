use std::cell::RefCell;
use std::rc::Rc;

use gpui::{
    AppContext as _, ClipboardItem, Context, Entity, EntityInputHandler as _,
    InteractiveElement as _, IntoElement, KeyBinding, KeyDownEvent, Keystroke, ParentElement as _,
    Render, Styled as _, TestAppContext, VisualTestContext, Window, actions, div, px, rgba,
};
use gpui_base::input::{
    Copy, Cut, Enter, IndentInline, Paste, Redo, Undo,
};

use crate::editor::{CodeEditorSurface, InitialProps, Output, SearchStep};
use crate::highlight::{canonical_language_name, highlighter_factory};
use crate::shortcuts::AppShortcut;
use crate::theme::{ResolvedTheme, resolve_font_family};

actions!(test_code_editor, [AppCommandPalette, AppDynamicAction, AppOutdentShortcut]);

fn last_search_result(events: &Rc<RefCell<Vec<Output>>>) -> Option<(String, i32, i32, bool)> {
    events.borrow().iter().rev().find_map(|e| match e {
        Output::SearchResult {
            query,
            index,
            count,
            match_covers_top_right,
        } => Some((query.clone(), *index, *count, *match_covers_top_right)),
        _ => None,
    })
}

const DARK_THEME_JSON: &str = r##"{
  "colorScheme": "dark",
  "background": "#181b1a",
  "foreground": "#e6ebe8",
  "cursor": "#f4f7f5",
  "foregroundMuted": "#8b9690",
  "border": "#2a302d",
  "selection": "rgba(255, 255, 255, 0.2)",
  "monoFont": "ui-monospace, Menlo, monospace",
  "codeFontSize": 13,
  "syntax": {
    "keyword": "#c792ea",
    "comment": "#697098",
    "string": "#c3e88d",
    "number": "#f78c6c",
    "literal": "#ff5370",
    "function": "#82aaff",
    "definition": "#82cfff",
    "class": "#ffcb6b",
    "type": "#ffcb6b",
    "tag": "#f07178",
    "attribute": "#c792ea",
    "property": "#89ddff",
    "variable": "#eeffff",
    "operator": "#89ddff",
    "punctuation": "#d0d7d3",
    "regexp": "#89ddff",
    "escape": "#f78c6c",
    "meta": "#c792ea",
    "heading": "#82aaff",
    "link": "#89ddff",
    "diffAddition": "#c3e88d",
    "diffDeletion": "#f07178"
  }
}"##;

const LIGHT_THEME_JSON: &str = r##"{
  "colorScheme": "light",
  "background": "#ffffff",
  "foreground": "#18181b",
  "cursor": "#18181b",
  "foregroundMuted": "#71717a",
  "border": "#e4e4e7",
  "selection": "rgba(0, 0, 0, 0.15)",
  "monoFont": "monospace",
  "codeFontSize": 14,
  "syntax": {
    "keyword": "#cf222e",
    "comment": "#6e7781",
    "string": "#0a3069",
    "number": "#0550ae",
    "literal": "#0550ae",
    "function": "#8250df",
    "definition": "#6639ba",
    "class": "#953800",
    "type": "#953800",
    "tag": "#116329",
    "attribute": "#0550ae",
    "property": "#0550ae",
    "variable": "#24292f",
    "operator": "#cf222e",
    "punctuation": "#24292f",
    "regexp": "#116329",
    "escape": "#cf222e",
    "meta": "#953800",
    "heading": "#0550ae",
    "link": "#0969da",
    "diffAddition": "#116329",
    "diffDeletion": "#82071e"
  }
}"##;

fn mount(
    cx: &mut TestAppContext,
    props: InitialProps,
) -> (Entity<CodeEditorSurface>, Rc<RefCell<Vec<Output>>>, &mut VisualTestContext) {
    let events = Rc::new(RefCell::new(Vec::new()));
    let emit_events = events.clone();
    let emit = Rc::new(move |output| {
        emit_events.borrow_mut().push(output);
    });
    let (view, vcx) = cx.add_window_view(|window, cx| {
        window.activate_window();
        CodeEditorSurface::new(props, emit, window, cx)
    });
    draw(vcx);
    (view, events, vcx)
}

fn draw(vcx: &mut VisualTestContext) {
    vcx.update(|window: &mut Window, cx| {
        window.refresh();
        window.draw(cx).clear(cx);
    });
    vcx.run_until_parked();
}

#[gpui::test]
fn typing_emits_change_with_active_content_revision(cx: &mut TestAppContext) {
    let (view, events, vcx) = mount(
        cx,
        InitialProps {
            initial_content: "hello".to_string(),
            initial_content_revision: 7,
            ..Default::default()
        },
    );

    assert!(events.borrow().contains(&Output::Ready));
    events.borrow_mut().clear();

    vcx.update(|window, cx| {
        let editor = view.read(cx).editor_state().clone();
        editor.update(cx, |state, cx| {
            state.replace_text_in_range(Some(5..5), " world", window, cx);
        });
    });

    let changes: Vec<_> = events
        .borrow()
        .iter()
        .filter_map(|e| match e {
            Output::Change {
                text,
                content_revision,
            } => Some((text.clone(), *content_revision)),
            _ => None,
        })
        .collect();
    assert_eq!(changes, vec![("hello world".to_string(), 7)]);
}

#[gpui::test]
fn set_content_is_silent_clamps_cursor_and_bumps_revision(cx: &mut TestAppContext) {
    let (view, events, vcx) = mount(
        cx,
        InitialProps {
            initial_content: "abcdefghijklmnopqrstuvwxyz".to_string(),
            initial_content_revision: 1,
            ..Default::default()
        },
    );

    vcx.update(|_, cx| {
        let editor = view.read(cx).editor_state().clone();
        editor.update(cx, |state, cx| {
            state.set_selected_range(20..20, cx);
        });
    });
    events.borrow_mut().clear();

    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| {
            surface.set_content("short".to_string(), 2, window, cx);
        });
    });

    assert!(
        events
            .borrow()
            .iter()
            .all(|e| !matches!(e, Output::Change { .. })),
        "setContent must never emit onEditorChange"
    );
    vcx.read(|cx| {
        let surface = view.read(cx);
        assert_eq!(surface.content_revision(), 2);
        let editor = surface.editor_state().read(cx);
        assert_eq!(editor.value().as_ref(), "short");
        assert_eq!(editor.cursor(), 5);
    });

    // Subsequent typing carries the bumped revision (ordering edge).
    vcx.update(|window, cx| {
        let editor = view.read(cx).editor_state().clone();
        editor.update(cx, |state, cx| {
            state.replace_text_in_range(Some(5..5), "!", window, cx);
        });
    });
    let last_change = events
        .borrow()
        .iter()
        .rev()
        .find_map(|e| match e {
            Output::Change {
                text,
                content_revision,
            } => Some((text.clone(), *content_revision)),
            _ => None,
        });
    assert_eq!(last_change, Some(("short!".to_string(), 2)));
}

#[gpui::test]
fn reveal_selects_range_and_flushes_when_queued_before_set_content(cx: &mut TestAppContext) {
    let (view, _events, vcx) = mount(
        cx,
        InitialProps {
            initial_content: String::new(),
            initial_content_revision: 0,
            ..Default::default()
        },
    );

    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| {
            surface.reveal(3, 4, window, cx);
        });
    });

    let lines: Vec<String> = (1..=120).map(|i| format!("line number {i:03}")).collect();
    let doc = lines.join("\n");
    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| {
            surface.set_content(doc.clone(), 1, window, cx);
        });
    });
    draw(vcx);

    vcx.read(|cx| {
        let editor = view.read(cx).editor_state().read(cx);
        assert_eq!(
            editor.selected_value().as_ref(),
            "line number 003\nline number 004"
        );
    });

    // Now reveal a deep line and verify scrolling moved off the top.
    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| {
            surface.reveal(100, 100, window, cx);
        });
    });
    draw(vcx);
    draw(vcx);
    vcx.read(|cx| {
        let editor = view.read(cx).editor_state().read(cx);
        let pos = editor.cursor_position();
        assert_eq!(pos.line, 99);
        assert_eq!(pos.character, 0);
        assert!(
            editor.scroll_offset().y < px(0.0),
            "expected reveal(100, 100) to scroll down, got {:?}",
            editor.scroll_offset()
        );
    });
}

#[gpui::test]
fn reveal_with_soft_wrap_scrolls_to_wrapped_display_row(cx: &mut TestAppContext) {
    // Line 1 is long enough to wrap across many visual rows inside the default
    // test window, putting line 2 far below row 1 visually.
    let long_first_line = "word ".repeat(2_000);
    let initial = format!("{long_first_line}\nTARGET_LINE_TWO\nthird line");
    let (view, _events, vcx) = mount(
        cx,
        InitialProps {
            initial_content: initial,
            initial_content_revision: 1,
            soft_wrap: true,
            ..Default::default()
        },
    );

    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| {
            surface.reveal(2, 2, window, cx);
        });
    });
    // First draw schedules the deferred scroll using laid-out `display_map`;
    // second draw paints at that scrolled offset.
    draw(vcx);
    draw(vcx);

    vcx.update(|window, cx| {
        let editor_entity = view.read(cx).editor_state().clone();
        editor_entity.update(cx, |state, cx| {
            let display_row = state.display_map().buffer_line_to_display_row(1);
            assert!(
                display_row > 10,
                "expected wrapped line 1 to push line 2 past row 10, got display_row={display_row}"
            );
            assert!(
                state.scroll_offset().y < px(0.0),
                "expected reveal(2, 2) to scroll down past wrapped line 1, got {:?}",
                state.scroll_offset()
            );
            let text_bounds = state.text_bounds().expect("editor must lay out");
            let offset_utf16 = state.value()[..long_first_line.len() + 1]
                .encode_utf16()
                .count();
            let target_bounds = state
                .bounds_for_range(offset_utf16..offset_utf16 + 1, text_bounds, window, cx)
                .expect("revealed line 2 must be laid out in viewport");
            assert!(
                target_bounds.top() >= text_bounds.top()
                    && target_bounds.bottom() <= text_bounds.bottom(),
                "expected line 2 bounds {target_bounds:?} inside viewport {text_bounds:?}"
            );
        });
    });
}

#[gpui::test]
fn find_rechecks_obstruction_after_scrolling_to_offscreen_match(cx: &mut TestAppContext) {
    // Match 0 sits at the top-right corner of line 0; match 1 sits far below
    // the viewport.
    let mut lines = vec!["needle".to_string()];
    for i in 1..120 {
        lines.push(format!("filler line {i:03}"));
    }
    lines.push("needle".to_string());
    let doc = lines.join("\n");

    let (view, events, vcx) = mount(
        cx,
        InitialProps {
            initial_content: doc,
            initial_content_revision: 1,
            ..Default::default()
        },
    );

    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| {
            surface.set_find_widget_size(10_000.0, 48.0, window, cx);
            surface.search("needle".to_string(), SearchStep::Current, window, cx);
        });
    });
    draw(vcx);
    draw(vcx);

    // Jump to match 1 near the bottom (scrolls far past line 0).
    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| {
            surface.search("needle".to_string(), SearchStep::Next, window, cx);
        });
    });
    draw(vcx);
    draw(vcx);

    // Step back to match 0 on line 0; use a tall widget so line 0 is covered
    // once scrolled back into view. First clear events so we check the fresh
    // post-scroll emission specifically.
    events.borrow_mut().clear();
    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| {
            surface.search("needle".to_string(), SearchStep::Previous, window, cx);
        });
    });
    draw(vcx);
    draw(vcx);

    assert_eq!(last_search_result(&events), Some(("needle".to_string(), 0, 2, true)));
}

#[gpui::test]
fn crlf_enter_emits_pure_crlf_without_mixed_newlines(cx: &mut TestAppContext) {
    let (view, events, vcx) = mount(
        cx,
        InitialProps {
            initial_content: "first\r\nsecond".to_string(),
            initial_content_revision: 1,
            line_separator: "\r\n".to_string(),
            ..Default::default()
        },
    );

    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| {
            surface.focus(window, cx);
        });
        let editor = view.read(cx).editor_state().clone();
        editor.update(cx, |state, cx| {
            state.set_selected_range(5..5, cx);
        });
    });
    events.borrow_mut().clear();

    vcx.update(|window, cx| {
        let focus = view.read(cx).focus_handle(cx);
        focus.dispatch_action(
            &Enter {
                secondary: false,
                shift: false,
            },
            window,
            cx,
        );
    });

    let emitted = events
        .borrow()
        .iter()
        .rev()
        .find_map(|e| match e {
            Output::Change { text, .. } => Some(text.clone()),
            _ => None,
        })
        .expect("expected Change event after Enter");

    assert_eq!(emitted, "first\r\n\r\nsecond");
    assert!(
        !emitted.replace("\r\n", "").contains('\n'),
        "found bare LF in CRLF output: {emitted:?}"
    );
    assert!(
        !emitted.replace("\r\n", "").contains('\r'),
        "found bare CR in CRLF output: {emitted:?}"
    );
}

#[gpui::test]
fn multibyte_search_replace_replace_all_and_obstruction(cx: &mut TestAppContext) {
    let initial = "foo 😀 日本語 foo 🎉 テスト foo".to_string();
    let (view, events, vcx) = mount(
        cx,
        InitialProps {
            initial_content: initial,
            initial_content_revision: 3,
            ..Default::default()
        },
    );

    // Enable a top-right find widget wide enough to cover line 0 right side.
    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| {
            surface.set_find_widget_size(10_000.0, 48.0, window, cx);
            surface.search("FOO".to_string(), SearchStep::Current, window, cx);
        });
    });

    assert_eq!(last_search_result(&events), Some(("FOO".to_string(), 0, 3, true)));

    // Tiny widget at top-right that does not overlap the first match.
    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| {
            surface.set_find_widget_size(1.0, 1.0, window, cx);
        });
    });
    assert_eq!(last_search_result(&events), Some(("FOO".to_string(), 0, 3, false)));

    // Step to second match.
    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| {
            surface.search("FOO".to_string(), SearchStep::Next, window, cx);
        });
    });
    assert_eq!(last_search_result(&events).map(|(_, i, c, _)| (i, c)), Some((1, 3)));

    // Replace current (second) match only.
    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| {
            surface.replace("BAR".to_string(), false, window, cx);
        });
    });
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "foo 😀 日本語 BAR 🎉 テスト foo"
        );
    });
    assert_eq!(last_search_result(&events).map(|(_, _, c, _)| c), Some(2));

    // Replace all remaining matches cleanly (UTF-8 vs UTF-16 length check).
    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| {
            surface.replace("QUX".to_string(), true, window, cx);
        });
    });
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "QUX 😀 日本語 BAR 🎉 テスト QUX"
        );
    });
    assert_eq!(last_search_result(&events).map(|(_, i, c, _)| (i, c)), Some((-1, 0)));

    // Clear search.
    vcx.update(|_, cx| {
        view.update(cx, |surface, cx| surface.clear_search(cx));
    });
    assert_eq!(last_search_result(&events), Some((String::new(), -1, 0, false)));
}

#[gpui::test]
fn ime_japanese_composition_marked_text_cancel_and_commit(cx: &mut TestAppContext) {
    let (view, _events, vcx) = mount(
        cx,
        InitialProps {
            initial_content: "prefix ".to_string(),
            initial_content_revision: 1,
            ..Default::default()
        },
    );

    vcx.update(|window, cx| {
        let editor = view.read(cx).editor_state().clone();
        editor.update(cx, |state, cx| {
            state.set_selected_range(7..7, cx);
            // Marked composition: "にほん"
            state.replace_and_mark_text_in_range(None, "にほん", Some(0..3), window, cx);
            assert_eq!(state.marked_text_range(window, cx), Some(7..10));
            assert_eq!(state.value().as_ref(), "prefix にほん");

            // Cancel composition
            state.unmark_text(window, cx);
            state.replace_text_in_range(Some(7..10), "", window, cx);
            assert_eq!(state.marked_text_range(window, cx), None);
            assert_eq!(state.value().as_ref(), "prefix ");

            // Second composition then commit "日本語"
            state.replace_and_mark_text_in_range(None, "にほん", Some(0..3), window, cx);
            state.replace_and_mark_text_in_range(None, "日本", Some(0..2), window, cx);
            assert_eq!(state.marked_text_range(window, cx), Some(7..9));
            state.replace_text_in_range(None, "日本語", window, cx);
            assert_eq!(state.marked_text_range(window, cx), None);
            assert_eq!(state.value().as_ref(), "prefix 日本語");
        });
    });
}

#[gpui::test]
fn dispatch_actions_undo_redo_cut_copy_paste_and_tab_indent(cx: &mut TestAppContext) {
    let (view, _events, vcx) = mount(
        cx,
        InitialProps {
            initial_content: "hello".to_string(),
            initial_content_revision: 1,
            ..Default::default()
        },
    );

    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| surface.focus(window, cx));
        let editor = view.read(cx).editor_state().clone();
        editor.update(cx, |state, cx| {
            state.set_selected_range(0..5, cx);
        });
    });
    draw(vcx);

    // Copy + Paste + Undo + Redo
    vcx.update(|window, cx| {
        let focus = view.read(cx).focus_handle(cx);
        focus.dispatch_action(&Copy, window, cx);
        assert_eq!(
            cx.read_from_clipboard().and_then(|c| c.text()),
            Some("hello".to_string())
        );

        focus.dispatch_action(&Cut, window, cx);
        assert_eq!(view.read(cx).editor_state().read(cx).value().as_ref(), "");

        focus.dispatch_action(&Paste, window, cx);
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "hello"
        );

        focus.dispatch_action(&Undo, window, cx);
        assert_eq!(view.read(cx).editor_state().read(cx).value().as_ref(), "");

        focus.dispatch_action(&Redo, window, cx);
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "hello"
        );

        // Paste external text and Tab indent.
        cx.write_to_clipboard(ClipboardItem::new_string("world".to_string()));
        let editor = view.read(cx).editor_state().clone();
        editor.update(cx, |state, cx| {
            state.set_selected_range(0..0, cx);
        });
        focus.dispatch_action(&IndentInline, window, cx);
        let after_indent = view.read(cx).editor_state().read(cx).value().to_string();
        assert!(
            after_indent.starts_with(' ') || after_indent.starts_with('\t'),
            "expected Tab indent at start of line, got {after_indent:?}"
        );
    });
}

#[gpui::test]
fn presented_false_blurs_focus_and_emits_focus_change(cx: &mut TestAppContext) {
    let (view, events, vcx) = mount(
        cx,
        InitialProps {
            presented: true,
            initial_content: "tab".to_string(),
            initial_content_revision: 1,
            ..Default::default()
        },
    );

    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| surface.focus(window, cx));
    });
    draw(vcx);
    vcx.update(|window, cx| {
        assert!(view.read(cx).focus_handle(cx).is_focused(window));
    });
    assert!(events.borrow().contains(&Output::FocusChange { focused: true }));
    events.borrow_mut().clear();

    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| surface.set_presented(false, window, cx));
    });
    draw(vcx);

    vcx.update(|window, cx| {
        assert!(!view.read(cx).focus_handle(cx).is_focused(window));
    });
    assert!(events.borrow().contains(&Output::FocusChange { focused: false }));
}

#[gpui::test]
fn app_shortcuts_forward_to_actions_and_bubbling_key_down_listeners(cx: &mut TestAppContext) {
    let indent_key = if cfg!(target_os = "macos") {
        "cmd-]"
    } else {
        "ctrl-]"
    };
    let outdent_key = if cfg!(target_os = "macos") {
        "cmd-["
    } else {
        "ctrl-["
    };
    let is_mac = cfg!(target_os = "macos");

    struct RootWrapper {
        surface: Entity<CodeEditorSurface>,
        root_key_downs: Rc<RefCell<Vec<String>>>,
    }
    impl Render for RootWrapper {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            let hits = self.root_key_downs.clone();
            div()
                .size_full()
                .on_key_down(move |event: &KeyDownEvent, _, cx| {
                    hits.borrow_mut().push(event.keystroke.key.clone());
                    // Register a new unrelated binding during dispatch to verify
                    // deferred shortcut restoration never discards it.
                    cx.bind_keys([KeyBinding::new("ctrl-shift-m", AppDynamicAction, None)]);
                })
                .child(self.surface.clone())
        }
    }

    let palette_hits = Rc::new(RefCell::new(0usize));
    let outdent_hits = Rc::new(RefCell::new(0usize));
    let dynamic_hits = Rc::new(RefCell::new(0usize));
    let root_key_downs = Rc::new(RefCell::new(Vec::new()));
    let p_hits = palette_hits.clone();
    let o_hits = outdent_hits.clone();
    let d_hits = dynamic_hits.clone();

    cx.update(|cx| {
        cx.bind_keys([
            KeyBinding::new("ctrl-k", AppCommandPalette, None),
            KeyBinding::new(outdent_key, AppOutdentShortcut, None),
        ]);
        cx.on_action(move |_: &AppCommandPalette, _| {
            *p_hits.borrow_mut() += 1;
        });
        cx.on_action(move |_: &AppOutdentShortcut, _| {
            *o_hits.borrow_mut() += 1;
        });
        cx.on_action(move |_: &AppDynamicAction, _| {
            *d_hits.borrow_mut() += 1;
        });
    });

    let emit = Rc::new(|_| {});
    let props = InitialProps {
        presented: true,
        initial_content: "hello".to_string(),
        initial_content_revision: 1,
        app_shortcuts: vec![
            AppShortcut {
                code: "KeyK".to_string(),
                ctrl: true,
                ..Default::default()
            },
            AppShortcut {
                code: "BracketRight".to_string(),
                ctrl: !is_mac,
                meta: is_mac,
                ..Default::default()
            },
            AppShortcut {
                code: "BracketLeft".to_string(),
                ctrl: !is_mac,
                meta: is_mac,
                ..Default::default()
            },
        ],
        ..Default::default()
    };

    let mut surface_out = None;
    let r_hits = root_key_downs.clone();
    let (_, vcx) = cx.add_window_view(|window, cx| {
        window.activate_window();
        let surface = cx.new(|cx| CodeEditorSurface::new(props, emit, window, cx));
        surface_out = Some(surface.clone());
        RootWrapper {
            surface,
            root_key_downs: r_hits,
        }
    });
    let view = surface_out.unwrap();
    draw(vcx);

    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| surface.focus(window, cx));
    });
    draw(vcx);

    // Non-shadowed shortcut (`ctrl-k`) reaches outer GPUI action binding.
    vcx.update(|window, cx| {
        window.dispatch_keystroke(Keystroke::parse("ctrl-k").unwrap(), cx);
    });
    assert_eq!(*palette_hits.borrow(), 1);

    // Shadowed `"Input"` shortcut (`cmd-[` on macOS, `ctrl-[` elsewhere) with
    // an outer action binding reaches that outer action without outdenting.
    vcx.update(|window, cx| {
        window.dispatch_keystroke(Keystroke::parse(outdent_key).unwrap(), cx);
    });
    assert_eq!(*outdent_hits.borrow(), 1);

    // Shadowed `"Input"` shortcut (`cmd-]` on macOS, `ctrl-]` elsewhere) with
    // NO outer action binding bubbles to the ancestor `on_key_down` listener
    // exactly once without indenting.
    root_key_downs.borrow_mut().clear();
    vcx.update(|window, cx| {
        window.dispatch_keystroke(Keystroke::parse(indent_key).unwrap(), cx);
    });
    vcx.run_until_parked();
    assert_eq!(*root_key_downs.borrow(), vec!["]".to_string()]);
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "hello",
            "{indent_key} must not indent when listed in appShortcuts"
        );
    });

    // The binding registered by the ancestor listener during dispatch survived
    // deferred restoration of the `"Input"` binding.
    vcx.update(|window, cx| {
        window.dispatch_keystroke(Keystroke::parse("ctrl-shift-m").unwrap(), cx);
    });
    assert_eq!(*dynamic_hits.borrow(), 1);

    // After removing the indent shortcut from `appShortcuts`, the restored
    // `"Input"` binding indents again.
    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| {
            surface.update_props(
                InitialProps {
                    presented: true,
                    initial_content: "hello".to_string(),
                    initial_content_revision: 1,
                    app_shortcuts: Vec::new(),
                    ..Default::default()
                },
                window,
                cx,
            );
        });
    });
    vcx.update(|window, cx| {
        window.dispatch_keystroke(Keystroke::parse(indent_key).unwrap(), cx);
    });
    vcx.run_until_parked();
    vcx.read(|cx| {
        let after = view.read(cx).editor_state().read(cx).value().to_string();
        assert!(
            after.starts_with(' ') || after.starts_with('\t'),
            "expected restored {indent_key} binding to indent, got {after:?}"
        );
    });
}

#[test]
fn light_and_dark_themes_set_explicit_foreground_and_22_roles() {
    let dark = ResolvedTheme::from_json(DARK_THEME_JSON);
    let dark_style = dark.editor_style();
    assert_eq!(dark_style.background, rgba(0x181b_1aff).into());
    assert_eq!(dark_style.foreground, rgba(0xe6eb_e8ff).into());
    assert_eq!(dark_style.caret, rgba(0xf4f7_f5ff).into());
    assert_eq!(
        dark_style.highlight_styles.style("unmapped.token").and_then(|s| s.color),
        Some(rgba(0xe6eb_e8ff).into())
    );
    assert_eq!(
        dark_style.highlight_styles.style("constructor").and_then(|s| s.color),
        Some(rgba(0xffcb_6bff).into())
    );
    assert_eq!(
        dark_style.highlight_styles.style("function.definition").and_then(|s| s.color),
        Some(rgba(0x82cf_ffff).into())
    );
    assert_eq!(
        dark_style.highlight_styles.style("diff.plus").and_then(|s| s.color),
        Some(rgba(0xc3e8_8dff).into())
    );
    assert_eq!(
        dark_style.highlight_styles.style("diff.minus").and_then(|s| s.color),
        Some(rgba(0xf071_78ff).into())
    );
    assert_eq!(
        dark_style.highlight_styles.style("string.special.symbol").and_then(|s| s.color),
        Some(rgba(0xff53_70ff).into())
    );
    assert_eq!(
        dark_style.highlight_styles.style("label").and_then(|s| s.color),
        Some(rgba(0xc792_eaff).into())
    );
    assert_eq!(
        dark_style.highlight_styles.style("tag.doctype").and_then(|s| s.color),
        Some(rgba(0xc792_eaff).into())
    );
    assert_eq!(
        dark_style.highlight_styles.style("type").and_then(|s| s.color),
        Some(rgba(0xffcb_6bff).into())
    );
    // `type` must never swallow `typename`.
    assert_eq!(
        dark_style.highlight_styles.style("typename").and_then(|s| s.color),
        Some(rgba(0xe6eb_e8ff).into())
    );

    let light = ResolvedTheme::from_json(LIGHT_THEME_JSON);
    let light_style = light.editor_style();
    assert_eq!(light_style.background, rgba(0xffff_ffff).into());
    assert_eq!(light_style.foreground, rgba(0x1818_1bff).into());
    assert_eq!(
        light_style.highlight_styles.style("unmapped.token").and_then(|s| s.color),
        Some(rgba(0x1818_1bff).into())
    );
    assert_eq!(
        light_style.highlight_styles.style("punctuation").and_then(|s| s.color),
        Some(rgba(0x2429_2fff).into())
    );

    // Verify real Tree-sitter output on TypeScript uses Paseo's explicit
    // dark/light foreground for parameters and punctuation, never opposite-mode colors.
    let ts_sample = "function greet(name?: string): void { console.log(name); }";
    let rope = gpui_base::input::Rope::from(ts_sample);
    let mut ts_hl = gpui_component::highlighter::SyntaxHighlighter::new("typescript");
    ts_hl.update(None, &rope, None);
    for (label, theme, expected_fg) in [
        ("dark", &dark, dark_style.foreground),
        ("light", &light, light_style.foreground),
    ] {
        let styles = ts_hl.styles(&(0..ts_sample.len()), theme.resolver.as_ref());
        assert!(!styles.is_empty(), "{label} highlighter returned no styles");
        for (range, style) in styles {
            let color = style.color.unwrap_or(expected_fg);
            assert!(
                color.a > 0.0,
                "{label} token {:?} ({range:?}) was transparent",
                &ts_sample[range.clone()]
            );
            if label == "dark" {
                assert!(
                    color.l > 0.35,
                    "dark token {:?} rendered too dark ({color:?})",
                    &ts_sample[range.clone()]
                );
            } else {
                assert!(
                    color.l < 0.65,
                    "light token {:?} rendered too light ({color:?})",
                    &ts_sample[range.clone()]
                );
            }
        }
    }

    // CoreText generic monospace fallback.
    assert_ne!(resolve_font_family("monospace"), "monospace");
    assert_ne!(resolve_font_family("ui-monospace"), "ui-monospace");
    assert_eq!(resolve_font_family("JetBrains Mono, monospace"), "JetBrains Mono");

    // Canonical language aliases.
    assert_eq!(canonical_language_name("jsx"), "javascript");
    assert_eq!(canonical_language_name("mdx"), "markdown");
    assert_eq!(canonical_language_name("scss"), "css");
    assert_eq!(canonical_language_name("c-sharp"), "csharp");
    assert_eq!(canonical_language_name(""), "");
}

#[test]
fn all_35_kit_tree_sitter_languages_route_through_highlighter_factory() {
    let factory = highlighter_factory();
    let expected = [
        "astro", "bash", "c", "cmake", "cpp", "csharp", "css", "diff", "ejs", "elixir", "erb",
        "go", "graphql", "html", "java", "javascript", "jsdoc", "json", "kotlin", "lua", "make",
        "markdown", "php", "proto", "python", "ruby", "rust", "scala", "sql", "svelte", "swift",
        "toml", "tsx", "typescript", "yaml", "zig",
    ];
    for lang in expected {
        let highlighter = factory(lang);
        assert!(
            highlighter.is_some(),
            "expected highlighter_factory() to provide a grammar for {lang}"
        );
    }
    for (alias, canonical) in [
        ("jsx", "javascript"),
        ("mdx", "markdown"),
        ("scss", "css"),
        ("c-sharp", "csharp"),
    ] {
        let highlighter = factory(alias).unwrap_or_else(|| panic!("missing factory for {alias}"));
        assert_eq!(highlighter.language().as_ref(), canonical);
    }
    assert!(factory("").is_none());
    assert!(factory("plaintext").is_none());
}
