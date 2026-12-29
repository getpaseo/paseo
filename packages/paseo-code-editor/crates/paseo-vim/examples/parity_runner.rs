//! Differential parity runner: reads JSON Vim test cases on stdin, runs each
//! sequence through `paseo_vim::VimState`, and prints JSON results on stdout.

use std::borrow::Cow;
use std::io::{self, Read as _};
use std::ops::Range;

use paseo_vim::buffer::{ScrollAnchor, VimBuffer};
use paseo_vim::keymap::Key;
use paseo_vim::{AppCommand, Mode, Outcome, VimState};
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
struct Case {
    id: String,
    text: String,
    cursor: usize,
    keys: Vec<String>,
}

#[derive(Serialize)]
struct CaseResult {
    id: String,
    text: String,
    cursor: usize,
    mode: String,
    saved: usize,
}

#[derive(Default)]
struct ParityBuffer {
    text: String,
    sel: Range<usize>,
    undo: Vec<(String, Range<usize>)>,
    redo: Vec<(String, Range<usize>)>,
    /// Tracks whether the current batch (one Normal key or one Insert session)
    /// has already pushed a snapshot so multi-edit commands undo as one step.
    in_group: bool,
    group_dirty: bool,
}

impl ParityBuffer {
    fn new(text: String, cursor_utf16: usize) -> Self {
        let byte_pos = utf16_to_utf8(&text, cursor_utf16);
        Self {
            text,
            sel: byte_pos..byte_pos,
            ..Self::default()
        }
    }

    fn begin_group(&mut self) {
        self.in_group = true;
        self.group_dirty = false;
    }

    fn end_group(&mut self) {
        self.in_group = false;
        self.group_dirty = false;
    }

    fn record_before_edit(&mut self) {
        if self.in_group {
            if !self.group_dirty {
                self.undo.push((self.text.clone(), self.sel.clone()));
                self.redo.clear();
                self.group_dirty = true;
            }
        } else {
            self.undo.push((self.text.clone(), self.sel.clone()));
            self.redo.clear();
        }
    }
}

impl VimBuffer for ParityBuffer {
    fn text(&self) -> Cow<'_, str> {
        Cow::Borrowed(&self.text)
    }

    fn selection(&self) -> Range<usize> {
        self.sel.clone()
    }

    fn set_selection(&mut self, range: Range<usize>) {
        let len = self.text.len();
        self.sel = range.start.min(len)..range.end.min(len);
    }

    fn replace(&mut self, range: Range<usize>, text: &str) {
        self.record_before_edit();
        let len = self.text.len();
        let start = range.start.min(len);
        let end = range.end.min(len).max(start);
        self.text.replace_range(start..end, text);
        let new_end = start + text.len();
        self.sel = new_end..new_end;
    }

    fn transact(&mut self, f: &mut dyn FnMut(&mut dyn VimBuffer)) {
        let was_in_group = self.in_group;
        if !was_in_group {
            self.begin_group();
        }
        f(self);
        if !was_in_group {
            self.end_group();
        }
    }

    fn undo(&mut self) {
        if let Some((t, s)) = self.undo.pop() {
            self.redo.push((
                std::mem::replace(&mut self.text, t),
                std::mem::replace(&mut self.sel, s),
            ));
        }
    }

    fn redo(&mut self) {
        if let Some((t, s)) = self.redo.pop() {
            self.undo.push((
                std::mem::replace(&mut self.text, t),
                std::mem::replace(&mut self.sel, s),
            ));
        }
    }

    fn visible_lines(&self) -> Range<usize> {
        0..self.text.lines().count().max(1)
    }

    fn scroll_to_line(&mut self, _line: usize, _anchor: ScrollAnchor) {}
}

fn parse_vim_notation(token: &str) -> Key {
    if let Some(inner) = token.strip_prefix('<').and_then(|s| s.strip_suffix('>')) {
        if let Some(rest) = inner.strip_prefix("C-") {
            return Key::ctrl(&rest.to_ascii_lowercase());
        }
        if let Some(rest) = inner.strip_prefix("A-") {
            return Key {
                key: rest.to_ascii_lowercase(),
                ctrl: false,
                alt: true,
            };
        }
        let name = match inner {
            "Esc" => "escape",
            "CR" | "Enter" => "enter",
            "BS" => "backspace",
            "Tab" => "tab",
            "Space" => "space",
            "Del" => "delete",
            "Left" => "left",
            "Right" => "right",
            "Up" => "up",
            "Down" => "down",
            "Home" => "home",
            "End" => "end",
            other => other,
        };
        return Key::plain(name);
    }
    if token == " " {
        return Key::plain("space");
    }
    Key::plain(token)
}

fn utf16_to_utf8(text: &str, utf16_offset: usize) -> usize {
    let mut seen = 0usize;
    for (byte_idx, ch) in text.char_indices() {
        if seen >= utf16_offset {
            return byte_idx;
        }
        seen += ch.len_utf16();
    }
    text.len()
}

fn utf8_to_utf16(text: &str, byte_offset: usize) -> usize {
    let mut clamped = byte_offset.min(text.len());
    while clamped > 0 && !text.is_char_boundary(clamped) {
        clamped -= 1;
    }
    text[..clamped].encode_utf16().count()
}

fn mode_label(mode: Mode) -> &'static str {
    match mode {
        Mode::Normal | Mode::CommandLine => "NORMAL",
        Mode::Insert => "INSERT",
        Mode::Visual => "VISUAL",
        Mode::VisualLine => "VISUAL LINE",
        Mode::VisualBlock => "VISUAL BLOCK",
        Mode::Replace => "REPLACE",
    }
}

fn run_case(case: Case) -> CaseResult {
    let mut buf = ParityBuffer::new(case.text, case.cursor);
    // `macos = true` disables FrankMD's hardcoded Linux Ctrl passthrough so
    // `<C-v>` (Visual Block) and all standard Vim bindings match CodeMirror.
    let mut vim = VimState::new(true);
    let mut saved = 0usize;

    for raw_key in &case.keys {
        let key = parse_vim_notation(raw_key);
        let was_insert = vim.mode() == Mode::Insert;
        if !was_insert {
            buf.begin_group();
        }
        let outcome = vim.feed(&key, false, &mut buf);
        match outcome {
            Outcome::App(call) => {
                if matches!(call.command, AppCommand::Save | AppCommand::SaveAndClose) {
                    saved += 1;
                }
            }
            Outcome::PassThrough if vim.mode() == Mode::Insert => {
                let inserted = match key.key.as_str() {
                    "enter" => Some("\n".to_string()),
                    "tab" => Some("\t".to_string()),
                    "space" => Some(" ".to_string()),
                    "backspace" => {
                        let sel = buf.selection();
                        if !sel.is_empty() {
                            buf.replace(sel, "");
                        } else if sel.start > 0 {
                            let prev = buf.text[..sel.start]
                                .char_indices()
                                .next_back()
                                .map_or(0, |(i, _)| i);
                            buf.replace(prev..sel.start, "");
                        }
                        None
                    }
                    s if !key.ctrl && !key.alt && s.chars().count() == 1 => Some(s.to_string()),
                    _ => None,
                };
                if let Some(ch) = inserted {
                    let sel = buf.selection();
                    buf.replace(sel, &ch);
                }
            }
            _ => {}
        }
        if !was_insert {
            buf.end_group();
        }
    }

    let cursor_byte = if matches!(vim.mode(), Mode::Visual | Mode::VisualLine | Mode::VisualBlock) {
        buf.sel.end
    } else {
        buf.sel.start
    };

    CaseResult {
        id: case.id,
        text: buf.text.clone(),
        cursor: utf8_to_utf16(&buf.text, cursor_byte),
        mode: mode_label(vim.mode()).to_string(),
        saved,
    }
}

fn main() {
    let mut input = String::new();
    io::stdin()
        .read_to_string(&mut input)
        .expect("read stdin JSON");
    let cases: Vec<Case> = serde_json::from_str(&input).expect("parse parity test cases");
    let results: Vec<CaseResult> = cases.into_iter().map(run_case).collect();
    println!(
        "{}",
        serde_json::to_string(&results).expect("serialize parity results")
    );
}
