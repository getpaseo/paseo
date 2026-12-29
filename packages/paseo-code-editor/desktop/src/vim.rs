//! Bridge between GPUI Kit `EditorState` and the GPUI-free `paseo-vim` engine.
//!
//! Responsibilities:
//! - Normalize GPUI `Keystroke`s to `paseo_vim::keymap::Key`
//! - Present a pure-LF `VimBuffer` view over `EditorState` while preserving the
//!   file's configured `LineSeparator` (including `\r\n` and `\r`)
//! - Commit multi-edit Vim commands as a single minimal `EditorState::replace`
//!   so each Vim command is one undo step in Kit 0.10.0
//! - Drive read-only state outside Insert mode while storing minimal raw byte
//!   deltas for synchronous `u` / `Ctrl-R` history replay
//! - Render Normal-mode block cursor, Visual-Block column highlights, and Vim
//!   search highlights via `RangeDecorationCollection`

use std::borrow::Cow;
use std::cell::OnceCell;
use std::ops::Range;

use gpui::{
    App, Bounds, ContentMask, Element, ElementId, Entity, EntityInputHandler as _, Focusable as _,
    GlobalElementId, Hsla, IntoElement, Keystroke, LayoutId, Pixels, Position, ShapedLine,
    SharedString, Style, TextAlign, TextRun, Window, fill, point, px, relative, size,
};
use gpui_base::input::{
    EditorState, RangeDecoration, RangeDecorationCollection, RangeDecorationStyle, RopeExt as _,
};
use paseo_vim::buffer::{ScrollAnchor, VimBuffer};
use paseo_vim::keymap::Key;
use paseo_vim::{AppCommand, Mode, Outcome, VimState, clamp_normal_offset};

use crate::line_ending::LineSeparator;
use crate::theme::{EditorStyleOverrides, ResolvedTheme};

/// Keys that only report a modifier key going down.
const MODIFIER_KEYS: [&str; 6] = ["shift", "control", "alt", "platform", "function", "fn"];
const MAX_HISTORY_ENTRIES: usize = 500;

/// Maps `paseo-vim`'s mode to Paseo's toolbar mode badge string.
pub fn paseo_mode_label(mode: Mode) -> &'static str {
    match mode {
        Mode::Normal | Mode::CommandLine => "NORMAL",
        Mode::Insert => "INSERT",
        Mode::Visual => "VISUAL",
        Mode::VisualLine => "VISUAL LINE",
        Mode::VisualBlock => "VISUAL BLOCK",
        Mode::Replace => "REPLACE",
    }
}

/// Converts a GPUI `Keystroke` into a `paseo_vim::keymap::Key`.
/// Returns `None` for bare modifier presses or platform/function chords.
pub fn vim_key(keystroke: &Keystroke) -> Option<Key> {
    let m = keystroke.modifiers;
    if m.platform || m.function || MODIFIER_KEYS.contains(&keystroke.key.as_str()) {
        return None;
    }
    let ctrl = m.control;
    let alt = m.alt;
    let named_special = matches!(
        keystroke.key.as_str(),
        "escape"
            | "esc"
            | "enter"
            | "return"
            | "backspace"
            | "tab"
            | "delete"
            | "space"
            | "left"
            | "right"
            | "up"
            | "down"
            | "home"
            | "end"
            | "pageup"
            | "pagedown"
    );
    let key = if named_special {
        keystroke.key.clone()
    } else {
        match keystroke.key_char.as_deref() {
            Some(" ") => "space".to_owned(),
            Some(c)
                if !ctrl
                    && !alt
                    && c.chars().count() == 1
                    && !c.chars().next().is_some_and(char::is_control) =>
            {
                c.to_owned()
            }
            _ if m.shift && !ctrl && !alt && keystroke.key.chars().count() == 1 => {
                keystroke.key.to_uppercase()
            }
            _ => keystroke.key.clone(),
        }
    };
    Some(Key { key, ctrl, alt })
}

fn is_function_key(key: &str) -> bool {
    key.starts_with('f') && key.len() > 1 && key[1..].bytes().all(|b| b.is_ascii_digit())
}

/// Result of routing a single keystroke through `VimBridge`.
pub struct VimKeyResult {
    pub stop_propagation: bool,
    pub emit_save: bool,
    pub mode_changed: Option<&'static str>,
}

/// Minimal raw-buffer delta for synchronous Vim `u` / `Ctrl-R` replay.
///
/// GPUI Kit 0.10.0 only registers its `Undo`/`Redo` action listeners when
/// `EditorState` renders with `is_editable() == true`, so dispatching `Undo`
/// from a frame rendered in read-only Normal mode is a no-op. Storing minimal
/// byte deltas (rather than full-document clones) keeps `u` and `Ctrl-R`
/// synchronous while `EditorState` remains strictly read-only in Normal mode.
#[derive(Clone, Debug)]
struct HistoryDelta {
    range_start: usize,
    old_text: String,
    new_text: String,
    sel_before: Range<usize>,
    sel_after: Range<usize>,
}

#[derive(Default)]
struct VimHistory {
    undo: Vec<HistoryDelta>,
    redo: Vec<HistoryDelta>,
    /// Snapshot captured when entering Insert mode so typing + IME commits
    /// collapse into one undoable delta upon returning to Normal mode.
    insert_start: Option<(String, Range<usize>)>,
}

impl VimHistory {
    fn clear(&mut self) {
        self.undo.clear();
        self.redo.clear();
        self.insert_start = None;
    }

    fn push(&mut self, delta: HistoryDelta) {
        self.undo.push(delta);
        if self.undo.len() > MAX_HISTORY_ENTRIES {
            let excess = self.undo.len() - MAX_HISTORY_ENTRIES;
            self.undo.drain(0..excess);
        }
        self.redo.clear();
    }

    fn record_diff(
        &mut self,
        old_full: &str,
        new_full: &str,
        sel_before: Range<usize>,
        sel_after: Range<usize>,
    ) {
        let (range, replacement) = minimal_replacement(old_full, new_full);
        if range.is_empty() && replacement.is_empty() {
            return;
        }
        self.push(HistoryDelta {
            range_start: range.start,
            old_text: old_full[range].to_owned(),
            new_text: replacement.to_owned(),
            sel_before,
            sel_after,
        });
    }
}

/// Per-editor Vim state and visual decoration collections.
pub struct VimBridge {
    state: VimState,
    history: VimHistory,
    last_emitted_label: Option<&'static str>,
    visual_block_marks: RangeDecorationCollection,
    visual_block_ranges: Vec<Range<usize>>,
    search_marks: RangeDecorationCollection,
    last_search_state: Option<(String, u64)>,
}

/// Visual shape for the Vim modal cursor overlay.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VimCursorShape {
    /// Full monospace cell block (Normal, Visual, Visual Line, Visual Block, Command Line).
    Block,
    /// Bottom underline bar (Replace mode).
    Underline,
}

/// Resolved Vim modal cursor specification consumed by [`VimBlockCursor`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct VimCursorSpec {
    pub shape: VimCursorShape,
    /// LF-normalized head byte offset while in a Visual mode (because
    /// `EditorState::selected_range` is non-directional).
    pub visual_head_lf: Option<usize>,
}

/// Single authoritative modal presentation decision derived from Vim state.
///
/// Computing native caret/selection suppression and the modal overlay cursor
/// together prevents future modes from showing both cursors or neither.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct VimPresentation {
    pub style_overrides: EditorStyleOverrides,
    pub cursor: Option<VimCursorSpec>,
}

impl VimBridge {
    pub fn new(editor: &Entity<EditorState>, cx: &mut App) -> Self {
        let (visual_block_marks, search_marks) = editor.update(cx, |s, cx| {
            (
                s.create_range_decorations_collection(Vec::new(), cx),
                s.create_range_decorations_collection(Vec::new(), cx),
            )
        });
        Self {
            state: VimState::new(),
            history: VimHistory::default(),
            last_emitted_label: None,
            visual_block_marks,
            visual_block_ranges: Vec::new(),
            search_marks,
            last_search_state: None,
        }
    }

    pub fn is_readonly(&self, vim_enabled: bool, presented: bool) -> bool {
        vim_enabled && presented && self.state.mode() != Mode::Insert
    }

    /// Computes both GPUI Kit style overrides (suppressing the native vertical
    /// caret outside Insert mode and the continuous multi-line selection wash
    /// in Visual-Block mode) and the modal overlay cursor from one mode match.
    pub fn presentation(&self, vim_enabled: bool, presented: bool) -> VimPresentation {
        if !vim_enabled {
            return VimPresentation::default();
        }
        let mode = self.state.mode();
        let (shape, suppress_selection) = match mode {
            Mode::Insert => return VimPresentation::default(),
            Mode::Replace => (VimCursorShape::Underline, false),
            Mode::VisualBlock => (VimCursorShape::Block, true),
            Mode::Normal | Mode::Visual | Mode::VisualLine | Mode::CommandLine => {
                (VimCursorShape::Block, false)
            }
        };
        VimPresentation {
            style_overrides: EditorStyleOverrides {
                suppress_caret: true,
                suppress_selection,
            },
            cursor: presented.then_some(VimCursorSpec {
                shape,
                visual_head_lf: self.state.visual_head(),
            }),
        }
    }

    /// Formats the active `:` / `/` / `?` command line for display (e.g. `":w"`, `"/foo"`).
    pub fn command_line_display(&self, vim_enabled: bool) -> Option<String> {
        if !vim_enabled {
            return None;
        }
        let line = self.state.command_line()?;
        let prefix = self.state.command_line_kind().unwrap_or(':');
        Some(format!("{prefix}{line}"))
    }

    /// Transient Vim status/error message (e.g. `"Pattern not found: foo"`).
    pub fn status_message(&self, vim_enabled: bool) -> Option<&str> {
        if !vim_enabled {
            return None;
        }
        self.state.message()
    }

    /// Marks Vim active, resets transient state, clamps the cursor for Normal mode,
    /// and returns the initial mode label to emit.
    pub fn activate(&mut self, editor: &Entity<EditorState>, cx: &mut App) -> &'static str {
        self.state = VimState::new();
        self.history.clear();
        clamp_editor_to_normal(editor, cx);
        let label = paseo_mode_label(self.state.mode());
        self.last_emitted_label = Some(label);
        label
    }

    /// Deactivates Vim, clears state and decorations, and returns whether a mode
    /// clear (`""`) should be emitted.
    pub fn deactivate(&mut self, cx: &mut App) -> bool {
        self.state = VimState::new();
        self.history.clear();
        self.clear_decorations(cx);
        self.last_emitted_label.take().is_some()
    }

    /// Clears pending multi-key sequences and active command-line entry when hidden.
    pub fn clear_pending(&mut self) -> Option<&'static str> {
        self.state.clear_pending();
        self.take_emitted_mode_change()
    }

    /// Resets transient Vim state on external `setContent` reload and returns a
    /// mode label if the visible mode changed (e.g. Visual/Insert -> NORMAL).
    pub fn reset_for_reload(
        &mut self,
        editor: &Entity<EditorState>,
        cx: &mut App,
    ) -> Option<&'static str> {
        self.state.reset_for_reload();
        self.history.clear();
        clamp_editor_to_normal(editor, cx);
        self.take_emitted_mode_change()
    }

    /// Reconciles Vim history and Visual selection after an edit made outside
    /// Vim (such as `PaneFind` replace).
    ///
    /// - In Insert mode: flushes any typed Insert delta before the external
    ///   edit, records the external edit once, and re-anchors `insert_start` to
    ///   the post-edit text so exiting Insert never double-records it.
    /// - Outside Insert mode: records the external edit, exits any active
    ///   Visual selection whose anchor/head could be invalidated, clamps the
    ///   cursor, and returns a mode label if the visible mode changed.
    pub fn on_external_edit(
        &mut self,
        old_full: &str,
        new_full: &str,
        sel_before: Range<usize>,
        sel_after: Range<usize>,
        editor: &Entity<EditorState>,
        cx: &mut App,
    ) -> Option<&'static str> {
        if let Some((insert_start_text, insert_start_sel)) = self.history.insert_start.take() {
            self.history.record_diff(
                &insert_start_text,
                old_full,
                insert_start_sel,
                sel_before.clone(),
            );
            self.history
                .record_diff(old_full, new_full, sel_before, sel_after.clone());
            self.history.insert_start = Some((new_full.to_owned(), sel_after));
            return None;
        }

        self.history
            .record_diff(old_full, new_full, sel_before, sel_after);
        self.state.exit_visual_mode();
        if self.state.mode() == Mode::Normal {
            clamp_editor_to_normal(editor, cx);
        }
        self.take_emitted_mode_change()
    }

    /// Feeds one keystroke to `paseo-vim`. Assumes `vim_enabled && focused && presented`
    /// and that `appShortcuts` have already been filtered out by the caller.
    pub fn handle_keystroke(
        &mut self,
        keystroke: &Keystroke,
        editor: &Entity<EditorState>,
        line_separator: LineSeparator,
        window: &mut Window,
        cx: &mut App,
    ) -> VimKeyResult {
        // Never intercept while OS IME composition (preedit) is active.
        let composing = editor.update(cx, |state, cx| state.marked_text_range(window, cx).is_some());
        if composing {
            return VimKeyResult {
                stop_propagation: false,
                emit_save: false,
                mode_changed: None,
            };
        }

        let Some(key) = vim_key(keystroke) else {
            return VimKeyResult {
                stop_propagation: false,
                emit_save: false,
                mode_changed: None,
            };
        };

        let mode_before = self.state.mode();
        let had_pending = self.state.has_pending();

        let (outcome, committed_edit) = {
            let mut buf = EditorBuffer::new(editor, &mut self.history, line_separator, window, cx);
            let outcome = self.state.feed(&key, false, &mut buf);
            buf.flush();
            (outcome, buf.take_committed_edit())
        };

        let mode_after = self.state.mode();
        if mode_before != Mode::Insert && mode_after == Mode::Insert {
            // Keep the pre-command snapshot so `ciw` + typing + `<Esc>`, `o` + typing + `<Esc>`,
            // and `3ifoo<Esc>` each undo in a single `u` step (matching Vim and codemirror-vim).
            self.history.insert_start = match committed_edit {
                Some(edit) => Some((edit.raw_before, edit.delta.sel_before)),
                None => {
                    let s = editor.read(cx);
                    Some((s.value().to_string(), s.selected_range()))
                }
            };
        } else if mode_before == Mode::Insert && mode_after != Mode::Insert {
            if let Some((start_text, start_sel)) = self.history.insert_start.take() {
                let s = editor.read(cx);
                let now_text = s.value().to_string();
                let now_sel = s.selected_range();
                self.history
                    .record_diff(&start_text, &now_text, start_sel, now_sel);
            }
        } else if mode_before != Mode::Insert && mode_after != Mode::Insert {
            if let Some(edit) = committed_edit {
                self.history.push(edit.delta);
            }
        }

        let mode_changed = self.take_emitted_mode_change();
        let (stop_propagation, emit_save) = match outcome {
            Outcome::App(call) => (
                true,
                matches!(call.command, AppCommand::Save | AppCommand::SaveAndClose),
            ),
            Outcome::Handled => {
                // Plain Escape in Normal mode with no pending sequence may bubble
                // to close outer Paseo surfaces (such as PaneFind).
                let bare_normal_escape = key.key == "escape"
                    && !key.ctrl
                    && !key.alt
                    && mode_before == Mode::Normal
                    && !had_pending;
                (!bare_normal_escape, false)
            }
            Outcome::PassThrough => {
                if self.state.mode() == Mode::Insert {
                    (false, false)
                } else {
                    let plain = !key.ctrl
                        && !key.alt
                        && !is_function_key(&key.key)
                        && key.key != "escape";
                    (plain, false)
                }
            }
        };

        VimKeyResult {
            stop_propagation,
            emit_save,
            mode_changed,
        }
    }

    /// Synchronizes Visual-Block column decorations and Vim search match
    /// highlights onto `EditorState`.
    pub fn sync_decorations(
        &mut self,
        vim_enabled: bool,
        edit_version: u64,
        editor: &Entity<EditorState>,
        theme: &ResolvedTheme,
        cx: &mut App,
    ) {
        if !vim_enabled {
            self.clear_decorations(cx);
            return;
        }

        let raw_text = editor.read(cx).value().to_string();

        // 1. Visual-Block per-line column decorations (mapped in one linear pass).
        let lf = raw_to_lf(&raw_text);
        let vb_lf = self
            .state
            .visual_block_ranges(lf.as_ref())
            .unwrap_or_default();
        let next_vb: Vec<Range<usize>> = map_sorted_lf_ranges_to_raw(&raw_text, &vb_lf)
            .into_iter()
            .filter(|r| !r.is_empty())
            .collect();
        if next_vb != self.visual_block_ranges {
            self.visual_block_ranges = next_vb.clone();
            let color = theme.selection;
            let decs = next_vb
                .into_iter()
                .map(|r| {
                    RangeDecoration::new(r)
                        .with_style(RangeDecorationStyle::Fill)
                        .with_color(color)
                })
                .collect();
            self.visual_block_marks.set(decs, cx);
        }

        // 2. Vim `/` / `?` search match highlights (independent of PaneFind, mapped in O(N)).
        let next_search_key = self
            .state
            .search_highlight()
            .map(|pat| (pat.to_owned(), edit_version));
        if next_search_key != self.last_search_state {
            self.last_search_state = next_search_key;
            let color = theme.selection;
            let lf_matches = self.state.search_matches(lf.as_ref());
            let decs = map_sorted_lf_ranges_to_raw(&raw_text, &lf_matches)
                .into_iter()
                .map(|r| {
                    RangeDecoration::new(r)
                        .with_style(RangeDecorationStyle::Fill)
                        .with_color(color)
                })
                .collect();
            self.search_marks.set(decs, cx);
        }
    }

    fn clear_decorations(&mut self, cx: &mut App) {
        if !self.visual_block_ranges.is_empty() {
            self.visual_block_ranges.clear();
            self.visual_block_marks.set(Vec::new(), cx);
        }
        if self.last_search_state.take().is_some() {
            self.search_marks.set(Vec::new(), cx);
        }
    }

    fn take_emitted_mode_change(&mut self) -> Option<&'static str> {
        let label = paseo_mode_label(self.state.mode());
        if self.last_emitted_label != Some(label) {
            self.last_emitted_label = Some(label);
            Some(label)
        } else {
            None
        }
    }
}

fn clamp_editor_to_normal(editor: &Entity<EditorState>, cx: &mut App) {
    let (raw, raw_sel) = {
        let s = editor.read(cx);
        (s.value().to_string(), s.selected_range())
    };
    let lf = raw_to_lf(&raw);
    let lf_pos = raw_offset_to_lf(&raw, raw_sel.end);
    let clamped_lf = clamp_normal_offset(lf.as_ref(), lf_pos);
    let clamped_raw = lf_offset_to_raw(&raw, clamped_lf);
    if raw_sel != (clamped_raw..clamped_raw) {
        editor.update(cx, |s, cx| {
            s.set_selected_range(clamped_raw..clamped_raw, cx);
        });
    }
}

/// Captures the edit committed during one `EditorBuffer` flush so the bridge
/// records history directly from the adapter without re-diffing the whole buffer.
struct CommittedEdit {
    raw_before: String,
    delta: HistoryDelta,
}

/// `VimBuffer` over Kit `EditorState` for one keystroke, presenting LF line
/// breaks to `paseo-vim` and committing changes back with `line_separator` as a
/// single minimal `EditorState::replace` (one undo step).
struct EditorBuffer<'a> {
    state: &'a Entity<EditorState>,
    history: &'a mut VimHistory,
    line_separator: LineSeparator,
    window: &'a mut Window,
    cx: &'a mut App,
    /// Raw `EditorState` text at the start of the keystroke (loaded lazily).
    raw_original: OnceCell<String>,
    /// Raw selection at the start of the keystroke (for undo restore).
    raw_sel_original: Range<usize>,
    /// Working LF-normalized text mutated by `replace` calls during this key.
    lf_text: OnceCell<String>,
    edited: bool,
    lf_selection: Range<usize>,
    selection_dirty: bool,
    scroll: Option<(usize, ScrollAnchor)>,
    committed_edit: Option<CommittedEdit>,
}

impl<'a> EditorBuffer<'a> {
    fn new(
        state: &'a Entity<EditorState>,
        history: &'a mut VimHistory,
        line_separator: LineSeparator,
        window: &'a mut Window,
        cx: &'a mut App,
    ) -> Self {
        let (raw_sel, raw_has_cr) = {
            let s = state.read(cx);
            (s.selected_range(), s.value().contains('\r'))
        };
        let raw_original = OnceCell::new();
        let lf_text = OnceCell::new();
        let lf_selection = if raw_has_cr {
            let raw = state.read(cx).value().to_string();
            let sel = raw_offset_to_lf(&raw, raw_sel.start)..raw_offset_to_lf(&raw, raw_sel.end);
            let _ = lf_text.set(raw_to_lf(&raw).into_owned());
            let _ = raw_original.set(raw);
            sel
        } else {
            raw_sel.clone()
        };
        Self {
            state,
            history,
            line_separator,
            window,
            cx,
            raw_original,
            raw_sel_original: raw_sel,
            lf_text,
            edited: false,
            lf_selection,
            selection_dirty: false,
            scroll: None,
            committed_edit: None,
        }
    }

    fn take_committed_edit(&mut self) -> Option<CommittedEdit> {
        self.committed_edit.take()
    }

    fn ensure_loaded(&self) -> (&String, &String) {
        let raw = self
            .raw_original
            .get_or_init(|| self.state.read(self.cx).value().to_string());
        let lf = self.lf_text.get_or_init(|| raw_to_lf(raw).into_owned());
        (raw, lf)
    }

    fn lf_mut(&mut self) -> &mut String {
        self.ensure_loaded();
        self.lf_text.get_mut().expect("lf_text was just loaded")
    }

    fn flush(&mut self) {
        if self.edited {
            self.edited = false;
            let raw_original = self
                .raw_original
                .get()
                .expect("raw_original must be loaded when edited")
                .clone();
            let lf_now = self
                .lf_text
                .get()
                .expect("lf_text must be loaded when edited")
                .clone();
            let new_raw = self.line_separator.normalize(&lf_now).into_owned();
            let raw_sel = lf_range_to_raw(&new_raw, self.lf_selection.clone());
            let (range, replacement) = minimal_replacement(&raw_original, &new_raw);
            if !range.is_empty() || !replacement.is_empty() {
                let delta = HistoryDelta {
                    range_start: range.start,
                    old_text: raw_original[range.clone()].to_owned(),
                    new_text: replacement.to_owned(),
                    sel_before: self.raw_sel_original.clone(),
                    sel_after: raw_sel.clone(),
                };
                self.committed_edit = Some(CommittedEdit {
                    raw_before: raw_original,
                    delta,
                });
                let replacement = replacement.to_owned();
                let window = &mut *self.window;
                self.state.update(self.cx, |s, cx| {
                    s.set_selected_range(range, cx);
                    s.replace(replacement, window, cx);
                });
                self.selection_dirty = true;
            }
            self.state.update(self.cx, |s, cx| {
                s.set_selected_range(raw_sel.clone(), cx);
            });
            self.selection_dirty = false;
            self.raw_sel_original = raw_sel;
            self.raw_original = OnceCell::from(new_raw);
        } else if self.selection_dirty {
            let raw_sel = if let Some(raw) = self.raw_original.get() {
                lf_range_to_raw(raw, self.lf_selection.clone())
            } else {
                let raw = self.state.read(self.cx).value();
                lf_range_to_raw(raw.as_ref(), self.lf_selection.clone())
            };
            self.state.update(self.cx, |s, cx| {
                s.set_selected_range(raw_sel.clone(), cx);
            });
            self.raw_sel_original = raw_sel;
            self.selection_dirty = false;
        }

        if let Some((line, anchor)) = self.scroll.take() {
            scroll_to_line(self.state, line, anchor, self.cx);
        }
    }

    fn history(&mut self, undo: bool) {
        self.flush();
        let entry = if undo {
            self.history.undo.pop()
        } else {
            self.history.redo.pop()
        };
        let Some(delta) = entry else {
            return;
        };

        let (replace_range, expected_slice, replacement, target_sel) = if undo {
            (
                delta.range_start..delta.range_start + delta.new_text.len(),
                delta.new_text.as_str(),
                delta.old_text.clone(),
                delta.sel_before.clone(),
            )
        } else {
            (
                delta.range_start..delta.range_start + delta.old_text.len(),
                delta.old_text.as_str(),
                delta.new_text.clone(),
                delta.sel_after.clone(),
            )
        };

        let window = &mut *self.window;
        let matches_buffer = {
            let current = self.state.read(self.cx).value();
            current.get(replace_range.clone()) == Some(expected_slice)
        };
        if matches_buffer {
            self.state.update(self.cx, |s, cx| {
                s.set_selected_range(replace_range, cx);
                s.replace(replacement, window, cx);
                let new_len = s.value().len();
                let clamped = target_sel.start.min(new_len)..target_sel.end.min(new_len);
                s.set_selected_range(clamped, cx);
            });
            if undo {
                self.history.redo.push(delta);
            } else {
                self.history.undo.push(delta);
            }
        }

        let (raw, raw_sel) = {
            let s = self.state.read(self.cx);
            (s.value().to_string(), s.selected_range())
        };
        let lf_sel = raw_offset_to_lf(&raw, raw_sel.start)..raw_offset_to_lf(&raw, raw_sel.end);
        let lf = raw_to_lf(&raw).into_owned();
        self.raw_sel_original = raw_sel;
        self.raw_original = OnceCell::from(raw);
        self.lf_text = OnceCell::from(lf);
        self.lf_selection = lf_sel;
        self.edited = false;
        self.selection_dirty = false;
    }
}

impl VimBuffer for EditorBuffer<'_> {
    fn text(&self) -> Cow<'_, str> {
        Cow::Borrowed(self.ensure_loaded().1)
    }

    fn selection(&self) -> Range<usize> {
        self.lf_selection.clone()
    }

    fn set_selection(&mut self, range: Range<usize>) {
        let len = self.ensure_loaded().1.len();
        let range = range.start.min(len)..range.end.min(len);
        if range != self.lf_selection {
            self.lf_selection = range;
            self.selection_dirty = true;
        }
    }

    fn replace(&mut self, range: Range<usize>, text: &str) {
        self.ensure_loaded();
        self.edited = true;
        let buf = self.lf_mut();
        let start = range.start.min(buf.len());
        let end = range.end.min(buf.len()).max(start);
        buf.replace_range(start..end, text);
        let new_end = start + text.len();
        self.lf_selection = new_end..new_end;
        self.selection_dirty = true;
    }

    fn transact(&mut self, f: &mut dyn FnMut(&mut dyn VimBuffer)) {
        // One keystroke already commits as a single minimal replace on `flush()`.
        f(self);
    }

    fn undo(&mut self) {
        self.history(true);
    }

    fn redo(&mut self) {
        self.history(false);
    }

    fn visible_lines(&self) -> Range<usize> {
        let s = self.state.read(self.cx);
        let map = s.display_map();
        match s.visible_row_range() {
            Some(rows) if !rows.is_empty() => {
                let first = map.display_row_to_buffer_line(rows.start);
                let last = map.display_row_to_buffer_line(rows.end.saturating_sub(1));
                first..last + 1
            }
            _ => 0..s.text().lines_len().max(1),
        }
    }

    fn scroll_to_line(&mut self, line: usize, anchor: ScrollAnchor) {
        self.scroll = Some((line, anchor));
    }
}

fn scroll_to_line(
    state: &Entity<EditorState>,
    line: usize,
    anchor: ScrollAnchor,
    cx: &mut App,
) {
    state.update(cx, |s, cx| {
        let line_height = s.line_height().unwrap_or(px(20.0));
        let row = s.display_map().buffer_line_to_display_row(line);
        let viewport = s
            .text_bounds()
            .unwrap_or_else(|| s.input_bounds())
            .size
            .height;
        let top = line_height * (row as f32);
        let y = match anchor {
            ScrollAnchor::Top => top,
            ScrollAnchor::Center => top - (viewport - line_height) * 0.5,
            ScrollAnchor::Bottom => top - (viewport - line_height),
        };
        let x = s.scroll_offset().x;
        s.set_scroll_offset(point(x, -y.max(px(0.0))), cx);
    });
}

/// Converts raw text (`\r\n` / `\r` / `\n`) into LF-only text for `paseo-vim`.
pub(crate) fn raw_to_lf(raw: &str) -> Cow<'_, str> {
    if !raw.contains('\r') {
        return Cow::Borrowed(raw);
    }
    let mut out = String::with_capacity(raw.len());
    let bytes = raw.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\r' {
            out.push('\n');
            i += if bytes.get(i + 1) == Some(&b'\n') {
                2
            } else {
                1
            };
        } else {
            let start = i;
            while i < bytes.len() && bytes[i] != b'\r' {
                i += 1;
            }
            out.push_str(&raw[start..i]);
        }
    }
    Cow::Owned(out)
}

/// Maps a UTF-8 byte offset in `raw` to the corresponding byte offset in `raw_to_lf(raw)`.
pub(crate) fn raw_offset_to_lf(raw: &str, raw_offset: usize) -> usize {
    let target = raw_offset.min(raw.len());
    if !raw.contains('\r') {
        return target;
    }
    let bytes = raw.as_bytes();
    let mut i = 0;
    let mut lf = 0;
    while i < target {
        if bytes[i] == b'\r' && bytes.get(i + 1) == Some(&b'\n') {
            if i + 1 == target {
                // Offset landed between `\r` and `\n`; snap to the `\n` boundary.
                return lf;
            }
            i += 2;
            lf += 1;
        } else {
            i += 1;
            lf += 1;
        }
    }
    lf
}

/// Maps a UTF-8 byte offset in `raw_to_lf(raw)` back to its byte offset in `raw`.
pub(crate) fn lf_offset_to_raw(raw: &str, lf_offset: usize) -> usize {
    if !raw.contains('\r') {
        return lf_offset.min(raw.len());
    }
    lf_offset_to_raw_chunks([raw.as_bytes()], lf_offset)
}

/// Maps an LF-normalized byte offset to a raw byte offset across arbitrary byte
/// chunks (shared by both `&str` and borrowed `Rope::chunks()`), handling
/// `\r\n` pairs that straddle a chunk boundary.
fn lf_offset_to_raw_chunks<'a>(
    chunks: impl IntoIterator<Item = &'a [u8]>,
    lf_offset: usize,
) -> usize {
    let mut raw_idx = 0usize;
    let mut lf_idx = 0usize;
    let mut prev_was_cr = false;
    for bytes in chunks {
        let mut i = 0;
        if prev_was_cr {
            prev_was_cr = false;
            if bytes.first() == Some(&b'\n') {
                raw_idx += 1;
                i = 1;
                if lf_idx >= lf_offset {
                    return raw_idx;
                }
            }
        }
        while i < bytes.len() && lf_idx < lf_offset {
            if bytes[i] == b'\r' {
                lf_idx += 1;
                if i + 1 < bytes.len() {
                    if bytes[i + 1] == b'\n' {
                        raw_idx += 2;
                        i += 2;
                    } else {
                        raw_idx += 1;
                        i += 1;
                    }
                } else {
                    raw_idx += 1;
                    i += 1;
                    prev_was_cr = true;
                }
            } else {
                raw_idx += 1;
                lf_idx += 1;
                i += 1;
            }
        }
        if lf_idx >= lf_offset && !prev_was_cr {
            return raw_idx;
        }
    }
    raw_idx
}

pub(crate) fn lf_range_to_raw(raw: &str, range: Range<usize>) -> Range<usize> {
    let start = lf_offset_to_raw(raw, range.start);
    let end = lf_offset_to_raw(raw, range.end).max(start);
    start..end
}

/// Maps sorted, non-decreasing LF byte ranges back to raw byte ranges in a
/// single O(N + M) forward scan over `raw`.
pub(crate) fn map_sorted_lf_ranges_to_raw(raw: &str, ranges: &[Range<usize>]) -> Vec<Range<usize>> {
    if ranges.is_empty() {
        return Vec::new();
    }
    if !raw.contains('\r') {
        let len = raw.len();
        return ranges
            .iter()
            .map(|r| {
                let start = r.start.min(len);
                let end = r.end.min(len).max(start);
                start..end
            })
            .collect();
    }

    let bytes = raw.as_bytes();
    let mut raw_idx = 0usize;
    let mut lf_idx = 0usize;
    let mut advance_to = |target_lf: usize| -> usize {
        if target_lf < lf_idx {
            raw_idx = 0;
            lf_idx = 0;
        }
        while raw_idx < bytes.len() && lf_idx < target_lf {
            if bytes[raw_idx] == b'\r' && bytes.get(raw_idx + 1) == Some(&b'\n') {
                raw_idx += 2;
                lf_idx += 1;
            } else {
                raw_idx += 1;
                lf_idx += 1;
            }
        }
        raw_idx
    };

    let mut out = Vec::with_capacity(ranges.len());
    for r in ranges {
        let start = advance_to(r.start);
        let end = advance_to(r.end).max(start);
        out.push(start..end);
    }
    out
}

/// Smallest `(old_range, new_slice)` turning `old` into `new` on UTF-8 char boundaries.
pub(crate) fn minimal_replacement<'a>(old: &str, new: &'a str) -> (Range<usize>, &'a str) {
    let mut prefix = old
        .bytes()
        .zip(new.bytes())
        .take_while(|(a, b)| a == b)
        .count();
    while !(old.is_char_boundary(prefix) && new.is_char_boundary(prefix)) {
        prefix -= 1;
    }
    let rem_old = &old[prefix..];
    let rem_new = &new[prefix..];
    let mut suffix = rem_old
        .bytes()
        .rev()
        .zip(rem_new.bytes().rev())
        .take_while(|(a, b)| a == b)
        .count();
    while !(rem_old.is_char_boundary(rem_old.len() - suffix)
        && rem_new.is_char_boundary(rem_new.len() - suffix))
    {
        suffix -= 1;
    }
    let range = prefix..old.len() - suffix;
    (range, &new[prefix..new.len() - suffix])
}

/// Absolute overlay element rendered right after `Editor` in the same frame so
/// it reads the freshly laid-out `EditorState` geometry (zero 1-frame lag).
///
/// Draws a 1-character monospace cell block (or Replace underline) on regular
/// characters, wide Unicode characters, tabs, and empty lines (`""`, `"\n\n"`,
/// blank middle/trailing lines), clips cleanly to the text viewport excluding
/// the line-number gutter, and disappears when unfocused or scrolled out of view.
pub struct VimBlockCursor {
    editor: Entity<EditorState>,
    spec: VimCursorSpec,
    cursor_color: Hsla,
    glyph_color: Hsla,
}

impl VimBlockCursor {
    pub fn new(
        editor: Entity<EditorState>,
        spec: VimCursorSpec,
        cursor_color: Hsla,
        glyph_color: Hsla,
    ) -> Self {
        Self {
            editor,
            spec,
            cursor_color,
            glyph_color,
        }
    }
}

pub struct PaintedBlockCursor {
    bounds: Bounds<Pixels>,
    clip_bounds: Bounds<Pixels>,
    line_height: Pixels,
    shaped_glyph: Option<ShapedLine>,
}

impl IntoElement for VimBlockCursor {
    type Element = Self;

    fn into_element(self) -> Self::Element {
        self
    }
}

impl Element for VimBlockCursor {
    type RequestLayoutState = ();
    type PrepaintState = Option<PaintedBlockCursor>;

    fn id(&self) -> Option<ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static std::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&gpui::InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, Self::RequestLayoutState) {
        let mut style = Style::default();
        style.position = Position::Absolute;
        style.size.width = relative(1.0).into();
        style.size.height = relative(1.0).into();
        (window.request_layout(style, [], cx), ())
    }

    fn prepaint(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&gpui::InspectorElementId>,
        _bounds: Bounds<Pixels>,
        _request_layout: &mut Self::RequestLayoutState,
        window: &mut Window,
        cx: &mut App,
    ) -> Self::PrepaintState {
        let state = self.editor.read(cx);
        if !state.focus_handle(cx).is_focused(window) || !window.is_window_active() {
            return None;
        }

        let line_height = state.line_height()?;
        let last_bounds = state.text_bounds()?;
        let input_bounds = state.input_bounds();
        if line_height <= px(0.0)
            || input_bounds.size.width <= px(0.0)
            || input_bounds.size.height <= px(0.0)
        {
            return None;
        }

        let rope = state.text();
        let raw_offset = match self.spec.visual_head_lf {
            Some(lf_head) => lf_offset_to_raw_chunks(rope.chunks().map(str::as_bytes), lf_head),
            None => state.cursor(),
        };
        let offset = rope.floor_char_boundary(raw_offset.min(rope.len()));
        let start_bounds = state.range_to_bounds(&(offset..offset))?;

        // Exclude the line-number gutter from the cursor clip mask so horizontal
        // scrolling never lets the block cursor paint over line numbers.
        let line_row = rope.offset_to_point(offset).row;
        let line_start = rope.line_start_offset(line_row);
        let line_number_width = state
            .range_to_bounds(&(line_start..line_start))
            .map(|b| (b.origin.x - last_bounds.origin.x).max(px(0.0)))
            .unwrap_or(px(0.0));
        let text_viewport = Bounds::new(
            point(
                input_bounds.origin.x + line_number_width,
                input_bounds.origin.y,
            ),
            size(
                (input_bounds.size.width - line_number_width).max(px(0.0)),
                input_bounds.size.height,
            ),
        );
        let clip_bounds = text_viewport.intersect(&window.content_mask().bounds);
        if clip_bounds.is_empty() {
            return None;
        }

        let text_style = window.text_style();
        let font = text_style.font();
        let font_size = text_style.font_size.to_pixels(window.rem_size());
        let font_id = window.text_system().resolve_font(&font);
        let cell_width = window
            .text_system()
            .layout_width(font_id, font_size, ' ')
            .max(px(1.0));

        let ch = rope.char_at(offset);
        let (cell_w, shaped_glyph) = match ch {
            None | Some('\n') | Some('\r') | Some('\t') => (cell_width, None),
            Some(c) => {
                let char_end = offset + c.len_utf8();
                let shaped = if self.spec.shape == VimCursorShape::Block
                    && self.cursor_color.a >= 0.85
                    && c != ' '
                {
                    let mut utf8 = [0u8; 4];
                    let char_str: SharedString = c.encode_utf8(&mut utf8).to_owned().into();
                    let run = TextRun {
                        len: char_str.len(),
                        font: font.clone(),
                        color: self.glyph_color,
                        background_color: None,
                        underline: None,
                        strikethrough: None,
                    };
                    Some(
                        window
                            .text_system()
                            .shape_line(char_str, font_size, &[run], None),
                    )
                } else {
                    None
                };
                // Guard against soft-wrap boundaries where `char_end` sits on
                // the next visual row (producing a 2-row bounding box).
                let measured_w = state
                    .range_to_bounds(&(offset..char_end))
                    .filter(|b| b.size.height <= line_height * 1.25 && b.size.width > px(0.0))
                    .map(|b| b.size.width)
                    .or_else(|| shaped.as_ref().map(|s| s.width).filter(|w| *w > px(0.0)))
                    .unwrap_or_else(|| {
                        window
                            .text_system()
                            .layout_width(font_id, font_size, c)
                            .max(cell_width)
                    })
                    .max(cell_width);
                (measured_w, shaped)
            }
        };

        let cursor_bounds = match self.spec.shape {
            VimCursorShape::Block => Bounds::new(start_bounds.origin, size(cell_w, line_height)),
            VimCursorShape::Underline => {
                let h = (line_height * 0.2).max(px(2.0)).min(line_height);
                Bounds::new(
                    point(
                        start_bounds.origin.x,
                        start_bounds.origin.y + line_height - h,
                    ),
                    size(cell_w, h),
                )
            }
        };
        if !cursor_bounds.intersects(&clip_bounds) {
            return None;
        }

        Some(PaintedBlockCursor {
            bounds: cursor_bounds,
            clip_bounds,
            line_height,
            shaped_glyph,
        })
    }

    fn paint(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&gpui::InspectorElementId>,
        _bounds: Bounds<Pixels>,
        _request_layout: &mut Self::RequestLayoutState,
        prepaint: &mut Self::PrepaintState,
        window: &mut Window,
        cx: &mut App,
    ) {
        let Some(painted) = prepaint.as_ref() else {
            return;
        };
        window.with_content_mask(
            Some(ContentMask {
                bounds: painted.clip_bounds,
            }),
            |window| {
                window.paint_quad(fill(painted.bounds, self.cursor_color));
                if let Some(shaped) = &painted.shaped_glyph {
                    let _ = shaped.paint(
                        painted.bounds.origin,
                        painted.line_height,
                        TextAlign::Left,
                        None,
                        window,
                        cx,
                    );
                }
            },
        );
    }
}

#[cfg(test)]
mod unit_tests {
    use super::*;

    #[test]
    fn crlf_offset_round_trips() {
        let raw = "first\r\nsecond\r\nthird";
        let lf = raw_to_lf(raw);
        assert_eq!(lf, "first\nsecond\nthird");
        assert_eq!(raw_offset_to_lf(raw, 0), 0);
        assert_eq!(raw_offset_to_lf(raw, 5), 5);
        assert_eq!(raw_offset_to_lf(raw, 6), 5); // between \r and \n
        assert_eq!(raw_offset_to_lf(raw, 7), 6); // 's'
        assert_eq!(lf_offset_to_raw(raw, 5), 5);
        assert_eq!(lf_offset_to_raw(raw, 6), 7);
        assert_eq!(lf_offset_to_raw(raw, 13), 15);
        let rope = gpui_base::input::Rope::from(raw);
        for lf_off in 0..=lf.len() {
            assert_eq!(
                lf_offset_to_raw_chunks(rope.chunks().map(str::as_bytes), lf_off),
                lf_offset_to_raw(raw, lf_off),
                "rope chunk conversion mismatch at lf_off={lf_off}"
            );
        }
        // Explicitly split CRLF across chunk boundaries (`"first\r"` + `"\nsecond\r"` + `"\nthird"`).
        let split_chunks = [b"first\r".as_slice(), b"\nsecond\r".as_slice(), b"\nthird".as_slice()];
        for lf_off in 0..=lf.len() {
            assert_eq!(
                lf_offset_to_raw_chunks(split_chunks, lf_off),
                lf_offset_to_raw(raw, lf_off),
                "split-CRLF chunk conversion mismatch at lf_off={lf_off}"
            );
        }
    }

    #[test]
    fn map_sorted_lf_ranges_handles_large_crlf_in_single_pass() {
        let mut raw = String::new();
        let mut lf_ranges = Vec::new();
        let mut lf_off = 0usize;
        for _ in 0..20_000 {
            raw.push_str("a\r\n");
            lf_ranges.push(lf_off..lf_off + 1);
            lf_off += 2;
        }
        let mapped = map_sorted_lf_ranges_to_raw(&raw, &lf_ranges);
        assert_eq!(mapped.len(), 20_000);
        assert_eq!(mapped[0], 0..1);
        assert_eq!(mapped[1], 3..4);
        assert_eq!(mapped[19_999], 59_997..59_998);
    }

    #[test]
    fn minimal_replacement_preserves_utf8_boundaries() {
        assert_eq!(
            minimal_replacement("hello world", "hello there world"),
            (6..6, "there ")
        );
        assert_eq!(minimal_replacement("aé", "aè"), (1..3, "è"));
        assert_eq!(minimal_replacement("same", "same"), (4..4, ""));
    }
}
