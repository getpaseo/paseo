//! Native GPUI composer surface backing `PaseoPromptEditorView`.
//!
//! Wraps `gpui_base::input::TextareaState` with inline tokens, synchronous UI-thread
//! key capture, undo-safe imperative commands, IME preedit suppression + cancel-over-pill
//! auto-restore, paste interception (text, images, external paths), and wrap-row auto-grow.
//!
//! Note on drag-and-drop: `gpui-fast`'s `PlatformInput` exposes `FileDrop(ExternalPaths)`
//! rather than external OS plain-text drag payloads, so external plain-text drag-drop at
//! drop coordinates is not supported by GPUI today.

use std::path::PathBuf;
use std::rc::Rc;

use gpui::{
    App, AppContext as _, ClipboardEntry, Context, Edges, Entity, EntityInputHandler as _,
    FocusHandle, Focusable as _, Hsla, ImageFormat, IntoElement, Keystroke, KeystrokeEvent,
    ParentElement as _, Render, Role, Styled as _, Subscription, Window, div, px, rgba,
};
use gpui_base::input::{
    InlineToken, InputAccessibility, InputEditorStyle, InputEvent, Textarea, TextareaState, Undo,
};
use react_native_gpui::host_component::resolve_font;

use crate::core::{
    DEFAULT_FONT_SIZE, DEFAULT_LINE_HEIGHT, DEFAULT_PAD_X, DEFAULT_PAD_Y, KeyInput,
    PastedLocalFile, PendingPaste, PreCompositionSnapshot, ReservedKey, byte_to_utf16,
    canonical_event_key, compute_intrinsic_height, compute_row_bounds, default_paste_temp_dir,
    detect_single_token_splice, is_ime_cancel_deletion, is_paste_key, local_file_from_path,
    resolve_tokens_json, should_capture_key, token_safe_text_diff, utf16_selection_to_bytes,
    write_temp_clipboard_image,
};
use crate::init::ensure_initialized;
use crate::pills::{
    PillTheme, build_input_content, hsla_from_css, render_inline_token_context,
    resolved_tokens_from_spans,
};
use crate::prompt_text::effective_default_font_family;

/// Outbound events emitted by `PromptEditorSurface` to the host component (or test harness).
#[derive(Clone, Debug, PartialEq)]
pub enum EditorOutput {
    ChangeText {
        text: String,
    },
    SelectionChange {
        start: i32,
        end: i32,
    },
    KeyPress {
        key: String,
        shift_key: bool,
        alt_key: bool,
        ctrl_key: bool,
        meta_key: bool,
        text: String,
        selection_start: i32,
        selection_end: i32,
    },
    Paste {
        paste_seq: i32,
        text: String,
        files: Vec<PastedLocalFile>,
    },
    PasteError {
        message: String,
    },
    Focus,
    Blur,
    RenderedLinesChange {
        lines: i32,
    },
}

pub type EmitFn = Rc<dyn Fn(EditorOutput)>;

/// Complete configuration mapped from `PaseoPromptEditorView` props.
#[derive(Clone, Debug)]
pub struct EditorConfig {
    pub initial_text: String,
    pub initial_tokens_json: String,
    pub reset_key: String,
    pub document_key: String,
    pub placeholder: String,
    pub accessibility_label: String,
    pub editable: bool,
    pub auto_focus: bool,
    pub min_height: f32,
    pub max_height: f32,
    pub fullscreen: bool,
    pub trailing_inset: f32,
    pub font_family: String,
    pub font_size: f32,
    pub line_height: f32,
    pub text_color: Hsla,
    pub placeholder_color: Hsla,
    pub caret_color: Hsla,
    pub selection_color: Hsla,
    pub pill_theme: PillTheme,
    pub reserve_enter: bool,
    pub reserved_keys: Vec<ReservedKey>,
    pub has_on_paste: bool,
    pub report_rendered_lines: bool,
}

impl Default for EditorConfig {
    fn default() -> Self {
        Self {
            initial_text: String::new(),
            initial_tokens_json: String::new(),
            reset_key: String::new(),
            document_key: String::new(),
            placeholder: String::new(),
            accessibility_label: String::new(),
            editable: true,
            auto_focus: false,
            min_height: DEFAULT_LINE_HEIGHT + DEFAULT_PAD_Y * 2.0,
            max_height: DEFAULT_LINE_HEIGHT * 8.0 + DEFAULT_PAD_Y * 2.0,
            fullscreen: false,
            trailing_inset: 0.0,
            font_family: if cfg!(target_os = "macos") {
                ".AppleSystemUIFont".to_string()
            } else {
                "Inter".to_string()
            },
            font_size: DEFAULT_FONT_SIZE,
            line_height: DEFAULT_LINE_HEIGHT,
            text_color: rgba(0xf0f4f2ff).into(),
            placeholder_color: rgba(0x88948fff).into(),
            caret_color: rgba(0x4ade80ff).into(),
            selection_color: rgba(0x4ade8044).into(),
            pill_theme: PillTheme::default(),
            reserve_enter: false,
            reserved_keys: Vec::new(),
            has_on_paste: false,
            report_rendered_lines: false,
        }
    }
}

impl EditorConfig {
    pub fn editor_style(&self) -> InputEditorStyle {
        InputEditorStyle {
            foreground: self.text_color,
            muted_foreground: self.placeholder_color,
            background: rgba(0x00000000).into(),
            border: rgba(0x00000000).into(),
            selection: self.selection_color,
            caret: self.caret_color,
            ..Default::default()
        }
    }

    pub fn effective_line_height(&self) -> f32 {
        if self.line_height > 0.0 {
            self.line_height
        } else {
            DEFAULT_LINE_HEIGHT
        }
    }

    pub fn effective_font_size(&self) -> f32 {
        if self.font_size > 0.0 {
            self.font_size
        } else {
            DEFAULT_FONT_SIZE
        }
    }

    pub fn paddings(&self) -> Edges<gpui::Pixels> {
        Edges {
            top: px(DEFAULT_PAD_Y),
            right: px(DEFAULT_PAD_X + self.trailing_inset.max(0.0)),
            bottom: px(DEFAULT_PAD_Y),
            left: px(DEFAULT_PAD_X),
        }
    }

    pub fn parse_color_or(raw: &str, fallback: Hsla) -> Hsla {
        hsla_from_css(raw, fallback)
    }
}

pub struct PromptEditorSurface {
    textarea: Entity<TextareaState>,
    config: EditorConfig,
    emit: EmitFn,
    paste_temp_dir: PathBuf,
    suppress_events: bool,
    doc_revision: u64,
    paste_seq: i32,
    pending_paste: Option<PendingPaste>,
    was_composing: bool,
    last_stable_snapshot: Option<PreCompositionSnapshot>,
    pre_composition_snapshot: Option<PreCompositionSnapshot>,
    last_emitted_text: String,
    last_emitted_selection: (i32, i32),
    last_wrap_rows: Option<usize>,
    pending_focus_intent: bool,
    _subs: Vec<Subscription>,
}

impl PromptEditorSurface {
    pub fn new(
        config: EditorConfig,
        emit: EmitFn,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        Self::with_paste_dir(config, emit, default_paste_temp_dir(), window, cx)
    }

    pub fn with_paste_dir(
        config: EditorConfig,
        emit: EmitFn,
        paste_temp_dir: PathBuf,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        ensure_initialized(cx);

        let lh = config.effective_line_height();
        let (min_rows, max_rows) =
            compute_row_bounds(config.min_height, config.max_height, lh, DEFAULT_PAD_Y);
        let initial_tokens =
            resolve_tokens_json(&config.initial_text, &config.initial_tokens_json);
        let initial_content = build_input_content(&config.initial_text, &initial_tokens);
        let style = config.editor_style();
        let paddings = config.paddings();
        let placeholder = config.placeholder.clone();
        let a11y_label = config.accessibility_label.clone();
        let readonly = !config.editable;
        let has_initial = !config.initial_text.is_empty();

        let textarea = cx.new(|cx| {
            let mut state = TextareaState::new(window, cx)
                .soft_wrap(true)
                .auto_grow(min_rows, max_rows);
            state.set_editor_style(style);
            state.set_editor_paddings(paddings);
            state.set_placeholder(placeholder, window, cx);
            state.set_accessibility(
                InputAccessibility::new(Some(Role::MultilineTextInput))
                    .with_label((!a11y_label.is_empty()).then(|| a11y_label.into())),
            );
            state.set_readonly(readonly, cx);
            if has_initial {
                state.set_value(initial_content, window, cx);
                let len = state.value().len();
                state.set_selected_range(len..len, cx);
            }
            state
        });

        let input_sub = cx.subscribe_in(&textarea, window, |this, _, event, window, cx| {
            match event {
                InputEvent::Change => this.handle_textarea_change(window, cx),
                InputEvent::Focus => {
                    this.pending_focus_intent = true;
                    (this.emit)(EditorOutput::Focus);
                }
                InputEvent::Blur => {
                    this.pending_focus_intent = false;
                    (this.emit)(EditorOutput::Blur);
                }
                InputEvent::PressEnter { .. } => {}
            }
        });

        let observe_sub = cx.observe(&textarea, |this, _, cx| {
            this.observe_textarea_state(cx);
        });

        // Intercept reserved keys and paste chords synchronously on the UI thread BEFORE
        // GPUI's `"Input"` keymap fires `MoveUp`/`MoveDown`/`Enter`/`Escape`/`Paste`.
        let weak = cx.entity().downgrade();
        let intercept_sub = cx.intercept_keystrokes(move |event: &KeystrokeEvent, window, cx| {
            let Ok(should_stop) = weak.update(cx, |this, cx| {
                this.intercept_keystroke(&event.keystroke, window, cx)
            }) else {
                return;
            };
            if should_stop {
                cx.stop_propagation();
            }
        });

        let (initial_text, initial_sel, initial_resolved) = {
            let state = textarea.read(cx);
            (
                state.value().to_string(),
                state.selected_range(),
                resolved_tokens_from_spans(state.tokens()),
            )
        };
        let initial_sel_utf16 = (
            byte_to_utf16(&initial_text, initial_sel.start) as i32,
            byte_to_utf16(&initial_text, initial_sel.end) as i32,
        );
        let auto_focus = config.auto_focus;

        let mut surface = Self {
            textarea,
            config,
            emit,
            paste_temp_dir,
            suppress_events: false,
            doc_revision: 1,
            paste_seq: 0,
            pending_paste: None,
            was_composing: false,
            last_stable_snapshot: Some(PreCompositionSnapshot {
                text: initial_text.clone(),
                tokens: initial_resolved,
                selection: initial_sel,
            }),
            pre_composition_snapshot: None,
            last_emitted_text: initial_text,
            last_emitted_selection: initial_sel_utf16,
            last_wrap_rows: None,
            pending_focus_intent: auto_focus,
            _subs: vec![input_sub, observe_sub, intercept_sub],
        };

        if auto_focus {
            surface.focus(window, cx);
        }

        surface
    }

    pub fn focus_handle(&self, cx: &App) -> FocusHandle {
        self.textarea.read(cx).focus_handle(cx)
    }

    #[cfg(test)]
    pub fn textarea(&self) -> &Entity<TextareaState> {
        &self.textarea
    }

    pub fn is_composing_last(&self) -> bool {
        self.was_composing
    }

    pub fn current_intrinsic_height(&self, cx: &App) -> f32 {
        let rows = self.textarea.read(cx).display_map().wrap_row_count().max(1);
        compute_intrinsic_height(
            rows,
            self.config.effective_line_height(),
            DEFAULT_PAD_Y,
            self.config.min_height,
            self.config.max_height,
            self.config.fullscreen,
        )
    }

    pub fn current_input_width(&self, cx: &App) -> f32 {
        f32::from(self.textarea.read(cx).input_bounds().size.width)
    }

    pub fn should_capture_keystroke(&self, keystroke: &Keystroke) -> bool {
        should_capture_key(
            KeyInput {
                key: keystroke.key.as_str(),
                shift: keystroke.modifiers.shift,
                alt: keystroke.modifiers.alt,
                ctrl: keystroke.modifiers.control,
                meta: keystroke.modifiers.platform,
                is_macos: cfg!(target_os = "macos"),
            },
            &self.config.reserved_keys,
            self.config.reserve_enter,
        )
    }

    pub fn is_paste_keystroke(keystroke: &Keystroke) -> bool {
        is_paste_key(KeyInput {
            key: keystroke.key.as_str(),
            shift: keystroke.modifiers.shift,
            alt: keystroke.modifiers.alt,
            ctrl: keystroke.modifiers.control,
            meta: keystroke.modifiers.platform,
            is_macos: cfg!(target_os = "macos"),
        })
    }

    pub fn focus(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.pending_focus_intent = true;
        self.textarea.update(cx, |state, cx| {
            state.focus(window, cx);
        });
    }

    pub fn blur(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.pending_focus_intent = false;
        let focus = self.textarea.read(cx).focus_handle(cx);
        if focus.is_focused(window) {
            window.blur(cx);
        }
    }

    pub fn update_config(
        &mut self,
        next: EditorConfig,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let document_changed = self.config.document_key != next.document_key;
        let reset_changed = self.config.reset_key != next.reset_key;
        let height_bounds_changed = (self.config.min_height - next.min_height).abs() > 0.1
            || (self.config.max_height - next.max_height).abs() > 0.1
            || (self.config.line_height - next.line_height).abs() > 0.1
            || self.config.fullscreen != next.fullscreen;
        let trailing_changed = (self.config.trailing_inset - next.trailing_inset).abs() > 0.1;
        let editable_changed = self.config.editable != next.editable;
        let placeholder_changed = self.config.placeholder != next.placeholder;
        let a11y_changed = self.config.accessibility_label != next.accessibility_label;
        let style_changed = self.config.text_color != next.text_color
            || self.config.placeholder_color != next.placeholder_color
            || self.config.caret_color != next.caret_color
            || self.config.selection_color != next.selection_color;
        let report_lines_changed =
            !self.config.report_rendered_lines && next.report_rendered_lines;

        self.config = next;

        if height_bounds_changed || trailing_changed || editable_changed || placeholder_changed || a11y_changed || style_changed {
            let lh = self.config.effective_line_height();
            let (min_rows, max_rows) =
                compute_row_bounds(self.config.min_height, self.config.max_height, lh, DEFAULT_PAD_Y);
            let paddings = self.config.paddings();
            let readonly = !self.config.editable;
            let placeholder = self.config.placeholder.clone();
            let a11y_label = self.config.accessibility_label.clone();
            let style = self.config.editor_style();

            self.textarea.update(cx, |state, cx| {
                if style_changed {
                    state.set_editor_style(style);
                }
                if trailing_changed {
                    state.set_editor_paddings(paddings);
                }
                if editable_changed {
                    state.set_readonly(readonly, cx);
                }
                if placeholder_changed {
                    state.set_placeholder(placeholder, window, cx);
                }
                if a11y_changed {
                    state.set_accessibility(
                        InputAccessibility::new(Some(Role::MultilineTextInput))
                            .with_label((!a11y_label.is_empty()).then(|| a11y_label.into())),
                    );
                }
                if height_bounds_changed {
                    state.set_auto_grow(min_rows, max_rows, cx);
                }
            });
        }

        if document_changed || reset_changed {
            let next_text = self.config.initial_text.clone();
            let next_tokens = self.config.initial_tokens_json.clone();
            self.reset(&next_text, &next_tokens, window, cx);
        } else if report_lines_changed {
            self.last_wrap_rows = None;
            self.sync_wrap_rows(cx);
        }

        cx.notify();
    }

    /// Silent programmatic replacement.
    ///
    /// - When `undoable == false`: runs inside `InputBaseState::with_undo_ignored` so prior undo
    ///   history stays intact.
    /// - When `undoable == true`: runs inside `begin_undo_group` / `end_undo_group` so text,
    ///   tokens, and selection collapse into strictly 1 undo step. Uses native
    ///   `replace_range_with_token` (+ `insert` for trailing text) whenever the change is a
    ///   single-token splice so Redo also replays the pill natively.
    pub fn replace_text(
        &mut self,
        text: &str,
        tokens_json: &str,
        sel_start_utf16: i32,
        sel_end_utf16: i32,
        undoable: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let resolved_tokens = resolve_tokens_json(text, tokens_json);
        let target_content = build_input_content(text, &resolved_tokens);
        let target_sel = utf16_selection_to_bytes(text, sel_start_utf16, sel_end_utf16);

        let (old_text, old_tokens) = {
            let state = self.textarea.read(cx);
            (
                state.value().to_string(),
                resolved_tokens_from_spans(state.tokens()),
            )
        };

        self.suppress_events = true;
        self.textarea.update(cx, |state, cx| {
            if !undoable {
                let was_readonly = !self.config.editable;
                if was_readonly {
                    state.set_readonly(false, cx);
                }
                state.with_undo_ignored(|s| {
                    if let Some((diff_range, inserted)) =
                        token_safe_text_diff(&old_text, &old_tokens, text)
                    {
                        let range_utf16 = byte_to_utf16(&old_text, diff_range.start)
                            ..byte_to_utf16(&old_text, diff_range.end);
                        s.replace_text_in_range(Some(range_utf16), inserted, window, cx);
                    }
                    s.set_selected_range(target_sel.clone(), cx);
                    let _ = s.set_tokens(target_content, cx);
                });
                if was_readonly {
                    state.set_readonly(true, cx);
                }
            } else {
                state.begin_undo_group();
                if let Some(splice) =
                    detect_single_token_splice(&old_text, &old_tokens, text, &resolved_tokens)
                {
                    let inline =
                        InlineToken::new(splice.token.encoded_id, splice.token.text)
                            .with_label(splice.token.label);
                    let res =
                        state.replace_range_with_token(splice.old_range, inline, window, cx);
                    if res.is_ok() {
                        if !splice.trailing_text.is_empty() {
                            state.insert(splice.trailing_text, window, cx);
                        }
                        state.set_selected_range(target_sel.clone(), cx);
                    } else {
                        state.replace_all(text.to_string(), window, cx);
                        state.set_selected_range(target_sel.clone(), cx);
                        let _ = state.set_tokens(target_content, cx);
                    }
                } else {
                    state.replace_all(text.to_string(), window, cx);
                    state.set_selected_range(target_sel.clone(), cx);
                    let _ = state.set_tokens(target_content, cx);
                }
                state.end_undo_group();
            }
        });
        self.suppress_events = false;

        self.doc_revision = self.doc_revision.wrapping_add(1);
        self.pending_paste = None;
        self.record_emitted_baseline(cx);
        self.last_wrap_rows = None;
        self.sync_wrap_rows(cx);
        cx.notify();
    }

    /// Guarded token update: silently discarded if `expected_text` no longer matches the buffer
    /// or while IME composition is active. Never alters text, selection, or undo history.
    pub fn set_tokens(
        &mut self,
        expected_text: &str,
        tokens_json: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.is_composing_now(window, cx) {
            return;
        }
        let current = self.textarea.read(cx).value().to_string();
        if current != expected_text {
            return;
        }
        let resolved = resolve_tokens_json(&current, tokens_json);
        let content = build_input_content(&current, &resolved);
        self.suppress_events = true;
        let _ = self
            .textarea
            .update(cx, |state, cx| state.set_tokens(content, cx));
        self.suppress_events = false;

        self.record_emitted_baseline(cx);
        self.last_wrap_rows = None;
        self.sync_wrap_rows(cx);
        cx.notify();
    }

    /// Silent selection change (never emits `onSelectionChange` or `onChangeText`).
    pub fn set_selection_utf16(
        &mut self,
        start_utf16: i32,
        end_utf16: i32,
        cx: &mut Context<Self>,
    ) {
        let current = self.textarea.read(cx).value().to_string();
        let range = utf16_selection_to_bytes(&current, start_utf16, end_utf16);
        self.suppress_events = true;
        self.textarea.update(cx, |state, cx| {
            state.set_selected_range(range, cx);
        });
        self.suppress_events = false;

        if !self.was_composing {
            self.record_emitted_baseline(cx);
        }
        cx.notify();
    }

    /// Clears text and undo history (optionally loading `initial_text`/`tokens_json`) while
    /// preserving focus intent.
    pub fn reset(
        &mut self,
        initial_text: &str,
        tokens_json: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let resolved = resolve_tokens_json(initial_text, tokens_json);
        let content = build_input_content(initial_text, &resolved);
        let should_refocus = self.pending_focus_intent
            || self.textarea.read(cx).focus_handle(cx).is_focused(window);

        self.suppress_events = true;
        self.textarea.update(cx, |state, cx| {
            state.set_value(content, window, cx);
            // Match web TipTap (`TextSelection.atEnd`) and the JS controller snapshot.
            let len = state.value().len();
            state.set_selected_range(len..len, cx);
        });
        self.suppress_events = false;

        self.doc_revision = self.doc_revision.wrapping_add(1);
        self.pending_paste = None;
        self.was_composing = false;
        self.pre_composition_snapshot = None;
        self.record_emitted_baseline(cx);
        self.last_wrap_rows = None;
        self.sync_wrap_rows(cx);

        if should_refocus && self.config.editable {
            self.focus(window, cx);
        } else if should_refocus {
            // Non-editable editors stay focusable for selection/copy.
            self.focus(window, cx);
        }
        cx.notify();
    }

    /// Inserts paste text returned asynchronously from JS, guarded by paste sequence, doc revision,
    /// and exact buffer match so stale replies are dropped.
    pub fn apply_paste(
        &mut self,
        paste_seq: i32,
        text_to_insert: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(pending) = self.pending_paste.as_ref() else {
            return;
        };
        let (current_text, current_sel) = {
            let state = self.textarea.read(cx);
            (state.value().to_string(), state.selected_range())
        };
        if !pending.matches(paste_seq, self.doc_revision, &current_text, &current_sel) {
            if pending.seq <= paste_seq {
                self.pending_paste = None;
            }
            return;
        }
        self.pending_paste = None;

        if text_to_insert.is_empty() || !self.config.editable {
            return;
        }
        self.textarea.update(cx, |state, cx| {
            state.replace(text_to_insert.to_string(), window, cx);
        });
        self.sync_wrap_rows(cx);
    }

    /// Handles paste triggered either via `Cmd/Ctrl+V` or `EditCommand::Paste`.
    pub fn handle_intercepted_paste(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.config.editable {
            return;
        }
        let Some(item) = cx.read_from_clipboard() else {
            if self.config.has_on_paste {
                self.emit_paste(String::new(), Vec::new(), cx);
            }
            return;
        };

        let mut text = String::new();
        let mut files: Vec<PastedLocalFile> = Vec::new();
        let mut saw_external_paths = false;
        let mut saw_image_entry = false;

        for entry in item.entries() {
            match entry {
                ClipboardEntry::String(s) => {
                    if !text.is_empty() {
                        text.push('\n');
                    }
                    text.push_str(s.text());
                }
                ClipboardEntry::ExternalPaths(paths) => {
                    saw_external_paths = true;
                    if self.config.has_on_paste {
                        for path in paths.paths() {
                            files.push(local_file_from_path(path));
                        }
                    }
                }
                ClipboardEntry::Image(img) => {
                    saw_image_entry = true;
                    if self.config.has_on_paste {
                        let (ext, mime) = image_format_ext_and_mime(img.format());
                        match write_temp_clipboard_image(
                            &self.paste_temp_dir,
                            img.bytes(),
                            ext,
                            mime,
                        ) {
                            Ok((_path, local)) => files.push(local),
                            Err(err) => {
                                (self.emit)(EditorOutput::PasteError {
                                    message: format!("Failed to save pasted image: {err}"),
                                });
                            }
                        }
                    }
                }
            }
        }

        // Fall back to `item.text()` only when no explicit `String` entry was collected.
        if text.is_empty() && !saw_external_paths && !saw_image_entry {
            if let Some(t) = item.text() {
                text = t;
            }
        }

        if self.config.has_on_paste {
            self.emit_paste(text, files, cx);
        } else if !saw_external_paths && !text.is_empty() {
            // When the caller does not own paste handling, insert plain text directly while
            // still avoiding spurious filename insertion for external file drops/copies.
            self.textarea.update(cx, |state, cx| {
                state.replace(text, window, cx);
            });
            self.sync_wrap_rows(cx);
        }
    }

    fn emit_paste(&mut self, text: String, files: Vec<PastedLocalFile>, cx: &mut Context<Self>) {
        self.paste_seq += 1;
        let seq = self.paste_seq;
        let (doc_text, doc_selection) = {
            let state = self.textarea.read(cx);
            (state.value().to_string(), state.selected_range())
        };
        self.pending_paste = Some(PendingPaste {
            seq,
            doc_revision: self.doc_revision,
            doc_text,
            doc_selection,
        });
        (self.emit)(EditorOutput::Paste {
            paste_seq: seq,
            text,
            files,
        });
    }

    /// Synchronizes IME composition tracking and restores pre-composition text, tokens, and
    /// selection when composition is cancelled (`""`) over a selected range/pill.
    pub fn sync_ime_state(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let composing = self.is_composing_now(window, cx);
        if composing && !self.was_composing {
            self.was_composing = true;
            self.pre_composition_snapshot = self.last_stable_snapshot.clone();
            return;
        }
        if !composing && self.was_composing {
            self.was_composing = false;
            let pre = self.pre_composition_snapshot.take();
            if let Some(pre) = pre {
                let (post_text, post_sel) = {
                    let state = self.textarea.read(cx);
                    (state.value().to_string(), state.selected_range())
                };
                if is_ime_cancel_deletion(&pre, &post_text, &post_sel) {
                    self.restore_pre_composition(pre, window, cx);
                    return;
                }
            }
            self.capture_stable_snapshot(cx);
            return;
        }
        if !composing {
            self.capture_stable_snapshot(cx);
        }
    }

    fn restore_pre_composition(
        &mut self,
        pre: PreCompositionSnapshot,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.suppress_events = true;
        // Dispatch `Undo` first so the cancelled composition does not leave a spurious step.
        let focus = self.textarea.read(cx).focus_handle(cx);
        focus.dispatch_action(&Undo, window, cx);
        self.textarea.update(cx, |state, cx| {
            let matches_text = state.value().as_ref() == pre.text.as_str();
            let matches_sel = state.selected_range() == pre.selection;
            let matches_tokens = resolved_tokens_from_spans(state.tokens()) == pre.tokens;
            if !matches_text || !matches_sel || !matches_tokens {
                let content = build_input_content(&pre.text, &pre.tokens);
                state.with_undo_ignored(|s| {
                    s.replace_all(pre.text.clone(), window, cx);
                    s.set_selected_range(pre.selection.clone(), cx);
                    let _ = s.set_tokens(content, cx);
                });
            }
        });
        self.suppress_events = false;
        self.last_emitted_text = pre.text.clone();
        self.last_emitted_selection = (
            byte_to_utf16(&pre.text, pre.selection.start) as i32,
            byte_to_utf16(&pre.text, pre.selection.end) as i32,
        );
        self.last_stable_snapshot = Some(pre);
        self.sync_wrap_rows(cx);
        cx.notify();
    }

    fn is_composing_now(&self, window: &mut Window, cx: &mut App) -> bool {
        self.textarea
            .update(cx, |state, cx| state.marked_text_range(window, cx).is_some())
    }

    /// Captures the pre-composition IME snapshot without advancing `last_emitted_*`, so a
    /// `render()` running before `InputEvent::Change` never swallows `ChangeText`.
    fn capture_stable_snapshot(&mut self, cx: &App) {
        let state = self.textarea.read(cx);
        let text = state.value().to_string();
        let selection = state.selected_range();
        let tokens = resolved_tokens_from_spans(state.tokens());
        self.last_stable_snapshot = Some(PreCompositionSnapshot {
            text,
            tokens,
            selection,
        });
    }

    /// Updates both the IME snapshot and the emitted-event baseline after a silent programmatic
    /// mutation (`replace_text`, `set_tokens`, `set_selection_utf16`, `reset`).
    fn record_emitted_baseline(&mut self, cx: &App) {
        let state = self.textarea.read(cx);
        let text = state.value().to_string();
        let selection = state.selected_range();
        let tokens = resolved_tokens_from_spans(state.tokens());
        self.last_emitted_text = text.clone();
        self.last_emitted_selection = (
            byte_to_utf16(&text, selection.start) as i32,
            byte_to_utf16(&text, selection.end) as i32,
        );
        self.last_stable_snapshot = Some(PreCompositionSnapshot {
            text,
            tokens,
            selection,
        });
    }

    fn intercept_keystroke(
        &mut self,
        keystroke: &Keystroke,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if !self.textarea.read(cx).focus_handle(cx).is_focused(window) {
            return false;
        }
        // Always sync IME state first so `was_composing` stays accurate on cancel frames.
        self.sync_ime_state(window, cx);
        if self.is_composing_now(window, cx) {
            return false;
        }

        if Self::is_paste_keystroke(keystroke) {
            self.handle_intercepted_paste(window, cx);
            return true;
        }

        if self.should_capture_keystroke(keystroke) {
            let (text, sel) = {
                let state = self.textarea.read(cx);
                (state.value().to_string(), state.selected_range())
            };
            (self.emit)(EditorOutput::KeyPress {
                key: canonical_event_key(keystroke.key.as_str()),
                shift_key: keystroke.modifiers.shift,
                alt_key: keystroke.modifiers.alt,
                ctrl_key: keystroke.modifiers.control,
                meta_key: keystroke.modifiers.platform,
                selection_start: byte_to_utf16(&text, sel.start) as i32,
                selection_end: byte_to_utf16(&text, sel.end) as i32,
                text,
            });
            return true;
        }

        false
    }

    fn handle_textarea_change(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.suppress_events {
            return;
        }
        let composing = self.is_composing_now(window, cx);
        if composing {
            if !self.was_composing {
                self.was_composing = true;
                self.pre_composition_snapshot = self.last_stable_snapshot.clone();
            }
            return;
        }
        if self.was_composing {
            self.was_composing = false;
            self.pre_composition_snapshot = None;
        }

        self.doc_revision = self.doc_revision.wrapping_add(1);
        self.emit_text_and_selection(cx);
        self.sync_wrap_rows(cx);
    }

    fn observe_textarea_state(&mut self, cx: &mut Context<Self>) {
        if !self.suppress_events && !self.was_composing {
            let (text, sel) = {
                let state = self.textarea.read(cx);
                (state.value().to_string(), state.selected_range())
            };
            let sel_utf16 = (
                byte_to_utf16(&text, sel.start) as i32,
                byte_to_utf16(&text, sel.end) as i32,
            );
            // Emit selection changes when the caret moves without a text change
            // (for example, arrow keys or mouse clicks).
            if text == self.last_emitted_text && sel_utf16 != self.last_emitted_selection {
                self.last_emitted_selection = sel_utf16;
                (self.emit)(EditorOutput::SelectionChange {
                    start: sel_utf16.0,
                    end: sel_utf16.1,
                });
            }
        }
        self.sync_wrap_rows(cx);
        cx.notify();
    }

    fn emit_text_and_selection(&mut self, cx: &mut Context<Self>) {
        let (text, sel, tokens) = {
            let state = self.textarea.read(cx);
            (
                state.value().to_string(),
                state.selected_range(),
                resolved_tokens_from_spans(state.tokens()),
            )
        };
        let sel_utf16 = (
            byte_to_utf16(&text, sel.start) as i32,
            byte_to_utf16(&text, sel.end) as i32,
        );
        self.last_stable_snapshot = Some(PreCompositionSnapshot {
            text: text.clone(),
            tokens,
            selection: sel,
        });
        let text_changed = text != self.last_emitted_text;
        let sel_changed = sel_utf16 != self.last_emitted_selection;
        self.last_emitted_text = text.clone();
        self.last_emitted_selection = sel_utf16;
        if text_changed {
            (self.emit)(EditorOutput::ChangeText { text });
        }
        if sel_changed {
            (self.emit)(EditorOutput::SelectionChange {
                start: sel_utf16.0,
                end: sel_utf16.1,
            });
        }
    }

    fn sync_wrap_rows(&mut self, cx: &App) {
        let rows = self.textarea.read(cx).display_map().wrap_row_count().max(1);
        if self.last_wrap_rows != Some(rows) {
            self.last_wrap_rows = Some(rows);
            if self.config.report_rendered_lines {
                (self.emit)(EditorOutput::RenderedLinesChange { lines: rows as i32 });
            }
        }
    }
}

impl Render for PromptEditorSurface {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.sync_ime_state(window, cx);
        if self.config.report_rendered_lines {
            self.sync_wrap_rows(cx);
        }
        let pill_theme = self.config.pill_theme;
        let font = resolve_font(&self.config.font_family, &effective_default_font_family());
        let font_size = self.config.effective_font_size();
        let line_height = self.config.effective_line_height();
        let text_color = self.config.text_color;

        div()
            .size_full()
            .text_color(text_color)
            .font(font)
            .text_size(px(font_size))
            .line_height(px(line_height))
            .child(
                Textarea::new(&self.textarea)
                    .token(move |ctx, _window, _cx| render_inline_token_context(ctx, &pill_theme)),
            )
    }
}

fn image_format_ext_and_mime(format: ImageFormat) -> (&'static str, &'static str) {
    match format {
        ImageFormat::Png => ("png", "image/png"),
        ImageFormat::Jpeg => ("jpg", "image/jpeg"),
        ImageFormat::Webp => ("webp", "image/webp"),
        ImageFormat::Gif => ("gif", "image/gif"),
        ImageFormat::Svg => ("svg", "image/svg+xml"),
        ImageFormat::Bmp => ("bmp", "image/bmp"),
        ImageFormat::Tiff => ("tiff", "image/tiff"),
        ImageFormat::Ico => ("ico", "image/x-icon"),
        ImageFormat::Pnm => ("pnm", "image/x-portable-anymap"),
    }
}
