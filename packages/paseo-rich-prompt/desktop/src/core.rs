//! Pure prompt composer state, coordinate, key-capture, paste, and color helpers.
//!
//! Intentionally free of `gpui` and `react-native-gpui` dependencies so this module
//! can be shared with future hosts (such as NitroUI) and unit-tested directly.

use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};

pub const DEFAULT_PAD_X: f32 = 8.0;
pub const DEFAULT_PAD_Y: f32 = 6.0;
pub const DEFAULT_FONT_SIZE: f32 = 14.0;
pub const DEFAULT_LINE_HEIGHT: f32 = 20.0;
pub const MAX_PILL_WIDTH: f32 = 220.0;
pub const MIN_PILL_HEIGHT: f32 = 14.0;
pub const PILL_ICON_SIZE: f32 = 12.0;
pub const PILL_PADDING_X: f32 = 4.0;
pub const PILL_GAP: f32 = 4.0;
pub const PILL_RADIUS: f32 = 4.0;

/// Single source of truth for maximum pill width shared by layout and rendering.
/// Caps pills at `MAX_PILL_WIDTH` while never exceeding a narrower container.
pub fn clamp_pill_max_width(available_width: f32) -> f32 {
    available_width.max(0.0).min(MAX_PILL_WIDTH)
}

static PASTE_FILE_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PillKind {
    File,
    Command,
    Skill,
}

impl PillKind {
    pub fn from_token_id(id: &str) -> Self {
        if id.starts_with("file:") {
            Self::File
        } else if id.starts_with("command:") {
            Self::Command
        } else {
            Self::Skill
        }
    }

    pub fn from_kind_str(kind: &str) -> Self {
        match kind {
            "file" => Self::File,
            "command" => Self::Command,
            _ => Self::Skill,
        }
    }

    pub fn prefix(self) -> &'static str {
        match self {
            Self::File => "file",
            Self::Command => "command",
            Self::Skill => "skill",
        }
    }

    /// Encodes the declared `kind` prefix unconditionally so caller IDs stay opaque
    /// and can never override the pill's kind.
    pub fn encode_id(self, raw_id: &str) -> String {
        format!("{}:{raw_id}", self.prefix())
    }
}

/// JSON token descriptor passed across the JS <-> native boundary using UTF-16 offsets.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptTokenSpec {
    pub id: String,
    pub kind: String,
    pub label: String,
    pub text: String,
    #[serde(default)]
    pub title: Option<String>,
    pub start_utf16: usize,
    pub end_utf16: usize,
}

/// Validated inline token anchored by UTF-8 byte offsets into its owning source string.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedToken {
    pub range: Range<usize>,
    pub encoded_id: String,
    pub kind: PillKind,
    pub label: String,
    pub text: String,
    pub title: Option<String>,
}

impl ResolvedToken {
    /// Full path / tooltip label for this token.
    ///
    /// Uses the explicit `title` when provided. Otherwise unwraps file mentions
    /// (`@"dir/file.ts"` -> `dir/file.ts`) and falls back to `label`.
    pub fn display_title(&self) -> &str {
        if let Some(title) = self.title.as_deref() {
            if !title.is_empty() {
                return title;
            }
        }
        if self.kind == PillKind::File {
            if let Some(unquoted) = self
                .text
                .strip_prefix("@\"")
                .and_then(|rest| rest.strip_suffix('"'))
            {
                if !unquoted.is_empty() {
                    return unquoted;
                }
            }
            if let Some(unprefixed) = self.text.strip_prefix('@') {
                if !unprefixed.is_empty() {
                    return unprefixed;
                }
            }
        }
        &self.label
    }
}

/// Converts a UTF-16 code-unit offset to a UTF-8 byte boundary clamped to `text.len()`.
pub fn utf16_to_byte(text: &str, utf16_offset: usize) -> usize {
    let mut u16_acc = 0usize;
    for (byte_idx, ch) in text.char_indices() {
        if u16_acc >= utf16_offset {
            return byte_idx;
        }
        u16_acc += ch.len_utf16();
    }
    text.len()
}

/// Converts a UTF-8 byte offset (rounded down to a char boundary) to a UTF-16 offset.
pub fn byte_to_utf16(text: &str, byte_offset: usize) -> usize {
    let mut boundary = byte_offset.min(text.len());
    while boundary > 0 && !text.is_char_boundary(boundary) {
        boundary -= 1;
    }
    text[..boundary].encode_utf16().count()
}

/// Converts a UTF-16 `(start, end)` pair into an ordered UTF-8 byte range inside `text`.
pub fn utf16_selection_to_bytes(text: &str, start_utf16: i32, end_utf16: i32) -> Range<usize> {
    let s = utf16_to_byte(text, start_utf16.max(0) as usize);
    let e = utf16_to_byte(text, end_utf16.max(0) as usize);
    if s <= e { s..e } else { e..s }
}

/// Parses and validates JS token specs against `text`, discarding mismatched or overlapping spans.
pub fn resolve_tokens_json(text: &str, tokens_json: &str) -> Vec<ResolvedToken> {
    let trimmed = tokens_json.trim();
    if trimmed.is_empty() || trimmed == "[]" {
        return Vec::new();
    }
    let Ok(specs) = serde_json::from_str::<Vec<PromptTokenSpec>>(trimmed) else {
        return Vec::new();
    };
    let mut resolved = Vec::with_capacity(specs.len());
    for spec in specs {
        let start = utf16_to_byte(text, spec.start_utf16);
        let end = utf16_to_byte(text, spec.end_utf16);
        if start >= end || end > text.len() {
            continue;
        }
        if !text.is_char_boundary(start) || !text.is_char_boundary(end) {
            continue;
        }
        if &text[start..end] != spec.text.as_str() {
            continue;
        }
        let kind = PillKind::from_kind_str(&spec.kind);
        resolved.push(ResolvedToken {
            range: start..end,
            encoded_id: kind.encode_id(&spec.id),
            kind,
            label: spec.label,
            text: spec.text,
            title: spec.title,
        });
    }
    resolved.sort_by_key(|token| (token.range.start, token.range.end));
    let mut non_overlapping: Vec<ResolvedToken> = Vec::with_capacity(resolved.len());
    for token in resolved {
        if non_overlapping
            .last()
            .is_some_and(|prev| prev.range.end > token.range.start)
        {
            continue;
        }
        non_overlapping.push(token);
    }
    non_overlapping
}

/// A single-token splice detected when `replaceText` replaces one range with one pill plus
/// an optional plain trailing suffix (for example, autocomplete inserting `@"path.ts" `).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SingleTokenSplice {
    pub old_range: Range<usize>,
    pub token: ResolvedToken,
    pub trailing_text: String,
}

/// Returns the minimal char-boundary byte range in `old_text` and replacement slice in
/// `new_text` needed to transform `old_text` into `new_text`, or `None` when equal.
pub fn minimal_text_diff<'a>(old_text: &str, new_text: &'a str) -> Option<(Range<usize>, &'a str)> {
    if old_text == new_text {
        return None;
    }
    let prefix = common_char_prefix_len(old_text, new_text);
    let old_rem = &old_text[prefix..];
    let new_rem = &new_text[prefix..];
    let suffix = common_char_suffix_len(old_rem, new_rem);
    let old_end = old_text.len() - suffix;
    let new_end = new_text.len() - suffix;
    Some((prefix..old_end, &new_text[prefix..new_end]))
}

/// Like [`minimal_text_diff`], but expands the range to whole `old_tokens` boundaries so
/// `gpui-base`'s atomic token expansion never discards unchanged text inside an edited pill.
pub fn token_safe_text_diff<'a>(
    old_text: &str,
    old_tokens: &[ResolvedToken],
    new_text: &'a str,
) -> Option<(Range<usize>, &'a str)> {
    let (mut start, mut end) = minimal_text_diff(old_text, new_text).map(|(r, _)| (r.start, r.end))?;
    loop {
        let mut expanded = false;
        for tok in old_tokens {
            let overlaps = tok.range.start < end && start < tok.range.end
                || (start == end && tok.range.start < start && start < tok.range.end);
            if overlaps {
                let next_start = start.min(tok.range.start);
                let next_end = end.max(tok.range.end);
                if next_start != start || next_end != end {
                    start = next_start;
                    end = next_end;
                    expanded = true;
                }
            }
        }
        if !expanded {
            break;
        }
    }
    let suffix_len = old_text.len() - end;
    let new_end = new_text.len() - suffix_len;
    Some((start..end, &new_text[start..new_end]))
}

/// Detects whether transitioning from `(old_text, old_tokens)` to `(new_text, new_tokens)`
/// replaces a single range with exactly one new token and an optional plain suffix while
/// leaving every surviving token's span and metadata identical to `new_tokens`.
///
/// Using native `replace_range_with_token` (+ `insert` for the trailing suffix) inside an undo
/// group lets `gpui-base` record the token delta directly so both Undo and Redo restore the pill
/// with zero JS round-trip.
pub fn detect_single_token_splice(
    old_text: &str,
    old_tokens: &[ResolvedToken],
    new_text: &str,
    new_tokens: &[ResolvedToken],
) -> Option<SingleTokenSplice> {
    if old_text == new_text || new_tokens.is_empty() {
        return None;
    }

    let common_prefix = common_char_prefix_len(old_text, new_text);
    let old_rem = &old_text[common_prefix..];
    let new_rem = &new_text[common_prefix..];
    let common_suffix = common_char_suffix_len(old_rem, new_rem);

    let old_end = old_text.len() - common_suffix;
    let new_end = new_text.len() - common_suffix;

    let mut old_start = common_prefix;
    let mut new_start = common_prefix;

    let changed_tokens: Vec<&ResolvedToken> = new_tokens
        .iter()
        .filter(|tok| {
            tok.range.start < new_end && tok.range.end > new_start
                || (new_start == new_end && tok.range.end == new_start)
        })
        .collect();
    if changed_tokens.len() != 1 {
        return None;
    }
    let candidate = changed_tokens[0];

    // The candidate token may start before `common_prefix` (e.g. `@app` -> `@"src/app.ts"`
    // shares the `@` prefix). Pull both starts back together when the prefix matches identically.
    if candidate.range.start < new_start {
        let delta = new_start - candidate.range.start;
        if delta > old_start {
            return None;
        }
        old_start -= delta;
        new_start -= delta;
    }
    if candidate.range.start != new_start || candidate.range.end > new_end {
        return None;
    }

    let trailing_text = new_text[candidate.range.end..new_end].to_string();
    let delta = (new_end - new_start) as isize - (old_end - old_start) as isize;
    let mut expected: Vec<ResolvedToken> = Vec::with_capacity(old_tokens.len() + 1);
    for old_tok in old_tokens {
        if old_tok.range.end <= old_start {
            expected.push(old_tok.clone());
        } else if old_tok.range.start >= old_end {
            let shifted_start = (old_tok.range.start as isize + delta) as usize;
            let shifted_end = (old_tok.range.end as isize + delta) as usize;
            expected.push(ResolvedToken {
                range: shifted_start..shifted_end,
                encoded_id: old_tok.encoded_id.clone(),
                kind: old_tok.kind,
                label: old_tok.label.clone(),
                text: old_tok.text.clone(),
                title: old_tok.title.clone(),
            });
        }
    }
    expected.push(candidate.clone());
    expected.sort_by_key(|token| (token.range.start, token.range.end));
    if expected != new_tokens {
        return None;
    }

    Some(SingleTokenSplice {
        old_range: old_start..old_end,
        token: candidate.clone(),
        trailing_text,
    })
}

fn common_char_prefix_len(a: &str, b: &str) -> usize {
    let mut byte_len = 0;
    for (ca, cb) in a.chars().zip(b.chars()) {
        if ca != cb {
            break;
        }
        byte_len += ca.len_utf8();
    }
    byte_len
}

fn common_char_suffix_len(a: &str, b: &str) -> usize {
    let mut byte_len = 0;
    for (ca, cb) in a.chars().rev().zip(b.chars().rev()) {
        if ca != cb {
            break;
        }
        byte_len += ca.len_utf8();
    }
    byte_len
}

/// Declarative keys a caller may reserve for synchronous UI-thread interception.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ReservedKey {
    Enter,
    ModEnter,
    ArrowUp,
    ArrowDown,
    Tab,
    Escape,
}

impl ReservedKey {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "Enter" | "enter" => Some(Self::Enter),
            "Mod+Enter" | "mod+enter" => Some(Self::ModEnter),
            "ArrowUp" | "up" => Some(Self::ArrowUp),
            "ArrowDown" | "down" => Some(Self::ArrowDown),
            "Tab" | "tab" => Some(Self::Tab),
            "Escape" | "escape" => Some(Self::Escape),
            _ => None,
        }
    }
}

pub fn parse_reserved_keys(keys: &[String]) -> Vec<ReservedKey> {
    let mut parsed = Vec::with_capacity(keys.len());
    for raw in keys {
        if let Some(key) = ReservedKey::parse(raw) {
            if !parsed.contains(&key) {
                parsed.push(key);
            }
        }
    }
    parsed
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct KeyInput<'a> {
    pub key: &'a str,
    pub shift: bool,
    pub alt: bool,
    pub ctrl: bool,
    pub meta: bool,
    pub is_macos: bool,
}

impl<'a> KeyInput<'a> {
    pub fn has_no_modifiers(&self) -> bool {
        !self.shift && !self.alt && !self.ctrl && !self.meta
    }

    pub fn is_secondary_only(&self) -> bool {
        if self.is_macos {
            self.meta && !self.ctrl && !self.alt && !self.shift
        } else {
            self.ctrl && !self.meta && !self.alt && !self.shift
        }
    }
}

/// Normalizes GPUI key names to the web/DOM `KeyboardEvent.key` vocabulary expected by callers.
pub fn canonical_event_key(gpui_key: &str) -> String {
    match gpui_key {
        "enter" => "Enter".to_string(),
        "up" => "ArrowUp".to_string(),
        "down" => "ArrowDown".to_string(),
        "tab" => "Tab".to_string(),
        "escape" => "Escape".to_string(),
        other => other.to_string(),
    }
}

/// Returns `true` when `input` matches either `reserve_enter` (for plain `Enter`) or any
/// declarative entry in `reserved_keys`. `Shift+Enter` is never captured.
pub fn should_capture_key(
    input: KeyInput<'_>,
    reserved_keys: &[ReservedKey],
    reserve_enter: bool,
) -> bool {
    let key = input.key;
    if reserve_enter && input.has_no_modifiers() && key.eq_ignore_ascii_case("enter") {
        return true;
    }
    for reserved in reserved_keys {
        let matches = match reserved {
            ReservedKey::Enter => input.has_no_modifiers() && key.eq_ignore_ascii_case("enter"),
            ReservedKey::ModEnter => {
                input.is_secondary_only() && key.eq_ignore_ascii_case("enter")
            }
            ReservedKey::ArrowUp => {
                input.has_no_modifiers() && (key == "up" || key == "ArrowUp")
            }
            ReservedKey::ArrowDown => {
                input.has_no_modifiers() && (key == "down" || key == "ArrowDown")
            }
            ReservedKey::Tab => input.has_no_modifiers() && key.eq_ignore_ascii_case("tab"),
            ReservedKey::Escape => input.has_no_modifiers() && key.eq_ignore_ascii_case("escape"),
        };
        if matches {
            return true;
        }
    }
    false
}

/// Returns `true` for the platform paste shortcut (`Cmd+V` on macOS, `Ctrl+V` elsewhere).
pub fn is_paste_key(input: KeyInput<'_>) -> bool {
    input.is_secondary_only() && input.key.eq_ignore_ascii_case("v")
}

/// Pre-composition editor state captured when IME composition starts so cancelling (`""`) over
/// a selected pill/range restores the exact original text, tokens, and selection.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PreCompositionSnapshot {
    pub text: String,
    pub tokens: Vec<ResolvedToken>,
    pub selection: Range<usize>,
}

/// Returns `true` when `gpui-base`'s empty IME cancel (`replace_and_mark_text_in_range(None, "", None)`)
/// deleted the pre-composition selected range and collapsed the caret to `pre.selection.start`.
pub fn is_ime_cancel_deletion(
    pre: &PreCompositionSnapshot,
    post_text: &str,
    post_selection: &Range<usize>,
) -> bool {
    if pre.selection.is_empty() {
        return false;
    }
    if post_selection.start != pre.selection.start || post_selection.end != pre.selection.start {
        return false;
    }
    let Some(expected_len) = pre.text.len().checked_sub(pre.selection.len()) else {
        return false;
    };
    if post_text.len() != expected_len {
        return false;
    }
    post_text.starts_with(&pre.text[..pre.selection.start])
        && post_text.ends_with(&pre.text[pre.selection.end..])
}

/// Tracks in-flight paste delegation to JS so stale `applyPaste` replies are dropped cleanly.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PendingPaste {
    pub seq: i32,
    pub doc_revision: u64,
    pub doc_text: String,
    pub doc_selection: Range<usize>,
}

impl PendingPaste {
    pub fn matches(
        &self,
        paste_seq: i32,
        current_revision: u64,
        current_text: &str,
        current_selection: &Range<usize>,
    ) -> bool {
        self.seq == paste_seq
            && self.doc_revision == current_revision
            && self.doc_text == current_text
            && &self.doc_selection == current_selection
    }
}

/// Metadata matching `PromptLocalFile` (`uri`, `fileName`, `fileSize`, `type`).
/// Serialized directly across the JS <-> native bridge so the field list has one owner.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PastedLocalFile {
    pub uri: String,
    pub file_name: String,
    pub file_size: f64,
    #[serde(rename = "type")]
    pub mime_type: String,
}

pub fn mime_type_for_path(path: &Path) -> &'static str {
    let Some(ext) = path.extension().and_then(|s| s.to_str()) else {
        return "application/octet-stream";
    };
    match ext.to_ascii_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "tif" | "tiff" => "image/tiff",
        "svg" => "image/svg+xml",
        "heic" => "image/heic",
        "pdf" => "application/pdf",
        "txt" | "log" => "text/plain",
        "md" | "markdown" => "text/markdown",
        "json" => "application/json",
        "csv" => "text/csv",
        _ => "application/octet-stream",
    }
}

pub fn local_file_from_path(path: &Path) -> PastedLocalFile {
    let file_name = path
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string_lossy().into_owned());
    let file_size = std::fs::metadata(path).map(|m| m.len() as f64).unwrap_or(0.0);
    PastedLocalFile {
        uri: path_to_file_uri(path),
        file_name,
        file_size,
        mime_type: mime_type_for_path(path).to_string(),
    }
}

pub fn path_to_file_uri(path: &Path) -> String {
    let raw = path.to_string_lossy();
    let mut out = String::from("file://");
    for byte in raw.as_bytes() {
        if byte.is_ascii_alphanumeric()
            || matches!(byte, b'/' | b'-' | b'_' | b'.' | b'~' | b':')
        {
            out.push(*byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// Writes raw clipboard image bytes into a unique temp file under `base_dir` and returns its
/// `PastedLocalFile` descriptor.
pub fn write_temp_clipboard_image(
    base_dir: &Path,
    bytes: &[u8],
    extension: &str,
    mime_type: &str,
) -> std::io::Result<(PathBuf, PastedLocalFile)> {
    std::fs::create_dir_all(base_dir)?;
    let seq = PASTE_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let file_name = format!("paseo-paste-{pid}-{seq}.{extension}");
    let path = base_dir.join(&file_name);
    std::fs::write(&path, bytes)?;
    let file = PastedLocalFile {
        uri: path_to_file_uri(&path),
        file_name,
        file_size: bytes.len() as f64,
        mime_type: mime_type.to_string(),
    };
    Ok((path, file))
}

pub fn default_paste_temp_dir() -> PathBuf {
    std::env::temp_dir().join("paseo-rich-prompt-paste")
}

/// Computes `(min_rows, max_rows)` for `TextareaState::auto_grow` from pixel bounds.
pub fn compute_row_bounds(
    min_height: f32,
    max_height: f32,
    line_height: f32,
    pad_y: f32,
) -> (usize, usize) {
    let lh = line_height.max(1.0);
    let min_rows = ((min_height - pad_y * 2.0) / lh).floor().max(1.0) as usize;
    let max_rows = ((max_height - pad_y * 2.0) / lh)
        .floor()
        .max(min_rows as f32) as usize;
    (min_rows, max_rows)
}

/// Computes the editor's intrinsic height from its wrapped row count.
pub fn compute_intrinsic_height(
    wrap_rows: usize,
    line_height: f32,
    pad_y: f32,
    min_height: f32,
    max_height: f32,
    fullscreen: bool,
) -> f32 {
    let lh = line_height.max(1.0);
    let content_h = wrap_rows.max(1) as f32 * lh + pad_y * 2.0;
    if fullscreen {
        content_h.max(min_height)
    } else {
        let floor = min_height.max(lh + pad_y * 2.0);
        let ceil = max_height.max(floor);
        content_h.clamp(floor, ceil)
    }
}

/// Parses `#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`, `rgb(...)`, or `rgba(...)` into `[r, g, b, a]`.
pub fn parse_css_color(raw: &str) -> Option<[u8; 4]> {
    let s = raw.trim();
    if let Some(hex) = s.strip_prefix('#') {
        return parse_hex_bytes(hex);
    }
    if let Some(inner) = s.strip_prefix("rgba(").and_then(|v| v.strip_suffix(')')) {
        let parts: Vec<&str> = inner.split(',').map(str::trim).collect();
        if parts.len() != 4 {
            return None;
        }
        let r = parts[0].parse::<f32>().ok()?.clamp(0.0, 255.0).round() as u8;
        let g = parts[1].parse::<f32>().ok()?.clamp(0.0, 255.0).round() as u8;
        let b = parts[2].parse::<f32>().ok()?.clamp(0.0, 255.0).round() as u8;
        let a = (parts[3].parse::<f32>().ok()?.clamp(0.0, 1.0) * 255.0).round() as u8;
        return Some([r, g, b, a]);
    }
    if let Some(inner) = s.strip_prefix("rgb(").and_then(|v| v.strip_suffix(')')) {
        let parts: Vec<&str> = inner.split(',').map(str::trim).collect();
        if parts.len() != 3 {
            return None;
        }
        let r = parts[0].parse::<f32>().ok()?.clamp(0.0, 255.0).round() as u8;
        let g = parts[1].parse::<f32>().ok()?.clamp(0.0, 255.0).round() as u8;
        let b = parts[2].parse::<f32>().ok()?.clamp(0.0, 255.0).round() as u8;
        return Some([r, g, b, 255]);
    }
    None
}

fn parse_hex_bytes(hex: &str) -> Option<[u8; 4]> {
    let b = hex.as_bytes();
    let nibble = |c: u8| -> Option<u8> {
        match c {
            b'0'..=b'9' => Some(c - b'0'),
            b'a'..=b'f' => Some(c - b'a' + 10),
            b'A'..=b'F' => Some(c - b'A' + 10),
            _ => None,
        }
    };
    let pair = |hi: u8, lo: u8| Some((nibble(hi)? << 4) | nibble(lo)?);
    match b.len() {
        3 => Some([
            pair(b[0], b[0])?,
            pair(b[1], b[1])?,
            pair(b[2], b[2])?,
            255,
        ]),
        4 => Some([
            pair(b[0], b[0])?,
            pair(b[1], b[1])?,
            pair(b[2], b[2])?,
            pair(b[3], b[3])?,
        ]),
        6 => Some([
            pair(b[0], b[1])?,
            pair(b[2], b[3])?,
            pair(b[4], b[5])?,
            255,
        ]),
        8 => Some([
            pair(b[0], b[1])?,
            pair(b[2], b[3])?,
            pair(b[4], b[5])?,
            pair(b[6], b[7])?,
        ]),
        _ => None,
    }
}
