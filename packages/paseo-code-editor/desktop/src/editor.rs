//! Native GPUI code editor surface wrapping `gpui_base::input::Editor`.
//!
//! Owns the buffer revision (`contentRevision`), line-separator normalization,
//! per-instance light/dark theme styling, pending `reveal` flushing across
//! mount-before-`setContent`, hidden-tab focus release (`presented = false`),
//! `appShortcuts` forwarding, and literal case-insensitive search/replace with
//! top-right obstruction reporting.

use std::cell::RefCell;
use std::ops::Range;
use std::rc::Rc;

use gpui::prelude::FluentBuilder as _;
use gpui::{
    AppContext as _, Bounds, Context, Entity, EntityInputHandler as _, Focusable as _, IntoElement,
    KeyBinding, KeystrokeEvent, ParentElement as _, Render, Styled as _, Subscription, Window, div,
    point, px, relative, size,
};
use gpui_base::input::{Editor, EditorState, InputEvent};

use crate::highlight::{canonical_language_name, highlighter_factory};
use crate::init::ensure_initialized;
use crate::line_ending::LineSeparator;
use crate::shortcuts::{AppShortcut, is_app_shortcut};
use crate::theme::{EditorStyleOverrides, ResolvedTheme};
use crate::vim::{VimBlockCursor, VimBridge};

const EDITOR_LINE_HEIGHT: f32 = 1.5;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Output {
    Ready,
    Change {
        text: String,
        content_revision: i32,
    },
    Cursor {
        line: i32,
        column: i32,
    },
    FocusChange {
        focused: bool,
    },
    SearchResult {
        query: String,
        index: i32,
        count: i32,
        match_covers_top_right: bool,
    },
    VimMode {
        mode: String,
    },
    Save,
}

pub type Emit = Rc<dyn Fn(Output)>;

#[derive(Clone, Debug)]
pub struct InitialProps {
    pub presented: bool,
    pub initial_content: String,
    pub initial_content_revision: i32,
    pub line_separator: String,
    pub language: String,
    pub soft_wrap: bool,
    pub vim_enabled: bool,
    pub appearance: String,
    pub app_shortcuts: Vec<AppShortcut>,
}

impl Default for InitialProps {
    fn default() -> Self {
        Self {
            presented: true,
            initial_content: String::new(),
            initial_content_revision: 0,
            line_separator: "\n".to_string(),
            language: String::new(),
            soft_wrap: false,
            vim_enabled: false,
            appearance: String::new(),
            app_shortcuts: Vec::new(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SearchStep {
    Current,
    Next,
    Previous,
}

impl SearchStep {
    pub fn parse(raw: &str) -> Self {
        match raw {
            "next" => Self::Next,
            "previous" => Self::Previous,
            _ => Self::Current,
        }
    }
}

pub struct CodeEditorSurface {
    editor: Entity<EditorState>,
    emit: Emit,
    content_revision: i32,
    content_loaded: bool,
    line_separator: LineSeparator,
    presented: bool,
    pending_reveal: Option<(i32, i32)>,
    pending_scroll_line: Option<usize>,
    pending_search_emit: bool,
    last_emitted_search: Option<(String, i32, i32, bool)>,
    find_widget_size: (f32, f32),
    search_active: bool,
    app_shortcuts: Rc<RefCell<Vec<AppShortcut>>>,
    vim_enabled: bool,
    vim: VimBridge,
    edit_version: u64,
    language: String,
    soft_wrap: bool,
    appearance_json: String,
    theme: ResolvedTheme,
    editor_style_overrides: EditorStyleOverrides,
    last_cursor: Option<(i32, i32)>,
    last_focused: bool,
    suppressing_change: bool,
    _subscriptions: Vec<Subscription>,
}

impl CodeEditorSurface {
    pub fn new(
        props: InitialProps,
        emit: Emit,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        ensure_initialized(cx);

        let theme = ResolvedTheme::from_json(&props.appearance);
        let style = theme.editor_style();
        let line_separator = LineSeparator::parse(&props.line_separator);
        let canonical_lang = canonical_language_name(&props.language);
        let initial_content = props.initial_content;
        let content_loaded = !initial_content.is_empty();

        let editor = cx.new(|cx| {
            let mut state = EditorState::new(window, cx)
                .line_number(true)
                .searchable(false)
                .replaceable(true)
                .soft_wrap(props.soft_wrap);
            state.set_highlighter_factory(highlighter_factory(), cx);
            state.set_editor_style(style);
            if !canonical_lang.is_empty() {
                state = state.language(canonical_lang);
            }
            if !initial_content.is_empty() {
                state.set_value(initial_content.clone(), window, cx);
            }
            state
        });

        let app_shortcuts = Rc::new(RefCell::new(props.app_shortcuts));
        let mut vim = VimBridge::new(&editor, cx);
        let mut editor_style_overrides = EditorStyleOverrides::default();
        let initial_vim_mode = if props.vim_enabled {
            let label = vim.activate(&editor, cx);
            let readonly = vim.is_readonly(true, props.presented);
            let overrides = vim.presentation(true, props.presented).style_overrides;
            editor_style_overrides = overrides;
            let vim_style = theme.editor_style_with_overrides(overrides);
            editor.update(cx, |state, cx| {
                state.set_readonly(readonly, cx);
                state.set_editor_style(vim_style);
            });
            vim.sync_decorations(true, 0, &editor, &theme, cx);
            Some(label)
        } else {
            None
        };

        let input_sub = cx.subscribe_in(&editor, window, |this, _, event, window, cx| {
            this.handle_input_event(event, window, cx);
        });
        let observe_sub = cx.observe(&editor, |this, _, cx| {
            this.maybe_emit_cursor(cx);
            if this.vim_enabled {
                this.sync_vim_decorations(cx);
                cx.notify();
            }
        });

        // Temporarily remove only the `"Input"` bindings that shadow app-owned
        // shortcuts (for example `Cmd/Ctrl+]`) during this key dispatch so
        // both outer GPUI actions and bubbling `on_key_down` listeners (such as
        // Paseo's `KeyboardRoot`) receive the keystroke without `"Input"`
        // consuming it. Because `gpui-fast`'s `Keymap` exposes no single-entry
        // removal, we re-append only the removed bindings in `cx.defer` rather
        // than restoring a snapshot, so bindings registered by outer actions
        // during dispatch are never discarded.
        //
        // When `vim_enabled && focused && presented` and the keystroke is NOT
        // an app shortcut, route it to `paseo-vim` before `"Input"` bindings or
        // `ElementInputHandler` see it.
        let intercept_shortcuts = app_shortcuts.clone();
        let intercept_editor = editor.clone();
        let surface_weak = cx.entity().downgrade();
        let removed_bindings: Rc<RefCell<Vec<KeyBinding>>> = Rc::default();
        let intercept_sub = cx.intercept_keystrokes(move |event: &KeystrokeEvent, window, cx| {
            let Some((is_presented, vim_enabled)) = surface_weak
                .read_with(cx, |this, _| (this.presented, this.vim_enabled))
                .ok()
            else {
                return;
            };
            if !is_presented {
                return;
            }
            let focus = intercept_editor.read(cx).focus_handle(cx);
            if !focus.is_focused(window) {
                return;
            }
            let shortcuts = intercept_shortcuts.borrow();
            let app_owned = is_app_shortcut(&event.keystroke, &shortcuts);
            drop(shortcuts);

            if !app_owned {
                if vim_enabled {
                    let stop = surface_weak
                        .update(cx, |this, cx| {
                            this.handle_vim_keystroke(&event.keystroke, window, cx)
                        })
                        .unwrap_or(false);
                    if stop {
                        cx.stop_propagation();
                    }
                }
                return;
            }

            let input_stack = &event.context_stack;
            let outer_stack: Vec<_> = input_stack
                .iter()
                .filter(|ctx| !ctx.contains("Input"))
                .cloned()
                .collect();
            let keymap = cx.key_bindings();
            let mut removed_now = Vec::new();
            let mut filtered = Vec::new();
            {
                let km = keymap.borrow();
                for binding in km.bindings() {
                    let shadows_this_press = binding.keystrokes().len() == 1
                        && event.keystroke.should_match(&binding.keystrokes()[0])
                        && binding
                            .predicate()
                            .is_some_and(|pred| pred.eval(input_stack) && !pred.eval(&outer_stack));
                    if shadows_this_press {
                        removed_now.push(binding.clone());
                    } else {
                        filtered.push(binding.clone());
                    }
                }
            }
            if removed_now.is_empty() {
                return;
            }

            let needs_restore_schedule = removed_bindings.borrow().is_empty();
            removed_bindings.borrow_mut().extend(removed_now);
            {
                let mut km = keymap.borrow_mut();
                km.clear();
                km.add_bindings(filtered);
            }
            drop(keymap);

            if needs_restore_schedule {
                let pending = removed_bindings.clone();
                cx.defer(move |cx| {
                    let to_restore = std::mem::take(&mut *pending.borrow_mut());
                    if !to_restore.is_empty() {
                        let keymap = cx.key_bindings();
                        keymap.borrow_mut().add_bindings(to_restore);
                    }
                });
            }
        });

        let surface = Self {
            editor,
            emit,
            content_revision: props.initial_content_revision,
            content_loaded,
            line_separator,
            presented: props.presented,
            pending_reveal: None,
            pending_scroll_line: None,
            pending_search_emit: false,
            last_emitted_search: None,
            find_widget_size: (0.0, 0.0),
            search_active: false,
            app_shortcuts,
            vim_enabled: props.vim_enabled,
            vim,
            edit_version: 0,
            language: canonical_lang.to_string(),
            soft_wrap: props.soft_wrap,
            appearance_json: props.appearance,
            theme,
            editor_style_overrides,
            last_cursor: Some((1, 1)),
            last_focused: false,
            suppressing_change: false,
            _subscriptions: vec![input_sub, observe_sub, intercept_sub],
        };

        (surface.emit)(Output::Cursor { line: 1, column: 1 });
        if let Some(mode) = initial_vim_mode {
            (surface.emit)(Output::VimMode {
                mode: mode.to_string(),
            });
        }
        (surface.emit)(Output::Ready);
        surface
    }

    #[cfg(test)]
    pub fn editor_state(&self) -> &Entity<EditorState> {
        &self.editor
    }

    pub fn focus_handle(&self, cx: &gpui::App) -> gpui::FocusHandle {
        self.editor.read(cx).focus_handle(cx)
    }

    pub fn is_presented(&self) -> bool {
        self.presented
    }

    pub fn is_app_shortcut(&self, keystroke: &gpui::Keystroke) -> bool {
        is_app_shortcut(keystroke, &self.app_shortcuts.borrow())
    }

    #[cfg(test)]
    pub fn content_revision(&self) -> i32 {
        self.content_revision
    }

    #[cfg(test)]
    pub fn vim_command_line_display(&self) -> Option<String> {
        self.vim.command_line_display(self.vim_enabled)
    }

    #[cfg(test)]
    pub fn active_editor_style(&self) -> gpui_base::input::InputEditorStyle {
        self.theme
            .editor_style_with_overrides(self.editor_style_overrides)
    }

    #[cfg(test)]
    pub fn resolved_font_family(&self) -> gpui::SharedString {
        self.theme.font_family.clone()
    }

    pub fn update_props(&mut self, props: InitialProps, window: &mut Window, cx: &mut Context<Self>) {
        self.line_separator = LineSeparator::parse(&props.line_separator);
        let prev_vim = self.vim_enabled;
        self.vim_enabled = props.vim_enabled;
        *self.app_shortcuts.borrow_mut() = props.app_shortcuts;

        if props.appearance != self.appearance_json {
            self.appearance_json = props.appearance;
            self.theme = ResolvedTheme::from_json(&self.appearance_json);
            self.apply_editor_style(true, cx);
            if self.vim_enabled {
                self.sync_vim_decorations(cx);
            }
        }

        let canonical_lang = canonical_language_name(&props.language);
        if canonical_lang != self.language {
            self.language = canonical_lang.to_string();
            let lang = self.language.clone();
            self.editor.update(cx, |state, cx| {
                state.set_highlighter(lang, cx);
                cx.notify();
            });
        }

        if props.soft_wrap != self.soft_wrap {
            self.soft_wrap = props.soft_wrap;
            let wrap = self.soft_wrap;
            self.editor.update(cx, |state, cx| {
                state.set_soft_wrap(wrap, window, cx);
            });
        }

        self.set_presented(props.presented, window, cx);

        if self.vim_enabled != prev_vim {
            if self.vim_enabled {
                self.editor.update(cx, |state, cx| {
                    if state.marked_text_range(window, cx).is_some() {
                        state.unmark_text(window, cx);
                    }
                });
                let mode = self.vim.activate(&self.editor, cx);
                self.sync_vim_state(cx);
                (self.emit)(Output::VimMode {
                    mode: mode.to_string(),
                });
            } else {
                let cleared = self.vim.deactivate(cx);
                self.sync_vim_state(cx);
                if cleared {
                    (self.emit)(Output::VimMode {
                        mode: String::new(),
                    });
                }
            }
        }

        cx.notify();
    }

    pub fn set_presented(&mut self, presented: bool, window: &mut Window, cx: &mut Context<Self>) {
        let was_presented = self.presented;
        self.presented = presented;
        if was_presented && !presented {
            let is_focused = self.editor.read(cx).focus_handle(cx).is_focused(window);
            if is_focused {
                window.blur(cx);
            }
            if self.last_focused || is_focused {
                self.last_focused = false;
                (self.emit)(Output::FocusChange { focused: false });
            }
            if self.vim_enabled {
                if let Some(mode) = self.vim.clear_pending() {
                    (self.emit)(Output::VimMode {
                        mode: mode.to_string(),
                    });
                }
                self.sync_vim_state(cx);
            }
            cx.notify();
        } else if !was_presented && presented && self.vim_enabled {
            self.sync_vim_state(cx);
            cx.notify();
        }
    }

    fn handle_vim_keystroke(
        &mut self,
        keystroke: &gpui::Keystroke,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let result = self.vim.handle_keystroke(
            keystroke,
            &self.editor,
            self.line_separator,
            window,
            cx,
        );
        self.sync_vim_state(cx);
        if let Some(mode) = result.mode_changed {
            (self.emit)(Output::VimMode {
                mode: mode.to_string(),
            });
        }
        if result.emit_save {
            (self.emit)(Output::Save);
        }
        self.maybe_emit_cursor(cx);
        cx.notify();
        result.stop_propagation
    }

    fn sync_vim_state(&mut self, cx: &mut Context<Self>) {
        self.sync_vim_readonly(cx);
        self.apply_editor_style(false, cx);
        if self.vim_enabled {
            self.sync_vim_decorations(cx);
        }
    }

    fn apply_editor_style(&mut self, force: bool, cx: &mut Context<Self>) {
        let overrides = self
            .vim
            .presentation(self.vim_enabled, self.presented)
            .style_overrides;
        if !force && overrides == self.editor_style_overrides {
            return;
        }
        self.editor_style_overrides = overrides;
        let style = self.theme.editor_style_with_overrides(overrides);
        self.editor.update(cx, |state, cx| {
            state.set_editor_style(style);
            cx.notify();
        });
    }

    fn sync_vim_readonly(&mut self, cx: &mut Context<Self>) {
        let readonly = self.vim.is_readonly(self.vim_enabled, self.presented);
        self.editor.update(cx, |state, cx| {
            state.set_readonly(readonly, cx);
        });
    }

    fn sync_vim_decorations(&mut self, cx: &mut Context<Self>) {
        self.vim.sync_decorations(
            self.vim_enabled,
            self.edit_version,
            &self.editor,
            &self.theme,
            cx,
        );
    }

    fn vim_bar_text(&self) -> Option<String> {
        self.vim
            .command_line_display(self.vim_enabled)
            .or_else(|| self.vim.status_message(self.vim_enabled).map(str::to_owned))
    }

    /// Replaces buffer contents silently without emitting `onEditorChange`,
    /// bumps `contentRevision`, preserves the cursor clamped to the new text
    /// length, and flushes any queued `reveal`.
    pub fn set_content(
        &mut self,
        text: String,
        content_revision: i32,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.content_revision = content_revision;
        self.content_loaded = true;
        self.edit_version = self.edit_version.wrapping_add(1);

        let prev_cursor = self.editor.read(cx).cursor();
        let clamped_cursor = clamp_to_char_boundary(&text, prev_cursor);

        self.suppressing_change = true;
        self.editor.update(cx, |state, cx| {
            state.set_value(text, window, cx);
            if clamped_cursor > 0 {
                state.set_selected_range(clamped_cursor..clamped_cursor, cx);
            }
        });
        self.suppressing_change = false;

        if self.vim_enabled {
            if let Some(mode) = self.vim.reset_for_reload(&self.editor, cx) {
                (self.emit)(Output::VimMode {
                    mode: mode.to_string(),
                });
            }
            self.sync_vim_state(cx);
        }

        if let Some((line_start, line_end)) = self.pending_reveal.take() {
            self.apply_reveal(line_start, line_end, window, cx);
        }

        if self.search_active {
            self.notify_search_result(window, cx);
        }

        self.maybe_emit_cursor(cx);
        cx.notify();
    }

    /// Selects the 1-based inclusive line range and schedules scrolling it to
    /// the center of the viewport. Queues until the first `set_content` when
    /// mounted with empty `initialContent`.
    pub fn reveal(
        &mut self,
        line_start: i32,
        line_end: i32,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if line_start <= 0 {
            return;
        }
        if !self.content_loaded {
            self.pending_reveal = Some((line_start, line_end));
            return;
        }
        self.apply_reveal(line_start, line_end, window, cx);
    }

    fn apply_reveal(
        &mut self,
        line_start: i32,
        line_end: i32,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let text = self.editor.read(cx).value();
        let (range, target_line_zero) = line_range_bytes(text.as_ref(), line_start, line_end);
        self.editor.update(cx, |state, cx| {
            state.set_selected_range(range, cx);
            cx.notify();
        });
        // Wait for the next render/layout pass so `display_map` reflects the
        // active `wrap_width` before computing the scrolled display row.
        self.pending_scroll_line = Some(target_line_zero);
        self.maybe_emit_cursor(cx);
        cx.notify();
    }

    fn flush_pending_scroll(&mut self, cx: &mut Context<Self>) {
        let Some(target_line) = self.pending_scroll_line else {
            return;
        };
        let scrolled = self.editor.update(cx, |state, cx| {
            let (Some(line_height), Some(text_bounds)) = (state.line_height(), state.text_bounds())
            else {
                return false;
            };
            let display_row = state.display_map().buffer_line_to_display_row(target_line);
            let current = state.scroll_offset();
            let line_top = line_height * (display_row as f32);
            let viewport_h = text_bounds.size.height;
            let centered = (line_top - (viewport_h - line_height) * 0.5).max(px(0.0));
            state.set_scroll_offset(point(current.x, -centered), cx);
            true
        });
        if scrolled {
            self.pending_scroll_line = None;
        }
    }

    /// Literal search. Note: GPUI Kit 0.10.0's `SearchMatcher` uses
    /// `ascii_case_insensitive`, so case folding applies to ASCII only.
    pub fn search(
        &mut self,
        query: String,
        step: SearchStep,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if query.is_empty() {
            self.clear_search(cx);
            return;
        }
        self.search_active = true;
        self.pending_search_emit = true;
        self.editor.update(cx, |state, cx| {
            state.set_search_query(query, true, cx);
            match step {
                SearchStep::Current => {}
                SearchStep::Next => {
                    state.next_search_match(cx);
                }
                SearchStep::Previous => {
                    state.previous_search_match(cx);
                }
            }
            cx.notify();
        });
        self.notify_search_result(window, cx);
        cx.notify();
    }

    pub fn replace(
        &mut self,
        replacement: String,
        all: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.search_active {
            return;
        }

        let (current_text, prev_sel) = {
            let state = self.editor.read(cx);
            (state.value().to_string(), state.selected_range())
        };
        let ranges = {
            let state = self.editor.read(cx);
            let matcher = &state.search_session().matcher;
            (matcher.matched_ranges(), matcher.current_match_index())
        };
        let (matched_ranges, current_ix) = ranges;
        if matched_ranges.is_empty() {
            self.notify_search_result(window, cx);
            return;
        }

        if all {
            let mut replaced = current_text.clone();
            for range in matched_ranges.iter().rev() {
                if range.end <= replaced.len()
                    && replaced.is_char_boundary(range.start)
                    && replaced.is_char_boundary(range.end)
                {
                    replaced.replace_range(range.clone(), &replacement);
                }
            }
            // Use `set_selected_range` + `replace` (which runs inside Kit's
            // `with_edits_allowed`) so PaneFind replace works even while Vim
            // Normal mode keeps `EditorState` read-only.
            let full_byte_len = current_text.len();
            self.editor.update(cx, |state, cx| {
                state.set_selected_range(0..full_byte_len, cx);
                state.replace(replaced, window, cx);
                let query = state.search_session().query.clone();
                if !query.is_empty() {
                    state.set_search_query(query, true, cx);
                }
            });
        } else {
            let Some(range) = matched_ranges.get(current_ix).cloned() else {
                return;
            };
            self.editor.update(cx, |state, cx| {
                state.set_selected_range(range, cx);
                state.replace(replacement, window, cx);
                let query = state.search_session().query.clone();
                if !query.is_empty() {
                    state.set_search_query(query, true, cx);
                }
            });
        }

        if self.vim_enabled {
            let (new_text, new_sel) = {
                let state = self.editor.read(cx);
                (state.value().to_string(), state.selected_range())
            };
            if let Some(mode) = self.vim.on_external_edit(
                &current_text,
                &new_text,
                prev_sel,
                new_sel,
                &self.editor,
                cx,
            ) {
                (self.emit)(Output::VimMode {
                    mode: mode.to_string(),
                });
            }
            self.sync_vim_state(cx);
        }

        self.notify_search_result(window, cx);
    }

    pub fn clear_search(&mut self, cx: &mut Context<Self>) {
        self.search_active = false;
        self.pending_search_emit = false;
        self.last_emitted_search = None;
        self.editor.update(cx, |state, cx| {
            state.close_search(cx);
        });
        (self.emit)(Output::SearchResult {
            query: String::new(),
            index: -1,
            count: 0,
            match_covers_top_right: false,
        });
    }

    pub fn focus(&self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.presented {
            return;
        }
        self.editor.read(cx).focus_handle(cx).focus(window, cx);
    }

    pub fn set_find_widget_size(
        &mut self,
        width: f32,
        height: f32,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let next = (width.max(0.0), height.max(0.0));
        if self.find_widget_size == next {
            return;
        }
        self.find_widget_size = next;
        if self.search_active {
            self.notify_search_result(window, cx);
        }
    }

    fn notify_search_result(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.pending_search_emit = true;
        self.emit_search_result(false, window, cx);
    }

    fn emit_search_result(
        &mut self,
        only_if_changed: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let (query, count, index, active_range, text) = {
            let state = self.editor.read(cx);
            let session = state.search_session();
            let matcher = &session.matcher;
            let count = matcher.len() as i32;
            let index = matcher.current().map_or(-1, |i| i as i32);
            let active_range = matcher
                .current()
                .and_then(|i| matcher.matched_ranges().get(i).cloned());
            (
                session.query.clone(),
                count,
                index,
                active_range,
                state.value().to_string(),
            )
        };

        let match_covers_top_right = match active_range {
            Some(range) => self.check_top_right_obstruction(&text, &range, window, cx),
            None => false,
        };

        let next = (query.clone(), index, count, match_covers_top_right);
        if only_if_changed && self.last_emitted_search.as_ref() == Some(&next) {
            return;
        }
        self.last_emitted_search = Some(next);

        (self.emit)(Output::SearchResult {
            query,
            index,
            count,
            match_covers_top_right,
        });
    }

    fn check_top_right_obstruction(
        &mut self,
        text: &str,
        match_range_utf8: &Range<usize>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let (widget_w, widget_h) = self.find_widget_size;
        if widget_w <= 0.0 || widget_h <= 0.0 {
            return false;
        }
        let range_utf16 = utf8_range_to_utf16(text, match_range_utf8);
        self.editor.update(cx, |state, cx| {
            let editor_bounds = state
                .text_bounds()
                .unwrap_or_else(|| state.input_bounds());
            if editor_bounds.size.width <= px(0.0) || editor_bounds.size.height <= px(0.0) {
                return false;
            }
            let Some(match_bounds) =
                state.bounds_for_range(range_utf16, editor_bounds, window, cx)
            else {
                return false;
            };
            let widget_bounds = Bounds::new(
                point(editor_bounds.right() - px(widget_w), editor_bounds.top()),
                size(px(widget_w), px(widget_h)),
            );
            match_bounds.intersects(&widget_bounds)
        })
    }

    fn handle_input_event(
        &mut self,
        event: &InputEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match event {
            InputEvent::Change => {
                if self.suppressing_change {
                    return;
                }
                self.content_loaded = true;
                self.edit_version = self.edit_version.wrapping_add(1);
                let raw = self.editor.read(cx).value();
                let normalized = self.line_separator.normalize(raw.as_ref()).into_owned();
                (self.emit)(Output::Change {
                    text: normalized,
                    content_revision: self.content_revision,
                });
                if self.search_active {
                    self.notify_search_result(window, cx);
                }
                self.maybe_emit_cursor(cx);
            }
            InputEvent::Focus => {
                if !self.presented {
                    window.blur(cx);
                    return;
                }
                if !self.last_focused {
                    self.last_focused = true;
                    (self.emit)(Output::FocusChange { focused: true });
                }
                if self.vim_enabled {
                    cx.notify();
                }
            }
            InputEvent::Blur => {
                if self.last_focused {
                    self.last_focused = false;
                    (self.emit)(Output::FocusChange { focused: false });
                }
                if self.vim_enabled {
                    cx.notify();
                }
            }
            InputEvent::PressEnter { .. } => {}
        }
    }

    fn maybe_emit_cursor(&mut self, cx: &mut Context<Self>) {
        let pos = self.editor.read(cx).cursor_position();
        let next = (pos.line as i32 + 1, pos.character as i32 + 1);
        if self.last_cursor != Some(next) {
            self.last_cursor = Some(next);
            (self.emit)(Output::Cursor {
                line: next.0,
                column: next.1,
            });
        }
    }
}

impl Render for CodeEditorSurface {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if self.pending_scroll_line.is_some() {
            let entity = cx.entity().clone();
            cx.defer(move |cx| {
                entity.update(cx, |this, cx| {
                    this.flush_pending_scroll(cx);
                });
            });
        }
        if self.pending_search_emit && self.search_active {
            let entity = cx.entity().clone();
            let window_handle = window.window_handle();
            cx.defer(move |cx| {
                let _ = window_handle.update(cx, |_, window, cx| {
                    entity.update(cx, |this, cx| {
                        if this.pending_search_emit && this.search_active {
                            this.pending_search_emit = false;
                            this.emit_search_result(true, window, cx);
                        }
                    });
                });
            });
        }

        let mut base = div()
            .size_full()
            .bg(self.theme.background)
            .text_color(self.theme.foreground)
            .font_family(self.theme.font_family.clone())
            .text_size(px(self.theme.font_size))
            .line_height(relative(EDITOR_LINE_HEIGHT));
        base.text_style().font_fallbacks = self.theme.font_fallbacks.clone();

        let editor_layer = div()
            .relative()
            .size_full()
            .child(Editor::new(&self.editor))
            .when_some(
                self.vim.presentation(self.vim_enabled, self.presented).cursor,
                |this, spec| {
                    this.child(VimBlockCursor::new(
                        self.editor.clone(),
                        spec,
                        self.theme.cursor,
                        self.theme.background,
                    ))
                },
            );

        if let Some(bar_text) = self.vim_bar_text() {
            base.flex()
                .flex_col()
                .child(div().flex_1().min_h_0().size_full().child(editor_layer))
                .child(
                    div()
                        .w_full()
                        .flex_shrink_0()
                        .border_t_1()
                        .border_color(self.theme.border)
                        .bg(self.theme.background)
                        .text_color(self.theme.foreground)
                        .px(px(10.0))
                        .py(px(3.0))
                        .child(bar_text),
                )
        } else {
            base.child(editor_layer)
        }
    }
}

fn clamp_to_char_boundary(text: &str, offset: usize) -> usize {
    let mut clamped = offset.min(text.len());
    while clamped > 0 && !text.is_char_boundary(clamped) {
        clamped -= 1;
    }
    clamped
}

fn utf8_range_to_utf16(text: &str, range: &Range<usize>) -> Range<usize> {
    let start = clamp_to_char_boundary(text, range.start);
    let end = clamp_to_char_boundary(text, range.end).max(start);
    let utf16_start = text[..start].encode_utf16().count();
    let utf16_end = utf16_start + text[start..end].encode_utf16().count();
    utf16_start..utf16_end
}

/// Returns `(byte_range_to_select, zero_based_target_line)` for 1-based
/// inclusive line numbers, handling `\r\n`, `\r`, and `\n`.
pub(crate) fn line_range_bytes(text: &str, line_start: i32, line_end: i32) -> (Range<usize>, usize) {
    let mut lines: Vec<(usize, usize)> = Vec::new();
    let bytes = text.as_bytes();
    let mut line_from = 0;
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'\r' => {
                lines.push((line_from, i));
                i += if bytes.get(i + 1) == Some(&b'\n') {
                    2
                } else {
                    1
                };
                line_from = i;
            }
            b'\n' => {
                lines.push((line_from, i));
                i += 1;
                line_from = i;
            }
            _ => i += 1,
        }
    }
    lines.push((line_from, bytes.len()));

    let total = lines.len();
    let start_idx = (line_start.max(1) as usize).min(total) - 1;
    let end_idx = (line_end.max(line_start).max(1) as usize).min(total) - 1;
    let from = lines[start_idx].0;
    let to = if end_idx > start_idx {
        lines[end_idx].1
    } else {
        from
    };
    (from..to, start_idx)
}
