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

    // Shared rn-gpui CSS font-stack resolver: generic monospace tokens and
    // uninstalled stacks fall back to the platform monospace font rather than
    // passing raw CSS strings or falling back to proportional sans.
    assert_ne!(resolve_font_family("monospace"), "monospace");
    assert_ne!(resolve_font_family("ui-monospace"), "ui-monospace");
    assert_eq!(
        resolve_font_family("'MissingFont', monospace"),
        resolve_font_family("monospace")
    );
    assert_eq!(
        resolve_font_family("MissingFont"),
        resolve_font_family("monospace")
    );
    assert_eq!(
        resolve_font_family(""),
        resolve_font_family("monospace")
    );

    // Canonical language aliases.
    assert_eq!(canonical_language_name("jsx"), "javascript");
    assert_eq!(canonical_language_name("mdx"), "markdown");
    assert_eq!(canonical_language_name("scss"), "scss");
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
        ("scss", "scss"),
        ("c-sharp", "csharp"),
    ] {
        let highlighter = factory(alias).unwrap_or_else(|| panic!("missing factory for {alias}"));
        assert_eq!(highlighter.language().as_ref(), canonical);
    }
    assert!(factory("").is_none());
    assert!(factory("plaintext").is_none());
}

#[test]
fn extra_tree_sitter_grammars_compile_and_produce_distinct_token_roles() {
    let dark = ResolvedTheme::from_json(DARK_THEME_JSON);
    let fg = dark.foreground;
    let factory = highlighter_factory();
    let registry = gpui_component::highlighter::LanguageRegistry::singleton();

    let samples: &[(&str, &str)] = &[
        (
            "vue",
            r#"<template>
  <!-- greeting -->
  <div class="card" :title="label" @click="increment">
    <span>{{ count }}</span>
  </div>
</template>
<script lang="ts">
import { ref } from "vue";
export const count = ref<number>(0);
</script>
<style lang="scss">
.card { color: #ff5500; }
</style>
"#,
        ),
        (
            "nix",
            r#"{ pkgs ? import <nixpkgs> {} }:
# Build helper
let
  name = "paseo";
  enabled = true;
in
pkgs.mkShell {
  packages = [ pkgs.rustc pkgs.cargo ];
  shellHook = ''echo ${name}'';
  count = 42;
}
"#,
        ),
        (
            "hcl",
            r#"# Primary cluster config
variable "region" {
  type    = string
  default = "us-east-1"
}

resource "aws_instance" "web" {
  ami           = "ami-123456"
  instance_type = "t3.micro"
  count         = 2
  enabled       = true
}
"#,
        ),
        (
            "dockerfile",
            r#"# Multi-stage build
FROM rust:1.85 AS builder
WORKDIR /app
COPY Cargo.toml Cargo.lock ./
ENV RUST_LOG=info
ARG VERSION=1.0
RUN cargo build --release
EXPOSE 8080
CMD ["/app/server"]
"#,
        ),
        (
            "dart",
            r#"// Entry point
import 'dart:async';

class Counter {
  int value = 0;

  void increment(int step) {
    if (step > 0) {
      value += step;
    }
  }
}

void main() {
  final counter = Counter();
  print('count=${counter.value}');
}
"#,
        ),
        (
            "powershell",
            r#"# Deploy script
param(
  [string]$Environment = "staging",
  [int]$Retries = 3
)

function Invoke-Deploy {
  if ($Retries -gt 0) {
    Write-Host "Deploying to $Environment"
    return $true
  }
  return $false
}
"#,
        ),
        (
            "groovy",
            r#"// Build helper
package com.example

import java.util.List

class Greeter {
    String prefix = "Hello";

    def greet(List<String> names) {
        if (names.isEmpty()) {
            return "${prefix}, world!"
        }
        return "${prefix}, ${names[0]}"
    }
}
"#,
        ),
        (
            "ini",
            r#"# Application settings
[server]
host = 127.0.0.1
port = 8080
debug = true

[database]
url = postgres://localhost/paseo
"#,
        ),
        (
            "r",
            r#"# Compute summary
library(stats)

summarize_values <- function(xs, scale = 1.5) {
  if (length(xs) == 0) {
    return(NULL)
  }
  result <- mean(xs) * scale
  message("done")
  return(result)
}
"#,
        ),
        (
            "xml",
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!-- Configuration -->
<config env="prod" version="2">
  <endpoint name="api" secure="true">https://example.com</endpoint>
  <item id="1" />
</config>
"#,
        ),
        (
            "scss",
            r#"// Card theme
@import "variables";
$primary: #c792ea;
$spacing: 12px;

@mixin flex-center {
  display: flex;
  align-items: center;
}

.card {
  @include flex-center;
  padding: $spacing;
  color: $primary;

  &:hover {
    opacity: 0.9;
  }
}
"#,
        ),
    ];

    for &(lang, sample) in samples {
        let canonical = canonical_language_name(lang);
        assert_eq!(
            canonical, lang,
            "expected canonical_language_name({lang:?}) to resolve to {lang:?}, got {canonical:?}"
        );

        let config = registry
            .language(lang)
            .unwrap_or_else(|| panic!("{lang} not registered in LanguageRegistry"));
        let grammar = config
            .language
            .as_ref()
            .unwrap_or_else(|| panic!("{lang} has no tree-sitter grammar"));

        // Verify highlights + injections queries compile with zero errors so
        // SyntaxHighlighter can never silently fall back to inert mode.
        tree_sitter::Query::new(grammar, &config.highlights)
            .unwrap_or_else(|err| panic!("{lang} highlights.scm failed to compile: {err}"));
        if !config.injections.is_empty() {
            tree_sitter::Query::new(grammar, &config.injections)
                .unwrap_or_else(|err| panic!("{lang} injections.scm failed to compile: {err}"));
        }

        let highlighter = factory(lang)
            .unwrap_or_else(|| panic!("expected highlighter_factory() to resolve {lang}"));
        assert_eq!(highlighter.language().as_ref(), lang);

        let rope = gpui_base::input::Rope::from(sample);
        let mut sh = gpui_component::highlighter::SyntaxHighlighter::new(lang);
        sh.update(None, &rope, None);
        let tree = sh
            .tree()
            .unwrap_or_else(|| panic!("{lang} produced no parse tree"));
        assert!(
            !tree.root_node().has_error(),
            "{lang} sample failed to parse cleanly: {}",
            tree.root_node().to_sexp()
        );

        let styles = sh.styles(&(0..sample.len()), dark.resolver.as_ref());
        assert!(!styles.is_empty(), "{lang} produced no highlight styles");

        let distinct_colors: std::collections::BTreeSet<_> = styles
            .iter()
            .filter_map(|(_, style)| style.color)
            .filter(|color| *color != fg)
            .map(|color| {
                (
                    (color.h * 1000.0).round() as i32,
                    (color.s * 1000.0).round() as i32,
                    (color.l * 1000.0).round() as i32,
                )
            })
            .collect();
        assert!(
            distinct_colors.len() >= 3,
            "{lang} produced fewer than 3 distinct non-default highlight colors ({}): {distinct_colors:?}",
            distinct_colors.len()
        );
    }

    // Explicitly dropped languages stay plain text.
    for dropped in ["perl", "latex"] {
        assert_eq!(canonical_language_name(dropped), "");
        assert!(factory(dropped).is_none());
    }
}

#[test]
fn shared_language_parity_manifest_matches_highlighter_factory() {
    #[derive(serde::Deserialize)]
    struct ParityManifest {
        supported: std::collections::BTreeMap<String, String>,
        dropped: Vec<String>,
    }

    let manifest: ParityManifest =
        serde_json::from_str(include_str!("../../language-parity.json"))
            .expect("language-parity.json must parse");
    let factory = highlighter_factory();

    for (canonical, expected) in &manifest.supported {
        assert_eq!(
            canonical_language_name(canonical),
            expected.as_str(),
            "canonical_language_name({canonical:?}) drifted from language-parity.json"
        );
        let highlighter = factory(canonical)
            .unwrap_or_else(|| panic!("highlighter_factory() returned None for {canonical}"));
        assert_eq!(highlighter.language().as_ref(), expected.as_str());
    }

    for dropped in &manifest.dropped {
        assert_eq!(
            canonical_language_name(dropped),
            "",
            "dropped language {dropped:?} must map to plain text"
        );
        assert!(
            factory(dropped).is_none(),
            "dropped language {dropped:?} must not resolve a highlighter"
        );
    }
}

#[test]
fn vue_keeps_plain_attribute_values_as_strings_while_injecting_expressions_and_typed_blocks() {
    let dark = ResolvedTheme::from_json(DARK_THEME_JSON);
    let _ = highlighter_factory();
    let sample = r#"<template>
  <div title="123" @click="count + 1">{{ total }}</div>
</template>
<script lang="ts">
const n: number = 42;
</script>
<style lang="scss">
$accent: #82aaff;
</style>
"#;
    let rope = gpui_base::input::Rope::from(sample);
    let mut sh = gpui_component::highlighter::SyntaxHighlighter::new("vue");
    sh.update(None, &rope, None);
    let styles = sh.styles(&(0..sample.len()), dark.resolver.as_ref());

    let color_at = |needle: &str| {
        let start = sample
            .find(needle)
            .unwrap_or_else(|| panic!("missing needle {needle:?}"));
        let end = start + needle.len();
        styles
            .iter()
            .rev()
            .find(|(range, _)| range.start <= start && range.end >= end)
            .and_then(|(_, style)| style.color)
            .unwrap_or_else(|| panic!("no highlight style covering {needle:?} ({start}..{end})"))
    };

    let string_color: gpui::Hsla = rgba(0xc3e8_8dff).into();
    let number_color: gpui::Hsla = rgba(0xf78c_6cff).into();
    let type_color: gpui::Hsla = rgba(0xffcb_6bff).into();
    let property_color: gpui::Hsla = rgba(0x89dd_ffff).into();

    // Plain HTML attribute value must keep string color, never injected JS number color.
    assert_eq!(color_at("123"), string_color);

    // Directive expression must receive injected TypeScript highlighting.
    let click_num_start = sample.find("count + 1").unwrap() + "count + ".len();
    let click_num_color = styles
        .iter()
        .rev()
        .find(|(range, _)| range.start <= click_num_start && range.end > click_num_start)
        .and_then(|(_, style)| style.color)
        .expect("missing style for directive numeric literal");
    assert_eq!(click_num_color, number_color);

    // Typed <script lang="ts"> must receive TypeScript highlighting.
    assert_eq!(color_at("number"), type_color);
    assert_eq!(color_at("42"), number_color);

    // Typed <style lang="scss"> must use SCSS highlighting (not overwritten by CSS).
    assert_eq!(color_at("$accent"), property_color);
}

/// Mirrors `rn-gpui`'s `KeyboardRoot` + `RNNode` (`node_view.rs` click focus,
/// `boundary_view.rs` `handle_node_key_down` `is_target` bubbling, and
/// `app_menu.rs` `edit_focused_in_window`) around `CodeEditorSurface`.
struct RnHostHarness {
    root_focus: gpui::FocusHandle,
    surface: Entity<CodeEditorSurface>,
    controller: Rc<crate::view::CodeEditorController>,
    top_key_downs: Rc<RefCell<Vec<String>>>,
}

impl RnHostHarness {
    fn node_focus(&self, cx: &gpui::App) -> Option<gpui::FocusHandle> {
        use react_native_gpui::extensions::InteractiveComponent as _;
        self.controller.focus_handle(cx)
    }
}

impl Render for RnHostHarness {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let root_focus = self.root_focus.clone();
        let node_focus = self.node_focus(cx);
        let click_focus = node_focus.clone().unwrap_or_else(|| root_focus.clone());
        let key_focus = node_focus;
        let controller = self.controller.clone();
        let top_key_downs = self.top_key_downs.clone();

        div()
            .size_full()
            .track_focus(&root_focus)
            .child(
                div()
                    .size_full()
                    .on_mouse_down(gpui::MouseButton::Left, move |_, window, cx| {
                        // Exact mirror of `node_view.rs:2605` `press_focus_handle` -> `window.focus`.
                        window.focus(&click_focus, cx);
                    })
                    .on_key_down(move |event: &KeyDownEvent, window, cx| {
                        use react_native_gpui::extensions::InteractiveComponent as _;
                        // Exact mirror of `boundary_view.rs:2098` `handle_node_key_down`.
                        let is_target = key_focus
                            .as_ref()
                            .is_some_and(|handle| handle.is_focused(window));
                        if !is_target {
                            return;
                        }
                        if controller.claims_keystroke(&event.keystroke, cx) {
                            controller.on_key_down(event, window, cx);
                            cx.stop_propagation();
                            return;
                        }
                        top_key_downs.borrow_mut().push(event.keystroke.key.clone());
                    })
                    .child(self.surface.clone()),
            )
    }
}

fn mount_interactive(
    cx: &mut TestAppContext,
    props: InitialProps,
) -> (
    Entity<RnHostHarness>,
    Entity<CodeEditorSurface>,
    Rc<crate::view::CodeEditorController>,
    Rc<RefCell<Vec<String>>>,
    &mut VisualTestContext,
) {
    let controller = Rc::new(crate::view::CodeEditorController::new());
    let top_key_downs = Rc::new(RefCell::new(Vec::new()));
    let mut surface_out = None;
    let ctrl = controller.clone();
    let keys = top_key_downs.clone();

    let (harness, vcx) = cx.add_window_view(|window, cx| {
        window.activate_window();
        let root_focus = cx.focus_handle();
        let surface = cx.new(|cx| CodeEditorSurface::new(props, Rc::new(|_| {}), window, cx));
        ctrl.attach(&surface);
        surface_out = Some(surface.clone());
        RnHostHarness {
            root_focus,
            surface,
            controller: ctrl,
            top_key_downs: keys,
        }
    });
    draw(vcx);
    (harness, surface_out.unwrap(), controller, top_key_downs, vcx)
}

#[gpui::test]
fn interactive_click_to_focus_preserves_editor_focus_and_accepts_typing(cx: &mut TestAppContext) {
    use react_native_gpui::extensions::InteractiveComponent as _;

    let (harness, surface, controller, _top_key_downs, vcx) = mount_interactive(
        cx,
        InitialProps {
            initial_content: "hello".to_string(),
            initial_content_revision: 1,
            ..Default::default()
        },
    );

    let (root_focus, editor_focus) = vcx.read(|cx| {
        (
            harness.read(cx).root_focus.clone(),
            surface.read(cx).focus_handle(cx),
        )
    });
    assert_eq!(
        vcx.read(|cx| controller.focus_handle(cx)),
        Some(editor_focus.clone()),
        "InteractiveComponent::focus_handle must expose EditorState's FocusHandle"
    );
    assert!(
        vcx.read(|cx| controller.takes_text(cx)),
        "InteractiveComponent::takes_text must be true for a code editor"
    );

    // Start focused on root View (tag 2), then click inside the editor text area.
    vcx.update(|window, cx| {
        window.focus(&root_focus, cx);
    });
    draw(vcx);
    assert_eq!(vcx.update(|window, cx| window.focused(cx)), Some(root_focus.clone()));

    let click_point = vcx.read(|cx| {
        let bounds = surface
            .read(cx)
            .editor_state()
            .read(cx)
            .text_bounds()
            .expect("editor must have laid out text bounds");
        gpui::point(bounds.left() + px(16.0), bounds.top() + px(8.0))
    });
    vcx.simulate_mouse_down(click_point, gpui::MouseButton::Left, gpui::Modifiers::none());
    vcx.simulate_mouse_up(click_point, gpui::MouseButton::Left, gpui::Modifiers::none());
    draw(vcx);

    assert_eq!(
        vcx.update(|window, cx| window.focused(cx)),
        Some(editor_focus.clone()),
        "clicking inside the editor must keep focus on EditorState instead of dropping to root View"
    );

    // Typing, Enter, and Backspace work immediately after clicking without needing Cmd+F -> Escape.
    vcx.update(|window, cx| {
        let editor = surface.read(cx).editor_state().clone();
        editor.update(cx, |state, cx| {
            state.set_selected_range(5..5, cx);
        });
        window.dispatch_keystroke(Keystroke::parse("a").unwrap(), cx);
        window.dispatch_keystroke(Keystroke::parse("enter").unwrap(), cx);
        window.dispatch_keystroke(Keystroke::parse("b").unwrap(), cx);
        window.dispatch_keystroke(Keystroke::parse("backspace").unwrap(), cx);
    });
    vcx.read(|cx| {
        assert_eq!(
            surface.read(cx).editor_state().read(cx).value().as_ref(),
            "helloa\n"
        );
    });

    // Clicking a second time inside the editor must still preserve focus.
    vcx.simulate_mouse_down(click_point, gpui::MouseButton::Left, gpui::Modifiers::none());
    vcx.simulate_mouse_up(click_point, gpui::MouseButton::Left, gpui::Modifiers::none());
    draw(vcx);
    assert_eq!(
        vcx.update(|window, cx| window.focused(cx)),
        Some(editor_focus),
        "repeated click inside the editor must keep focus on EditorState"
    );
}

#[gpui::test]
fn interactive_edit_commands_and_ctrl_shift_z_redo_dispatch_to_editor(cx: &mut TestAppContext) {
    use react_native_gpui::extensions::InteractiveComponent as _;
    use react_native_gpui::extensions::input::EditCommand;

    let (_harness, surface, controller, _top_key_downs, vcx) = mount_interactive(
        cx,
        InitialProps {
            initial_content: "hello world".to_string(),
            initial_content_revision: 1,
            ..Default::default()
        },
    );

    vcx.update(|window, cx| {
        surface.update(cx, |surface, cx| surface.focus(window, cx));
    });
    draw(vcx);

    // Edit-menu accelerators and printable characters must not be claimed, so
    // `app_menu.rs` routes Edit shortcuts to `on_edit_command` and GPUI routes
    // typed text to `ElementInputHandler`.
    let unclaimed_keys: &[&str] = if cfg!(target_os = "macos") {
        &[
            "cmd-z",
            "cmd-shift-z",
            "cmd-x",
            "cmd-c",
            "cmd-v",
            "cmd-shift-v",
            "cmd-a",
            "a",
            "j",
        ]
    } else {
        &[
            "ctrl-z",
            "ctrl-shift-z",
            "ctrl-y",
            "ctrl-x",
            "ctrl-c",
            "ctrl-v",
            "ctrl-shift-v",
            "ctrl-a",
            "a",
            "j",
        ]
    };
    for &key in unclaimed_keys {
        let stroke = Keystroke::parse(key).unwrap();
        assert!(
            !vcx.read(|cx| controller.claims_keystroke(&stroke, cx)),
            "{key} must remain unclaimed so app_menu / IME handle it"
        );
    }

    // Exercise all 6 EditCommand variants via `InteractiveComponent::on_edit_command`.
    vcx.update(|window, cx| {
        assert!(controller.on_edit_command(EditCommand::SelectAll, window, cx));
        assert_eq!(
            surface.read(cx).editor_state().read(cx).selected_value().as_ref(),
            "hello world"
        );

        assert!(controller.on_edit_command(EditCommand::Copy, window, cx));
        assert_eq!(
            cx.read_from_clipboard().and_then(|c| c.text()),
            Some("hello world".to_string())
        );

        assert!(controller.on_edit_command(EditCommand::Cut, window, cx));
        assert_eq!(surface.read(cx).editor_state().read(cx).value().as_ref(), "");

        assert!(controller.on_edit_command(EditCommand::Paste, window, cx));
        assert_eq!(
            surface.read(cx).editor_state().read(cx).value().as_ref(),
            "hello world"
        );

        assert!(controller.on_edit_command(EditCommand::Undo, window, cx));
        assert_eq!(surface.read(cx).editor_state().read(cx).value().as_ref(), "");

        assert!(controller.on_edit_command(EditCommand::Redo, window, cx));
        assert_eq!(
            surface.read(cx).editor_state().read(cx).value().as_ref(),
            "hello world"
        );
    });

    // Non-macOS `ctrl-shift-z` keybinding must also redo via `"Input"` bindings.
    #[cfg(not(target_os = "macos"))]
    vcx.update(|window, cx| {
        window.dispatch_keystroke(Keystroke::parse("ctrl-z").unwrap(), cx);
        assert_eq!(surface.read(cx).editor_state().read(cx).value().as_ref(), "");
        window.dispatch_keystroke(Keystroke::parse("ctrl-shift-z").unwrap(), cx);
        assert_eq!(
            surface.read(cx).editor_state().read(cx).value().as_ref(),
            "hello world"
        );
    });

    // Hidden tabs (`presented = false`) must decline Edit commands.
    vcx.update(|window, cx| {
        surface.update(cx, |surface, cx| surface.set_presented(false, window, cx));
        assert!(!controller.on_edit_command(EditCommand::Copy, window, cx));
    });
}

#[gpui::test]
fn interactive_app_shortcuts_stay_unclaimed_and_bubble_to_top_key_down(cx: &mut TestAppContext) {
    use react_native_gpui::extensions::InteractiveComponent as _;

    let is_mac = cfg!(target_os = "macos");
    let app_shortcut_cases: &[(&str, &str)] = if is_mac {
        &[("cmd-s", "s"), ("cmd-f", "f"), ("cmd-k", "k")]
    } else {
        &[("ctrl-s", "s"), ("ctrl-f", "f"), ("ctrl-k", "k")]
    };
    let indent_cases: &[&str] = if is_mac {
        &["cmd-[", "cmd-]"]
    } else {
        &["ctrl-[", "ctrl-]"]
    };

    let (_harness, surface, controller, top_key_downs, vcx) = mount_interactive(
        cx,
        InitialProps {
            presented: true,
            initial_content: "hello".to_string(),
            initial_content_revision: 1,
            app_shortcuts: vec![
                AppShortcut {
                    code: "KeyS".to_string(),
                    ctrl: !is_mac,
                    meta: is_mac,
                    ..Default::default()
                },
                AppShortcut {
                    code: "KeyF".to_string(),
                    ctrl: !is_mac,
                    meta: is_mac,
                    ..Default::default()
                },
                AppShortcut {
                    code: "KeyK".to_string(),
                    ctrl: !is_mac,
                    meta: is_mac,
                    ..Default::default()
                },
            ],
            ..Default::default()
        },
    );

    vcx.update(|window, cx| {
        surface.update(cx, |surface, cx| surface.focus(window, cx));
    });
    draw(vcx);

    for &(spec, expected_key) in app_shortcut_cases {
        let stroke = Keystroke::parse(spec).unwrap();
        assert!(
            !vcx.read(|cx| controller.claims_keystroke(&stroke, cx)),
            "appShortcut {spec} must not be claimed"
        );
        top_key_downs.borrow_mut().clear();
        vcx.update(|window, cx| {
            window.dispatch_keystroke(stroke, cx);
        });
        vcx.run_until_parked();
        assert_eq!(
            *top_key_downs.borrow(),
            vec![expected_key.to_string()],
            "appShortcut {spec} must bubble to RNNode topKeyDown -> KeyboardRoot"
        );
    }

    vcx.read(|cx| {
        assert_eq!(
            surface.read(cx).editor_state().read(cx).value().as_ref(),
            "hello",
            "appShortcuts must not mutate editor buffer"
        );
    });

    // Non-appShortcut `cmd/ctrl-[` (`Outdent`) and `cmd/ctrl-]` (`Indent`) are
    // claimed so `rn-gpui`'s navigation interceptor yields to `EditorState`'s
    // `"Input"` bindings.
    for &spec in indent_cases {
        let stroke = Keystroke::parse(spec).unwrap();
        assert!(
            vcx.read(|cx| controller.claims_keystroke(&stroke, cx)),
            "non-appShortcut {spec} must be claimed over desktop navigation back/forward"
        );
    }

    // Hidden editor (`presented = false`) claims nothing.
    let outdent_stroke = Keystroke::parse(indent_cases[0]).unwrap();
    vcx.update(|window, cx| {
        surface.update(cx, |surface, cx| surface.set_presented(false, window, cx));
    });
    assert!(!vcx.read(|cx| controller.claims_keystroke(&outdent_stroke, cx)));
}

fn dispatch_keys(vcx: &mut VisualTestContext, specs: &[&'static str]) {
    let strokes: Vec<Keystroke> = specs
        .iter()
        .map(|spec| {
            Keystroke::parse(spec).unwrap_or_else(|err| panic!("invalid keystroke {spec:?}: {err}"))
        })
        .collect();
    vcx.update(move |window, cx| {
        for stroke in strokes {
            window.dispatch_keystroke(stroke, cx);
        }
    });
    vcx.run_until_parked();
}

fn vim_modes(events: &Rc<RefCell<Vec<Output>>>) -> Vec<String> {
    events
        .borrow()
        .iter()
        .filter_map(|e| match e {
            Output::VimMode { mode } => Some(mode.clone()),
            _ => None,
        })
        .collect()
}

fn save_count(events: &Rc<RefCell<Vec<Output>>>) -> usize {
    events
        .borrow()
        .iter()
        .filter(|e| matches!(e, Output::Save))
        .count()
}

#[gpui::test]
fn vim_mode_transitions_and_payloads(cx: &mut TestAppContext) {
    let (view, events, vcx) = mount(
        cx,
        InitialProps {
            initial_content: "hello world\nsecond line\nthird line".to_string(),
            initial_content_revision: 1,
            vim_enabled: true,
            ..Default::default()
        },
    );

    assert_eq!(vim_modes(&events), vec!["NORMAL".to_string()]);
    assert!(!vcx.read(|cx| view.read(cx).editor_state().read(cx).is_editable()));

    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| surface.focus(window, cx));
    });
    draw(vcx);
    events.borrow_mut().clear();

    // NORMAL -> INSERT -> NORMAL (Escape)
    dispatch_keys(vcx, &["i"]);
    assert_eq!(vim_modes(&events), vec!["INSERT"]);
    assert!(vcx.read(|cx| view.read(cx).editor_state().read(cx).is_editable()));
    dispatch_keys(vcx, &["escape"]);
    assert_eq!(vim_modes(&events), vec!["INSERT", "NORMAL"]);
    assert!(!vcx.read(|cx| view.read(cx).editor_state().read(cx).is_editable()));

    // NORMAL -> INSERT -> NORMAL (Ctrl-[)
    events.borrow_mut().clear();
    dispatch_keys(vcx, &["a", "ctrl-["]);
    assert_eq!(vim_modes(&events), vec!["INSERT", "NORMAL"]);

    // VISUAL, VISUAL LINE, VISUAL BLOCK, REPLACE
    events.borrow_mut().clear();
    dispatch_keys(vcx, &["v", "l", "escape"]);
    assert_eq!(vim_modes(&events), vec!["VISUAL", "NORMAL"]);

    events.borrow_mut().clear();
    dispatch_keys(vcx, &["shift-v", "j", "escape"]);
    assert_eq!(vim_modes(&events), vec!["VISUAL LINE", "NORMAL"]);

    events.borrow_mut().clear();
    dispatch_keys(vcx, &["ctrl-v", "j", "l", "escape"]);
    assert_eq!(vim_modes(&events), vec!["VISUAL BLOCK", "NORMAL"]);

    events.borrow_mut().clear();
    dispatch_keys(vcx, &["g", "g", "shift-r", "shift-x", "escape"]);
    assert_eq!(vim_modes(&events), vec!["REPLACE", "NORMAL"]);
    vcx.read(|cx| {
        assert!(
            view.read(cx)
                .editor_state()
                .read(cx)
                .value()
                .starts_with("X"),
            "Replace mode must overwrite character in place"
        );
    });

    // Toggling vimEnabled off clears mode and restores editable EditorState.
    events.borrow_mut().clear();
    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| {
            surface.update_props(
                InitialProps {
                    vim_enabled: false,
                    ..Default::default()
                },
                window,
                cx,
            );
        });
    });
    assert_eq!(vim_modes(&events), vec![""]);
    assert!(vcx.read(|cx| view.read(cx).editor_state().read(cx).is_editable()));

    // Toggling vimEnabled back on emits NORMAL and re-engages read-only.
    events.borrow_mut().clear();
    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| {
            surface.update_props(
                InitialProps {
                    vim_enabled: true,
                    ..Default::default()
                },
                window,
                cx,
            );
        });
    });
    assert_eq!(vim_modes(&events), vec!["NORMAL"]);
    assert!(!vcx.read(|cx| view.read(cx).editor_state().read(cx).is_editable()));
}

#[gpui::test]
fn vim_ex_write_emits_save_and_shows_command_line_feedback(cx: &mut TestAppContext) {
    let (view, events, vcx) = mount(
        cx,
        InitialProps {
            initial_content: "hello\nworld".to_string(),
            initial_content_revision: 1,
            vim_enabled: true,
            ..Default::default()
        },
    );

    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| surface.focus(window, cx));
    });
    draw(vcx);

    dispatch_keys(vcx, &[":", "w"]);
    assert_eq!(
        vcx.read(|cx| view.read(cx).vim_command_line_display()),
        Some(":w".to_string())
    );
    // Rendering the command-line bar inside CodeEditorSurface must succeed cleanly.
    draw(vcx);
    dispatch_keys(vcx, &["enter"]);
    assert_eq!(save_count(&events), 1);
    assert_eq!(
        vcx.read(|cx| view.read(cx).vim_command_line_display()),
        None
    );

    // :write and :wq also emit Save.
    dispatch_keys(vcx, &[":", "w", "r", "i", "t", "e", "enter"]);
    assert_eq!(save_count(&events), 2);

    dispatch_keys(vcx, &[":", "w", "q", "enter"]);
    assert_eq!(save_count(&events), 3);

    // Buffer must remain untouched by :w/:write/:wq.
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "hello\nworld"
        );
    });
}

#[gpui::test]
fn vim_search_forward_backward_next_previous_and_nohlsearch(cx: &mut TestAppContext) {
    let (view, _events, vcx) = mount(
        cx,
        InitialProps {
            initial_content: "foo bar\nbaz foo\nfoo".to_string(),
            initial_content_revision: 1,
            vim_enabled: true,
            ..Default::default()
        },
    );

    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| surface.focus(window, cx));
    });
    draw(vcx);

    dispatch_keys(vcx, &["/", "f", "o", "o"]);
    assert_eq!(
        vcx.read(|cx| view.read(cx).vim_command_line_display()),
        Some("/foo".to_string())
    );
    dispatch_keys(vcx, &["enter"]);
    assert_eq!(
        vcx.read(|cx| view.read(cx).editor_state().read(cx).cursor()),
        12
    );

    // `n` jumps to next match, then wraps to 0; `N` jumps back.
    dispatch_keys(vcx, &["n"]);
    assert_eq!(
        vcx.read(|cx| view.read(cx).editor_state().read(cx).cursor()),
        16
    );
    dispatch_keys(vcx, &["n"]);
    assert_eq!(
        vcx.read(|cx| view.read(cx).editor_state().read(cx).cursor()),
        0
    );
    dispatch_keys(vcx, &["shift-n"]);
    assert_eq!(
        vcx.read(|cx| view.read(cx).editor_state().read(cx).cursor()),
        16
    );

    // `?bar<CR>` searches backward.
    dispatch_keys(vcx, &["?", "b", "a", "r", "enter"]);
    assert_eq!(
        vcx.read(|cx| view.read(cx).editor_state().read(cx).cursor()),
        4
    );
}

#[gpui::test]
fn vim_single_undo_step_for_multi_edit_commands(cx: &mut TestAppContext) {
    let (view, _events, vcx) = mount(
        cx,
        InitialProps {
            initial_content: "alpha foo\nbeta foo\ngamma foo".to_string(),
            initial_content_revision: 1,
            vim_enabled: true,
            ..Default::default()
        },
    );

    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| surface.focus(window, cx));
    });
    draw(vcx);

    // Multi-line global substitute `:%s/foo/bar/g` commits as ONE undo step.
    dispatch_keys(
        vcx,
        &[
            ":", "%", "s", "/", "f", "o", "o", "/", "b", "a", "r", "/", "g", "enter",
        ],
    );
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "alpha bar\nbeta bar\ngamma bar"
        );
    });
    dispatch_keys(vcx, &["u"]);
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "alpha foo\nbeta foo\ngamma foo",
            "multi-line :%s must undo in a single `u` step"
        );
    });

    // `dd` deletes line 1; single `u` restores it; `ctrl-r` redoes it.
    dispatch_keys(vcx, &["d", "d"]);
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "beta foo\ngamma foo"
        );
    });
    dispatch_keys(vcx, &["u"]);
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "alpha foo\nbeta foo\ngamma foo"
        );
    });
    dispatch_keys(vcx, &["ctrl-r"]);
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "beta foo\ngamma foo"
        );
    });

    // `ciw` deletes word, typing replaces it, `<Esc>` returns to Normal; ONE `u` undoes the entire change!
    dispatch_keys(vcx, &["c", "i", "w", "x", "y", "escape"]);
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "xy foo\ngamma foo"
        );
    });
    dispatch_keys(vcx, &["u"]);
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "beta foo\ngamma foo",
            "ciw + typing + <Esc> must undo in one single `u` step"
        );
    });
    dispatch_keys(vcx, &["ctrl-r"]);
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "xy foo\ngamma foo"
        );
    });
}

#[gpui::test]
fn vim_readonly_blocks_ime_in_normal_mode_and_allows_ime_in_insert_mode(cx: &mut TestAppContext) {
    let (view, _events, vcx) = mount(
        cx,
        InitialProps {
            initial_content: "hello".to_string(),
            initial_content_revision: 1,
            vim_enabled: true,
            ..Default::default()
        },
    );

    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| surface.focus(window, cx));
    });
    draw(vcx);

    // Normal mode is read-only: IME preedit and composed dead-key commits must NOT mutate buffer.
    vcx.update(|window, cx| {
        let editor = view.read(cx).editor_state().clone();
        editor.update(cx, |state, cx| {
            assert!(!state.is_editable());
            state.replace_and_mark_text_in_range(None, "にほん", Some(0..3), window, cx);
            state.replace_text_in_range(None, "é", window, cx);
            assert_eq!(state.marked_text_range(window, cx), None);
            assert_eq!(state.value().as_ref(), "hello");
        });
    });

    // Enter Insert mode (`a` at index 0 -> caret at 1): IME commits cleanly.
    dispatch_keys(vcx, &["$", "a"]);
    vcx.update(|window, cx| {
        let editor = view.read(cx).editor_state().clone();
        editor.update(cx, |state, cx| {
            assert!(state.is_editable());
            state.replace_and_mark_text_in_range(None, "にほん", Some(0..3), window, cx);
            assert!(state.marked_text_range(window, cx).is_some());
        });
    });

    // Pressing Escape while IME preedit is active must NOT exit Insert mode.
    dispatch_keys(vcx, &["escape"]);
    assert!(vcx.read(|cx| view.read(cx).editor_state().read(cx).is_editable()));

    // Commit IME text, then Escape exits to Normal mode and re-enables read-only.
    vcx.update(|window, cx| {
        let editor = view.read(cx).editor_state().clone();
        editor.update(cx, |state, cx| {
            state.replace_text_in_range(None, "日本語", window, cx);
            assert_eq!(state.marked_text_range(window, cx), None);
            assert_eq!(state.value().as_ref(), "hello日本語");
        });
    });
    dispatch_keys(vcx, &["escape"]);
    assert!(!vcx.read(|cx| view.read(cx).editor_state().read(cx).is_editable()));
    // Undo history from Insert mode survives returning to read-only Normal mode.
    dispatch_keys(vcx, &["u"]);
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "hello"
        );
    });
}

#[gpui::test]
fn vim_preserves_crlf_under_open_delete_and_put(cx: &mut TestAppContext) {
    let (view, events, vcx) = mount(
        cx,
        InitialProps {
            initial_content: "first\r\nsecond\r\nthird".to_string(),
            initial_content_revision: 1,
            line_separator: "\r\n".to_string(),
            vim_enabled: true,
            ..Default::default()
        },
    );

    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| surface.focus(window, cx));
    });
    draw(vcx);
    events.borrow_mut().clear();

    let assert_pure_crlf = |text: &str, expected: &str| {
        assert_eq!(text, expected);
        assert!(
            !text.replace("\r\n", "").contains('\n'),
            "bare LF found in {text:?}"
        );
        assert!(
            !text.replace("\r\n", "").contains('\r'),
            "bare CR found in {text:?}"
        );
    };

    // `o` opens below with CRLF.
    dispatch_keys(vcx, &["o", "a", "escape"]);
    vcx.read(|cx| {
        assert_pure_crlf(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "first\r\na\r\nsecond\r\nthird",
        );
    });

    // `O` opens above with CRLF.
    dispatch_keys(vcx, &["g", "g", "shift-o", "z", "escape"]);
    vcx.read(|cx| {
        assert_pure_crlf(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "z\r\nfirst\r\na\r\nsecond\r\nthird",
        );
    });

    // `dd` on line 0 and `p` below line 1 keeps pure CRLF.
    dispatch_keys(vcx, &["d", "d", "p"]);
    vcx.read(|cx| {
        assert_pure_crlf(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "first\r\nz\r\na\r\nsecond\r\nthird",
        );
    });

    // `Gdd` on the last line leaves no trailing CR.
    dispatch_keys(vcx, &["shift-g", "d", "d"]);
    vcx.read(|cx| {
        assert_pure_crlf(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "first\r\nz\r\na\r\nsecond",
        );
    });

    // Every emitted Change event must carry pure CRLF.
    for ev in events.borrow().iter() {
        if let Output::Change { text, .. } = ev {
            assert!(
                !text.replace("\r\n", "").contains('\n')
                    && !text.replace("\r\n", "").contains('\r'),
                "emitted Change had mixed newlines: {text:?}"
            );
        }
    }
}

#[gpui::test]
fn vim_presented_false_disables_interceptor_and_clears_pending_state(cx: &mut TestAppContext) {
    let (view, _events, vcx) = mount(
        cx,
        InitialProps {
            presented: true,
            initial_content: "alpha\nbeta".to_string(),
            initial_content_revision: 1,
            vim_enabled: true,
            ..Default::default()
        },
    );

    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| surface.focus(window, cx));
    });
    draw(vcx);

    // Start an incomplete command line `:w` then hide the panel.
    dispatch_keys(vcx, &[":", "w"]);
    assert_eq!(
        vcx.read(|cx| view.read(cx).vim_command_line_display()),
        Some(":w".to_string())
    );

    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| surface.set_presented(false, window, cx));
    });
    draw(vcx);

    vcx.read(|cx| {
        assert!(view.read(cx).editor_state().read(cx).is_editable());
        assert_eq!(view.read(cx).vim_command_line_display(), None);
    });

    // Keystrokes while hidden must not edit the buffer or trigger Vim.
    dispatch_keys(vcx, &["d", "d"]);
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "alpha\nbeta"
        );
    });

    // Re-presenting restores read-only Normal mode with clean pending state.
    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| {
            surface.set_presented(true, window, cx);
            surface.focus(window, cx);
        });
    });
    draw(vcx);
    assert!(!vcx.read(|cx| view.read(cx).editor_state().read(cx).is_editable()));
    // Single `d` does NOT delete immediately because earlier pending state was cleared.
    dispatch_keys(vcx, &["d"]);
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "alpha\nbeta"
        );
    });
}

#[gpui::test]
fn vim_app_shortcuts_always_forward_in_normal_and_insert_modes(cx: &mut TestAppContext) {
    let is_mac = cfg!(target_os = "macos");
    let cases: &[(&str, &str)] = if is_mac {
        &[("cmd-s", "s"), ("cmd-f", "f"), ("cmd-k", "k")]
    } else {
        &[("ctrl-s", "s"), ("ctrl-f", "f"), ("ctrl-k", "k")]
    };

    let (_harness, surface, _controller, top_key_downs, vcx) = mount_interactive(
        cx,
        InitialProps {
            presented: true,
            initial_content: "hello world".to_string(),
            initial_content_revision: 1,
            vim_enabled: true,
            app_shortcuts: vec![
                AppShortcut {
                    code: "KeyS".to_string(),
                    ctrl: !is_mac,
                    meta: is_mac,
                    ..Default::default()
                },
                AppShortcut {
                    code: "KeyF".to_string(),
                    ctrl: !is_mac,
                    meta: is_mac,
                    ..Default::default()
                },
                AppShortcut {
                    code: "KeyK".to_string(),
                    ctrl: !is_mac,
                    meta: is_mac,
                    ..Default::default()
                },
            ],
            ..Default::default()
        },
    );

    vcx.update(|window, cx| {
        surface.update(cx, |surface, cx| surface.focus(window, cx));
    });
    draw(vcx);

    // Normal mode: every appShortcut forwards to Paseo.
    for &(spec, expected) in cases {
        top_key_downs.borrow_mut().clear();
        dispatch_keys(vcx, &[spec]);
        assert_eq!(
            *top_key_downs.borrow(),
            vec![expected.to_string()],
            "Normal mode must forward appShortcut {spec}"
        );
    }

    // Insert mode: every appShortcut still forwards to Paseo.
    dispatch_keys(vcx, &["i"]);
    for &(spec, expected) in cases {
        top_key_downs.borrow_mut().clear();
        dispatch_keys(vcx, &[spec]);
        assert_eq!(
            *top_key_downs.borrow(),
            vec![expected.to_string()],
            "Insert mode must forward appShortcut {spec}"
        );
    }
    vcx.read(|cx| {
        assert_eq!(
            surface.read(cx).editor_state().read(cx).value().as_ref(),
            "hello world",
            "appShortcuts must not insert characters"
        );
    });
}

#[gpui::test]
fn vim_set_content_reload_resets_visual_and_pending_state_and_clamps_cursor(cx: &mut TestAppContext) {
    let (view, events, vcx) = mount(
        cx,
        InitialProps {
            initial_content: "abcdefghijklmnopqrstuvwxyz\nsecond line".to_string(),
            initial_content_revision: 1,
            vim_enabled: true,
            ..Default::default()
        },
    );

    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| surface.focus(window, cx));
    });
    draw(vcx);

    // Move to col 20 and enter Visual mode.
    dispatch_keys(vcx, &["2", "0", "l", "v", "l"]);
    events.borrow_mut().clear();

    // External reload shrinks the document to 5 bytes.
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
        "setContent must never emit Change"
    );
    assert_eq!(vim_modes(&events), vec!["NORMAL"]);
    vcx.read(|cx| {
        let editor = view.read(cx).editor_state().read(cx);
        assert_eq!(editor.value().as_ref(), "short");
        assert!(!editor.is_editable());
        // Clamped to a valid Normal-mode character offset (<= 4 for "short").
        assert_eq!(editor.cursor(), 4);
    });
}

#[gpui::test]
fn vim_disabled_bypasses_vim_completely(cx: &mut TestAppContext) {
    let (view, events, vcx) = mount(
        cx,
        InitialProps {
            initial_content: String::new(),
            initial_content_revision: 1,
            vim_enabled: false,
            ..Default::default()
        },
    );

    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| surface.focus(window, cx));
    });
    draw(vcx);

    dispatch_keys(vcx, &["i", "j", "k", "d", "d", ":"]);
    vcx.read(|cx| {
        let editor = view.read(cx).editor_state().read(cx);
        assert!(editor.is_editable());
        assert_eq!(editor.value().as_ref(), "ijkdd:");
    });
    assert!(vim_modes(&events).is_empty());
    assert_eq!(save_count(&events), 0);
}

#[gpui::test]
fn vim_panefind_replace_shrinking_visual_block_exits_visual_without_panicking(
    cx: &mut TestAppContext,
) {
    let (view, events, vcx) = mount(
        cx,
        InitialProps {
            initial_content: "abcdef".to_string(),
            initial_content_revision: 1,
            vim_enabled: true,
            ..Default::default()
        },
    );

    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| surface.focus(window, cx));
    });
    draw(vcx);

    // Move to the last character (`f` at byte 5) and enter Visual Block.
    dispatch_keys(vcx, &["$", "ctrl-v"]);
    assert_eq!(vim_modes(&events).last().map(String::as_str), Some("VISUAL BLOCK"));
    events.borrow_mut().clear();

    // PaneFind shrinks the entire buffer from 6 bytes down to 1 byte (`"x"`).
    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| {
            surface.search("abcdef".to_string(), SearchStep::Current, window, cx);
            surface.replace("x".to_string(), false, window, cx);
        });
    });
    draw(vcx);

    assert_eq!(vim_modes(&events), vec!["NORMAL"]);
    vcx.read(|cx| {
        let editor = view.read(cx).editor_state().read(cx);
        assert_eq!(editor.value().as_ref(), "x");
        assert!(!editor.is_editable());
        assert_eq!(editor.cursor(), 0);
    });
}

#[gpui::test]
fn vim_undo_after_panefind_replace_during_insert_mode_never_duplicates_text(
    cx: &mut TestAppContext,
) {
    let (view, _events, vcx) = mount(
        cx,
        InitialProps {
            initial_content: "abc".to_string(),
            initial_content_revision: 1,
            vim_enabled: true,
            ..Default::default()
        },
    );

    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| surface.focus(window, cx));
    });
    draw(vcx);

    // Enter Insert mode at byte 0 and type `X` -> `"Xabc"`.
    dispatch_keys(vcx, &["i", "shift-x"]);
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "Xabc"
        );
    });

    // PaneFind deletes `b` while still in Insert mode -> `"Xac"`.
    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| {
            surface.search("b".to_string(), SearchStep::Current, window, cx);
            surface.replace(String::new(), false, window, cx);
        });
    });
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "Xac"
        );
    });

    // Exit Insert mode and undo/redo step by step: must visit only real states.
    dispatch_keys(vcx, &["escape", "u"]);
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "Xabc",
            "first undo must revert the PaneFind edit cleanly"
        );
    });

    dispatch_keys(vcx, &["u"]);
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "abc",
            "second undo must revert Insert typing without duplicating text"
        );
    });

    dispatch_keys(vcx, &["ctrl-r"]);
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "Xabc"
        );
    });

    dispatch_keys(vcx, &["ctrl-r"]);
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "Xac"
        );
    });
}

#[gpui::test]
fn vim_commands_ending_in_u_record_undo_and_redo_history(cx: &mut TestAppContext) {
    let (view, _events, vcx) = mount(
        cx,
        InitialProps {
            initial_content: "ABC".to_string(),
            initial_content_revision: 1,
            vim_enabled: true,
            ..Default::default()
        },
    );

    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| surface.focus(window, cx));
    });
    draw(vcx);

    // `ru` replaces `A` with `u`, then `u` undoes and `Ctrl-R` redoes it.
    dispatch_keys(vcx, &["r", "u"]);
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "uBC"
        );
    });
    dispatch_keys(vcx, &["u"]);
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "ABC",
            "`ru` must be undoable"
        );
    });
    dispatch_keys(vcx, &["ctrl-r"]);
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "uBC"
        );
    });

    // Visual `vu` lowercases `B` at col 1, then `u` undoes and `Ctrl-R` redoes it.
    dispatch_keys(vcx, &["l", "v", "u"]);
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "ubC"
        );
    });
    dispatch_keys(vcx, &["u"]);
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "uBC",
            "visual lowercase `vu` must be undoable"
        );
    });
    dispatch_keys(vcx, &["ctrl-r"]);
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "ubC"
        );
    });
}

#[gpui::test]
fn platform_key_down_plain_enter_and_basic_editing_keys_without_simulated_ime(
    cx: &mut TestAppContext,
) {
    use gpui::{KeyDownEvent, Modifiers, PlatformInput};

    fn send_platform_key_down(
        vcx: &mut VisualTestContext,
        key: &str,
        modifiers: Modifiers,
        key_char: Option<&str>,
    ) {
        let keystroke = Keystroke {
            modifiers,
            key: key.to_string(),
            key_char: key_char.map(str::to_string),
        };
        vcx.update(|window, cx| {
            window.dispatch_event(
                PlatformInput::KeyDown(KeyDownEvent {
                    keystroke,
                    is_held: false,
                    prefer_character_input: false,
                }),
                cx,
            );
        });
        vcx.run_until_parked();
    }

    let (view, _events, vcx) = mount(
        cx,
        InitialProps {
            presented: true,
            initial_content: "{}".to_string(),
            initial_content_revision: 1,
            language: "typescript".to_string(),
            ..Default::default()
        },
    );

    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| surface.focus(window, cx));
        let editor = view.read(cx).editor_state().clone();
        editor.update(cx, |state, cx| state.set_selected_range(1..1, cx));
    });
    draw(vcx);

    // Real macOS `parse_keystroke` emits `key: "enter", key_char: Some("\n")` and
    // relies on GPUI's `"Input"` `"enter"` binding (not a simulated-IME fallback,
    // because AppKit maps Return to `doCommandBySelector:insertNewline:`).
    send_platform_key_down(vcx, "enter", Modifiers::none(), Some("\n"));
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "{\n  \n}",
            "plain Enter must dispatch EditorState::enter (bracket split + indent) via PlatformInput::KeyDown"
        );
    });

    // Shift+Enter, Tab, Shift+Tab, Backspace, Delete, arrows, and Shift+Arrows
    // also run through `"Input"` keybindings without simulated IME.
    send_platform_key_down(
        vcx,
        "enter",
        Modifiers {
            shift: true,
            ..Default::default()
        },
        Some("\n"),
    );
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "{\n  \n  \n}"
        );
    });

    send_platform_key_down(vcx, "tab", Modifiers::none(), Some("\t"));
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "{\n  \n    \n}"
        );
    });

    send_platform_key_down(
        vcx,
        "tab",
        Modifiers {
            shift: true,
            ..Default::default()
        },
        None,
    );
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "{\n  \n  \n}"
        );
    });

    send_platform_key_down(vcx, "backspace", Modifiers::none(), None);
    send_platform_key_down(vcx, "backspace", Modifiers::none(), None);
    send_platform_key_down(vcx, "delete", Modifiers::none(), None);
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "{\n  \n}"
        );
    });

    // Arrow + Shift+Arrow selection + Backspace.
    send_platform_key_down(vcx, "left", Modifiers::none(), None);
    send_platform_key_down(
        vcx,
        "left",
        Modifiers {
            shift: true,
            ..Default::default()
        },
        None,
    );
    send_platform_key_down(vcx, "backspace", Modifiers::none(), None);
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "{\n \n}"
        );
    });
}

fn draw_cursor_quads(
    vcx: &mut VisualTestContext,
    theme: &ResolvedTheme,
) -> (Vec<gpui::Bounds<gpui::Pixels>>, Vec<gpui::Bounds<gpui::Pixels>>) {
    let cursor_bg = gpui::Background::from(theme.cursor);
    let fg_bg = gpui::Background::from(theme.foreground);
    let mut line_carets = Vec::new();
    let mut block_cursors = Vec::new();
    vcx.update(|window: &mut Window, cx| {
        window.refresh();
        let scale = window.scale_factor();
        let global_fg_bg =
            gpui::Background::from(gpui_base::Theme::global(cx).tokens.colors.foreground);
        window.draw(cx).clear(cx);
        for quad in window.painted_quads() {
            let logical = gpui::Bounds::new(
                gpui::point(
                    px(quad.bounds.origin.x.as_f32() / scale),
                    px(quad.bounds.origin.y.as_f32() / scale),
                ),
                gpui::size(
                    px(quad.bounds.size.width.as_f32() / scale),
                    px(quad.bounds.size.height.as_f32() / scale),
                ),
            );
            let logical_w = f32::from(logical.size.width);
            let logical_h = f32::from(logical.size.height);
            if logical_w <= 2.5
                && (8.0..=32.0).contains(&logical_h)
                && (quad.background == cursor_bg
                    || quad.background == fg_bg
                    || quad.background == global_fg_bg)
            {
                line_carets.push(logical);
            } else if quad.background == cursor_bg && logical_w > 2.5 {
                block_cursors.push(logical);
            }
        }
    });
    vcx.run_until_parked();
    (line_carets, block_cursors)
}

#[gpui::test]
fn vim_suppresses_native_line_caret_in_non_insert_modes_and_restores_in_insert_and_disabled(
    cx: &mut TestAppContext,
) {
    let theme = ResolvedTheme::from_json(DARK_THEME_JSON);
    let (view, _events, vcx) = mount(
        cx,
        InitialProps {
            initial_content: "alpha beta\ngamma delta\nepsilon".to_string(),
            initial_content_revision: 1,
            vim_enabled: true,
            appearance: DARK_THEME_JSON.to_string(),
            ..Default::default()
        },
    );

    // Verify `InputEditorStyle::resolved()` preserves sub-LSB suppression instead
    // of falling back to opaque foreground / accent on the live surface style.
    vcx.read(|cx| {
        let tokens = &gpui_base::Theme::global(cx).tokens;
        let normal_style = view.read(cx).active_editor_style().resolved(tokens);
        assert!(
            normal_style.caret.a > 0.0 && normal_style.caret.a < 1e-6,
            "NORMAL mode caret must bypass resolved() fallback and stay invisible: {:?}",
            normal_style.caret
        );
        assert_eq!(
            normal_style.selection, theme.selection,
            "NORMAL mode must keep theme selection intact"
        );
    });

    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| surface.focus(window, cx));
    });
    draw(vcx);

    // NORMAL mode: zero thin vertical line caret, one crisp block cursor.
    let (carets, blocks) = draw_cursor_quads(vcx, &theme);
    assert!(
        carets.is_empty(),
        "NORMAL mode must suppress native thin line caret, got {carets:?}"
    );
    assert_eq!(
        blocks.len(),
        1,
        "NORMAL mode must paint exactly one block cursor quad, got {blocks:?}"
    );
    let normal_height = f32::from(blocks[0].size.height);

    // VISUAL mode: zero thin line caret, native selection preserved, block cursor tracks backward head.
    dispatch_keys(vcx, &["$", "v", "b"]);
    vcx.read(|cx| {
        let tokens = &gpui_base::Theme::global(cx).tokens;
        let style = view.read(cx).active_editor_style().resolved(tokens);
        assert_eq!(
            style.selection, theme.selection,
            "characterwise VISUAL must preserve native selection highlight"
        );
    });
    let (carets, blocks) = draw_cursor_quads(vcx, &theme);
    assert!(
        carets.is_empty(),
        "VISUAL mode must suppress native thin line caret, got {carets:?}"
    );
    assert_eq!(
        blocks.len(),
        1,
        "VISUAL mode must paint a block cursor on head, got {blocks:?}"
    );
    let visual_head_x = f32::from(blocks[0].origin.x);
    dispatch_keys(vcx, &["escape", "$"]);
    let (_, eol_blocks) = draw_cursor_quads(vcx, &theme);
    assert!(
        visual_head_x < f32::from(eol_blocks[0].origin.x),
        "backward Visual selection head block must sit left of anchor: head_x={visual_head_x}, anchor_x={}",
        f32::from(eol_blocks[0].origin.x)
    );
    dispatch_keys(vcx, &["0"]);

    // VISUAL LINE mode: zero thin line caret, native selection preserved, one block cursor.
    dispatch_keys(vcx, &["shift-v", "j"]);
    vcx.read(|cx| {
        let tokens = &gpui_base::Theme::global(cx).tokens;
        let style = view.read(cx).active_editor_style().resolved(tokens);
        assert_eq!(
            style.selection, theme.selection,
            "VISUAL LINE must preserve native selection highlight"
        );
    });
    let (carets, blocks) = draw_cursor_quads(vcx, &theme);
    assert!(
        carets.is_empty(),
        "VISUAL LINE mode must suppress native thin line caret, got {carets:?}"
    );
    assert_eq!(
        blocks.len(),
        1,
        "VISUAL LINE mode must paint a block cursor on head, got {blocks:?}"
    );
    dispatch_keys(vcx, &["escape"]);

    // VISUAL BLOCK mode: zero thin line caret, continuous native selection wash suppressed,
    // one block cursor on head, and selection restored on Escape.
    dispatch_keys(vcx, &["ctrl-v", "j", "l"]);
    vcx.read(|cx| {
        let tokens = &gpui_base::Theme::global(cx).tokens;
        let vb_style = view.read(cx).active_editor_style().resolved(tokens);
        assert!(
            vb_style.selection.a > 0.0 && vb_style.selection.a < 1e-6,
            "VISUAL BLOCK must suppress Kit's continuous selection wash without falling back to accent: {:?}",
            vb_style.selection
        );
    });
    let (carets, blocks) = draw_cursor_quads(vcx, &theme);
    assert!(
        carets.is_empty(),
        "VISUAL BLOCK mode must suppress native thin line caret, got {carets:?}"
    );
    assert_eq!(
        blocks.len(),
        1,
        "VISUAL BLOCK mode must paint a block cursor on head, got {blocks:?}"
    );
    dispatch_keys(vcx, &["escape"]);
    vcx.read(|cx| {
        let tokens = &gpui_base::Theme::global(cx).tokens;
        let after_vb_style = view.read(cx).active_editor_style().resolved(tokens);
        assert_eq!(
            after_vb_style.selection, theme.selection,
            "exiting VISUAL BLOCK must restore theme selection color"
        );
    });

    // REPLACE mode: zero thin line caret, bottom underline cursor quad.
    dispatch_keys(vcx, &["shift-r"]);
    let (carets, blocks) = draw_cursor_quads(vcx, &theme);
    assert!(
        carets.is_empty(),
        "REPLACE mode must suppress native thin line caret, got {carets:?}"
    );
    assert_eq!(
        blocks.len(),
        1,
        "REPLACE mode must paint a cell-width cursor quad, got {blocks:?}"
    );
    let replace_height = f32::from(blocks[0].size.height);
    assert!(
        replace_height >= 2.0 && replace_height < normal_height * 0.5,
        "REPLACE mode must render a bottom underline shorter than Normal block: replace={replace_height}, normal={normal_height}"
    );
    dispatch_keys(vcx, &["escape"]);

    // INSERT mode: crisp native thin line caret restored, zero block cursor.
    dispatch_keys(vcx, &["i"]);
    let (carets, blocks) = draw_cursor_quads(vcx, &theme);
    assert_eq!(
        carets.len(),
        1,
        "INSERT mode must restore native thin line caret, got {carets:?}"
    );
    assert!(
        blocks.is_empty(),
        "INSERT mode must not paint a block cursor, got {blocks:?}"
    );
    dispatch_keys(vcx, &["escape"]);

    // Toggling vimEnabled = false: crisp native thin line caret restored, zero block cursor.
    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| {
            surface.update_props(
                InitialProps {
                    vim_enabled: false,
                    appearance: DARK_THEME_JSON.to_string(),
                    ..Default::default()
                },
                window,
                cx,
            );
        });
    });
    let (carets, blocks) = draw_cursor_quads(vcx, &theme);
    assert_eq!(
        carets.len(),
        1,
        "vimEnabled=false must restore native thin line caret, got {carets:?}"
    );
    assert!(
        blocks.is_empty(),
        "vimEnabled=false must not paint a block cursor, got {blocks:?}"
    );
}

#[gpui::test]
fn vim_block_cursor_renders_on_empty_lines_regular_chars_wide_chars_and_hides_unfocused(
    cx: &mut TestAppContext,
) {
    let theme = ResolvedTheme::from_json(DARK_THEME_JSON);

    // 1. Completely empty file `""`.
    let (view, _events, vcx) = mount(
        cx,
        InitialProps {
            initial_content: String::new(),
            initial_content_revision: 1,
            vim_enabled: true,
            appearance: DARK_THEME_JSON.to_string(),
            ..Default::default()
        },
    );
    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| surface.focus(window, cx));
    });
    draw(vcx);

    let (carets, blocks) = draw_cursor_quads(vcx, &theme);
    assert!(carets.is_empty(), "empty file NORMAL must hide line caret");
    assert_eq!(blocks.len(), 1, "empty file NORMAL must draw a block cursor");
    assert!(
        f32::from(blocks[0].size.width) > 4.0 && f32::from(blocks[0].size.height) > 8.0,
        "empty file block cursor must have non-zero cell bounds, got {:?}",
        blocks[0]
    );

    // 2. Only empty lines `"\n\n"` — blank first, middle, and trailing lines.
    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| {
            surface.set_content("\n\n".to_string(), 2, window, cx);
        });
    });
    draw(vcx);
    let mut line_tops = Vec::new();
    for line_idx in 0..3 {
        let (carets, blocks) = draw_cursor_quads(vcx, &theme);
        assert!(carets.is_empty(), "blank line {line_idx} must hide line caret");
        assert_eq!(
            blocks.len(),
            1,
            "blank line {line_idx} must draw a block cursor"
        );
        assert!(
            f32::from(blocks[0].size.width) > 4.0 && f32::from(blocks[0].size.height) > 8.0,
            "blank line {line_idx} block cursor must be non-zero, got {:?}",
            blocks[0]
        );
        line_tops.push(f32::from(blocks[0].origin.y));
        if line_idx < 2 {
            dispatch_keys(vcx, &["j"]);
        }
    }
    assert!(
        line_tops[1] > line_tops[0] && line_tops[2] > line_tops[1],
        "moving j down blank lines must advance block cursor y: {line_tops:?}"
    );

    // 3. `"foo\n\nbar"` — middle empty line at line 2 col 0 + sticky column across it.
    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| {
            surface.set_content("foo\n\nbar".to_string(), 3, window, cx);
        });
    });
    draw(vcx);
    dispatch_keys(vcx, &["l", "l"]); // col 2 on "foo" ('o')
    let (_, regular_blocks) = draw_cursor_quads(vcx, &theme);
    assert_eq!(regular_blocks.len(), 1);
    let regular_x = f32::from(regular_blocks[0].origin.x);
    let ascii_w = f32::from(regular_blocks[0].size.width);

    dispatch_keys(vcx, &["j"]); // onto middle empty line
    let (carets, empty_mid_blocks) = draw_cursor_quads(vcx, &theme);
    assert!(carets.is_empty());
    assert_eq!(
        empty_mid_blocks.len(),
        1,
        "middle empty line must draw a block cursor"
    );
    assert!(
        f32::from(empty_mid_blocks[0].size.width) > 4.0
            && f32::from(empty_mid_blocks[0].size.height) > 8.0,
        "middle empty line block cursor must have cell bounds, got {:?}",
        empty_mid_blocks[0]
    );
    assert!(
        f32::from(empty_mid_blocks[0].origin.x) < regular_x,
        "middle empty line block cursor must sit at col 0 (left of col 2)"
    );

    // Moving down again restores sticky column on "bar".
    dispatch_keys(vcx, &["j"]);
    let (_, bar_blocks) = draw_cursor_quads(vcx, &theme);
    assert_eq!(bar_blocks.len(), 1);
    assert!(
        (f32::from(bar_blocks[0].origin.x) - regular_x).abs() < 1.5,
        "sticky col should restore x after crossing empty line: expected ~{regular_x}, got {}",
        f32::from(bar_blocks[0].origin.x)
    );

    // 4. Wide Unicode character (2x advance in NoopTextSystem) & Light theme empty line.
    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| {
            surface.set_content("a🚀\n".to_string(), 4, window, cx);
        });
    });
    draw(vcx);
    dispatch_keys(vcx, &["g", "g", "l"]); // onto double-width emoji '🚀' (bytes 1..5)
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).cursor(),
            1,
            "cursor must sit on the wide emoji byte offset"
        );
    });
    let (_, wide_blocks) = draw_cursor_quads(vcx, &theme);
    assert_eq!(wide_blocks.len(), 1);
    let measured_wide_w = vcx.read(|cx| {
        let editor = view.read(cx).editor_state().read(cx);
        let bounds = editor
            .range_to_bounds(&(1.."a🚀".len()))
            .expect("wide glyph must have layout bounds");
        f32::from(bounds.size.width)
    });
    let painted_wide_w = f32::from(wide_blocks[0].size.width);
    assert!(
        measured_wide_w > ascii_w * 1.5,
        "fixture must exercise a wider glyph than ASCII: measured={measured_wide_w}, ascii={ascii_w}"
    );
    assert!(
        painted_wide_w > ascii_w * 1.5 && (painted_wide_w - measured_wide_w).abs() <= 1.0,
        "wide character block must match editor's measured advance: painted={painted_wide_w}, measured={measured_wide_w}, ascii={ascii_w}"
    );

    // Switch to Light theme on the trailing empty line.
    let light_theme = ResolvedTheme::from_json(LIGHT_THEME_JSON);
    dispatch_keys(vcx, &["j"]);
    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| {
            surface.update_props(
                InitialProps {
                    vim_enabled: true,
                    appearance: LIGHT_THEME_JSON.to_string(),
                    ..Default::default()
                },
                window,
                cx,
            );
        });
    });
    let (light_carets, light_blocks) = draw_cursor_quads(vcx, &light_theme);
    assert!(
        light_carets.is_empty(),
        "light theme empty line must suppress thin line caret"
    );
    assert_eq!(
        light_blocks.len(),
        1,
        "light theme empty line must paint block cursor"
    );

    // 5. Unfocused & `presented = false`: zero ghost block cursor.
    vcx.update(|window, cx| {
        window.blur(cx);
    });
    let (carets, blocks) = draw_cursor_quads(vcx, &light_theme);
    assert!(carets.is_empty());
    assert!(
        blocks.is_empty(),
        "unfocused editor must not leave a ghost block cursor, got {blocks:?}"
    );

    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| surface.focus(window, cx));
    });
    let (_, blocks) = draw_cursor_quads(vcx, &light_theme);
    assert_eq!(blocks.len(), 1, "refocusing must restore block cursor");

    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| surface.set_presented(false, window, cx));
    });
    let (carets, blocks) = draw_cursor_quads(vcx, &light_theme);
    assert!(carets.is_empty());
    assert!(
        blocks.is_empty(),
        "presented=false must hide block cursor, got {blocks:?}"
    );
}

#[gpui::test]
fn vim_empty_line_motions_and_edits_and_scrolled_cursor_tracking(cx: &mut TestAppContext) {
    let theme = ResolvedTheme::from_json(DARK_THEME_JSON);
    let (view, _events, vcx) = mount(
        cx,
        InitialProps {
            initial_content: "first\n\nthird".to_string(),
            initial_content_revision: 1,
            vim_enabled: true,
            appearance: DARK_THEME_JSON.to_string(),
            ..Default::default()
        },
    );
    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| surface.focus(window, cx));
    });
    draw(vcx);

    // Move onto empty middle line: `x` must be a no-op (must not delete `\n`).
    dispatch_keys(vcx, &["j", "x"]);
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "first\n\nthird"
        );
    });

    // `i` enters insert on empty line, typing works, Escape returns to Normal.
    dispatch_keys(vcx, &["i"]);
    vcx.update(|window, cx| {
        let editor = view.read(cx).editor_state().clone();
        editor.update(cx, |state, cx| {
            state.replace_text_in_range(None, "mid", window, cx);
        });
    });
    dispatch_keys(vcx, &["escape"]);
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "first\nmid\nthird"
        );
    });

    // `o` opens an empty line below; Escape back to Normal keeps cursor on that empty line.
    dispatch_keys(vcx, &["o", "escape"]);
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "first\nmid\n\nthird"
        );
    });
    let (_, blocks) = draw_cursor_quads(vcx, &theme);
    assert_eq!(blocks.len(), 1, "opened empty line must show block cursor");

    // `dd` deletes the empty line cleanly.
    dispatch_keys(vcx, &["d", "d"]);
    vcx.read(|cx| {
        assert_eq!(
            view.read(cx).editor_state().read(cx).value().as_ref(),
            "first\nmid\nthird"
        );
    });

    // Scrolled long document with empty lines at bottom: block cursor tracks scroll and stays within viewport.
    let mut long_doc = String::new();
    for i in 0..80 {
        if i == 75 {
            long_doc.push('\n');
        } else {
            long_doc.push_str(&format!("line {i}\n"));
        }
    }
    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| {
            surface.set_content(long_doc, 2, window, cx);
        });
    });
    draw(vcx);
    dispatch_keys(vcx, &["shift-g"]); // jump to last empty line (trailing empty line after final \n)
    let (carets, blocks) = draw_cursor_quads(vcx, &theme);
    assert!(carets.is_empty());
    assert_eq!(
        blocks.len(),
        1,
        "scrolled trailing empty line must draw block cursor"
    );
    vcx.read(|cx| {
        let editor_bounds = view.read(cx).editor_state().read(cx).input_bounds();
        let block = blocks[0];
        let y = f32::from(block.origin.y);
        assert!(
            y >= f32::from(editor_bounds.top()) - 1.0
                && y + f32::from(block.size.height) <= f32::from(editor_bounds.bottom()) + 2.0,
            "scrolled block cursor must stay inside viewport bounds: block={block:?}, viewport={editor_bounds:?}"
        );
    });

    // Scrolling the cursor's line out of view via scroll offset hides the block cursor.
    vcx.update(|_, cx| {
        let editor = view.read(cx).editor_state().clone();
        editor.update(cx, |state, cx| {
            state.set_scroll_offset(gpui::point(px(0.0), px(0.0)), cx);
        });
    });
    let (_, offscreen_blocks) = draw_cursor_quads(vcx, &theme);
    assert!(
        offscreen_blocks.is_empty(),
        "cursor scrolled off-screen must not paint outside viewport, got {offscreen_blocks:?}"
    );

    // Horizontal scroll placing col 0 strictly inside the line-number gutter strip
    // (still inside `input_bounds`, left of `text_viewport.left()`) must hide the block cursor.
    let long_line = "x".repeat(400);
    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| {
            surface.set_content(long_line, 3, window, cx);
        });
    });
    draw(vcx);
    dispatch_keys(vcx, &["0"]);
    let (_, col0_blocks) = draw_cursor_quads(vcx, &theme);
    assert_eq!(col0_blocks.len(), 1);
    let cell_w = f32::from(col0_blocks[0].size.width);
    let (input_left, gutter_w) = vcx.read(|cx| {
        let editor = view.read(cx).editor_state().read(cx);
        let input = editor.input_bounds();
        let last = editor.text_bounds().expect("text_bounds present");
        let col0 = editor.range_to_bounds(&(0..0)).expect("col0 bounds present");
        (
            f32::from(input.left()),
            f32::from(col0.origin.x - last.origin.x),
        )
    });
    assert!(
        gutter_w > cell_w + 4.0,
        "line-number gutter ({gutter_w}px) must be wider than one cursor cell ({cell_w}px)"
    );
    // Scroll left by just enough (`cell_w + 4px`) to move col 0 wholly inside the
    // line-number strip while staying strictly inside `input_bounds`.
    let scroll_into_gutter = -(cell_w + 4.0);
    vcx.update(|_, cx| {
        let editor = view.read(cx).editor_state().clone();
        editor.update(cx, |state, cx| {
            state.set_scroll_offset(gpui::point(px(scroll_into_gutter), px(0.0)), cx);
        });
    });
    let (_, behind_gutter_blocks) = draw_cursor_quads(vcx, &theme);
    vcx.read(|cx| {
        let editor = view.read(cx).editor_state().read(cx);
        let scrolled_col0 = editor.range_to_bounds(&(0..0)).expect("col0 still laid out");
        let x = f32::from(scrolled_col0.origin.x);
        assert!(
            x >= input_left && x + cell_w <= input_left + gutter_w,
            "scrolled col 0 cell [{x}, {}] must sit inside gutter strip [{input_left}, {}]",
            x + cell_w,
            input_left + gutter_w
        );
    });
    assert!(
        behind_gutter_blocks.is_empty(),
        "cursor scrolled into the line-number gutter strip must be clipped out, got {behind_gutter_blocks:?}"
    );
}

/// Test text system whose advance width depends on font family so a live
/// `monoFont` change at a fixed `codeFontSize` produces a measurable reshape.
struct FamilyWidthTextSystem;

impl gpui::PlatformTextSystem for FamilyWidthTextSystem {
    fn add_fonts(&self, _fonts: Vec<std::borrow::Cow<'static, [u8]>>) -> gpui::Result<()> {
        Ok(())
    }

    fn all_font_names(&self) -> Vec<String> {
        vec![".SystemUIFont".to_string(), "DejaVu Sans Mono".to_string(), "Menlo".to_string(), "Consolas".to_string()]
    }

    fn font_id(&self, descriptor: &gpui::Font) -> gpui::Result<gpui::FontId> {
        if descriptor.family.as_ref() == ".SystemUIFont" {
            Ok(gpui::FontId(1))
        } else {
            Ok(gpui::FontId(0))
        }
    }

    fn font_metrics(&self, font_id: gpui::FontId) -> gpui::FontMetrics {
        gpui::NoopTextSystem.font_metrics(font_id)
    }

    fn typographic_bounds(&self, font_id: gpui::FontId, glyph_id: gpui::GlyphId) -> gpui::Result<gpui::Bounds<f32>> {
        gpui::NoopTextSystem.typographic_bounds(font_id, glyph_id)
    }

    fn advance(&self, font_id: gpui::FontId, glyph_id: gpui::GlyphId) -> gpui::Result<gpui::Size<f32>> {
        gpui::NoopTextSystem.advance(font_id, glyph_id)
    }

    fn glyph_for_char(&self, font_id: gpui::FontId, ch: char) -> Option<gpui::GlyphId> {
        gpui::NoopTextSystem.glyph_for_char(font_id, ch)
    }

    fn glyph_raster_bounds(&self, params: &gpui::RenderGlyphParams) -> gpui::Result<gpui::Bounds<gpui::DevicePixels>> {
        gpui::NoopTextSystem.glyph_raster_bounds(params)
    }

    fn rasterize_glyph(
        &self,
        params: &gpui::RenderGlyphParams,
        raster_bounds: gpui::Bounds<gpui::DevicePixels>,
    ) -> gpui::Result<(gpui::Size<gpui::DevicePixels>, Vec<u8>)> {
        gpui::NoopTextSystem.rasterize_glyph(params, raster_bounds)
    }

    fn layout_line(&self, text: &str, font_size: gpui::Pixels, runs: &[gpui::FontRun]) -> gpui::LineLayout {
        let font_id = runs.first().map(|r| r.font_id).unwrap_or(gpui::FontId(0));
        let factor = if font_id == gpui::FontId(1) { 1.0 } else { 0.6 };
        let em_width = font_size * factor;
        let mut position = px(0.);
        let mut glyphs = Vec::with_capacity(text.len());
        for (ix, ch) in text.char_indices() {
            glyphs.push(gpui::ShapedGlyph {
                id: gpui::GlyphId(ch as u32),
                position: gpui::point(position, px(0.)),
                index: ix,
                is_emoji: false,
            });
            position += em_width;
        }
        let metrics = self.font_metrics(font_id);
        gpui::LineLayout {
            font_size,
            width: position,
            ascent: font_size * (metrics.ascent / metrics.units_per_em as f32),
            descent: font_size * (metrics.descent / metrics.units_per_em as f32),
            runs: if glyphs.is_empty() {
                Vec::new()
            } else {
                vec![gpui::ShapedRun { font_id, glyphs }]
            },
            len: text.len(),
        }
    }

    fn recommended_rendering_mode(
        &self,
        font_id: gpui::FontId,
        font_size: gpui::Pixels,
    ) -> gpui::TextRenderingMode {
        gpui::NoopTextSystem.recommended_rendering_mode(font_id, font_size)
    }
}

#[test]
fn live_mono_font_prop_change_updates_resolved_font_and_reshapes_lines() {
    let mut cx = TestAppContext::build_with_text_system(
        gpui::TestDispatcher::new(0),
        None,
        std::sync::Arc::new(FamilyWidthTextSystem),
    );
    let sample = "iiiiiiiiiiWWWWWWWWWW";
    let base_appearance = serde_json::json!({
        "colorScheme": "dark",
        "background": "#181b1a",
        "foreground": "#e6ebe8",
        "cursor": "#f4f7f5",
        "foregroundMuted": "#8b9690",
        "border": "#2a302d",
        "selection": "rgba(255, 255, 255, 0.2)",
        "monoFont": "monospace",
        "codeFontSize": 13,
        "syntax": {}
    });
    let (view, _events, vcx) = mount(
        &mut cx,
        InitialProps {
            initial_content: sample.to_string(),
            initial_content_revision: 1,
            appearance: base_appearance.to_string(),
            ..Default::default()
        },
    );
    draw(vcx);
    let initial_family = vcx.read(|cx| view.read(cx).resolved_font_family());
    let initial_width = vcx.read(|cx| {
        let editor = view.read(cx).editor_state().read(cx);
        let start = editor.range_to_bounds(&(0..0)).expect("start bounds");
        let end = editor
            .range_to_bounds(&(sample.len()..sample.len()))
            .expect("end bounds");
        f32::from(end.origin.x - start.origin.x)
    });

    // Switch to a distinct deterministic font family at the same size (13px) so
    // the test fails if the editor ignores monoFont changes or skips re-shaping.
    let mut updated_appearance = base_appearance.clone();
    updated_appearance["monoFont"] = serde_json::json!("system-ui");
    vcx.update(|window, cx| {
        view.update(cx, |surface, cx| {
            surface.update_props(
                InitialProps {
                    appearance: updated_appearance.to_string(),
                    ..Default::default()
                },
                window,
                cx,
            );
        });
    });
    draw(vcx);
    let updated_family = vcx.read(|cx| view.read(cx).resolved_font_family());
    let updated_width = vcx.read(|cx| {
        let editor = view.read(cx).editor_state().read(cx);
        let start = editor.range_to_bounds(&(0..0)).expect("start bounds");
        let end = editor
            .range_to_bounds(&(sample.len()..sample.len()))
            .expect("end bounds");
        f32::from(end.origin.x - start.origin.x)
    });

    assert_ne!(
        updated_family, initial_family,
        "expected live monoFont update to switch resolved family away from monospace"
    );
    assert_eq!(updated_family, ".SystemUIFont");
    assert_ne!(
        updated_width, initial_width,
        "expected live monoFont update at fixed 13px to reshape cached lines (initial={initial_width}, updated={updated_width})"
    );
}
