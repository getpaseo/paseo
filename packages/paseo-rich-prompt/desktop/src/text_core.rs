//! Pure read-only prompt text segmentation, inline-flow layout, selection, copy, and
//! Chat Find highlight expansion helpers.
//!
//! Intentionally free of `gpui` and `react-native-gpui` dependencies so this module can
//! be shared with future hosts (such as NitroUI) and unit-tested deterministically.

use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::ops::Range;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};

use crate::core::{
    MAX_PILL_WIDTH, PILL_GAP, PILL_ICON_SIZE, PILL_PADDING_X, PillKind, ResolvedToken,
    clamp_pill_max_width, utf16_to_byte,
};

/// JSON highlight range passed from JS Chat Find using UTF-16 offsets into raw `source`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HighlightRangeSpec {
    pub start_utf16: usize,
    pub end_utf16: usize,
}

/// Validated highlight range in UTF-8 byte offsets of raw `source`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HighlightSpan {
    pub range: Range<usize>,
    pub active: bool,
}

/// Visual highlight state for a pill or text sub-span.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RunHighlight {
    None,
    Match,
    ActiveMatch,
    Selected,
}

impl RunHighlight {
    fn priority(self) -> u8 {
        match self {
            Self::None => 0,
            Self::Match => 1,
            Self::ActiveMatch => 2,
            Self::Selected => 3,
        }
    }
}

/// Ordered partition of raw `source` into plain verbatim text and atomic pills.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PromptSegment {
    Text { range: Range<usize> },
    Pill { token_index: usize, range: Range<usize> },
}

/// Text shaping abstraction so layout and hit-testing run identically against GPUI's
/// `TextSystem`, `rn-gpui`'s layout-thread `measure_text`, or deterministic test grids.
pub trait TextMeasurer {
    /// Horizontal advance width of single-line `text` (preserving whitespace width).
    fn measure_advance(&self, text: &str) -> f32;
    /// UTF-8 byte offset inside `text` closest to local horizontal coordinate `x`.
    fn closest_byte_index(&self, text: &str, x: f32) -> usize;
    /// Local horizontal coordinate for UTF-8 `byte_offset` inside `text`.
    fn x_for_byte_index(&self, text: &str, byte_offset: usize) -> f32;
}

/// Fast line-wrapping & character-advance backend used on the GPUI path so plain-text
/// lines wrap in O(N) with zero full-line shaping calls while inline pills still receive
/// exact shaped placement.
pub trait LineWrapBackend {
    /// Returns soft-wrap byte boundaries relative to `line` for a hard line with no pills,
    /// matching GPUI's `LineWrapper::wrap_line` (`IndentAdjustment::NoIndent`).
    fn wrap_plain_line(&mut self, line: &str, max_width: f32) -> Vec<usize>;
    /// Sums cached per-character advances for `text` without full-line shaping.
    fn measure_chars_width(&mut self, text: &str) -> f32;
    /// Exact shaped advance width used right before an inline pill and for pill labels.
    fn measure_exact_advance(&self, text: &str) -> f32;
}

/// Returns the half-open slice of uniform-height lines intersecting `[mask_top, mask_bottom]`.
pub fn visible_line_range(
    line_count: usize,
    line_height: f32,
    origin_y: f32,
    mask_top: f32,
    mask_bottom: f32,
) -> Range<usize> {
    let has_lines = line_count > 0;
    let has_valid_line_height = line_height.is_finite() && line_height > 0.0;
    let has_valid_mask = origin_y.is_finite()
        && mask_top.is_finite()
        && mask_bottom.is_finite()
        && mask_bottom > mask_top;
    if !has_lines || !has_valid_line_height || !has_valid_mask {
        return 0..0;
    }
    let rel_top = mask_top - origin_y;
    let rel_bottom = mask_bottom - origin_y;
    if rel_bottom <= 0.0 {
        return 0..0;
    }
    let first = (rel_top.max(0.0) / line_height).floor() as usize;
    let last = (rel_bottom / line_height).ceil() as usize;
    first.min(line_count)..last.min(line_count)
}

/// One positioned run on a wrapped visual line.
#[derive(Clone, Debug, PartialEq)]
pub enum LaidOutRun {
    Text {
        range: Range<usize>,
        x: f32,
        width: f32,
    },
    Pill {
        token_index: usize,
        range: Range<usize>,
        x: f32,
        width: f32,
        max_width: f32,
    },
}

impl LaidOutRun {
    pub fn range(&self) -> &Range<usize> {
        match self {
            Self::Text { range, .. } | Self::Pill { range, .. } => range,
        }
    }

    pub fn x(&self) -> f32 {
        match self {
            Self::Text { x, .. } | Self::Pill { x, .. } => *x,
        }
    }

    pub fn width(&self) -> f32 {
        match self {
            Self::Text { width, .. } | Self::Pill { width, .. } => *width,
        }
    }
}

/// One visual line of height `height` (always exact `line_height`, never inflated by pills).
#[derive(Clone, Debug, PartialEq)]
pub struct LaidOutLine {
    pub runs: Vec<LaidOutRun>,
    pub start_offset: usize,
    pub width: f32,
    pub y: f32,
    pub height: f32,
}

/// Complete laid-out read-only prompt used by both `measure` and `render`.
#[derive(Clone, Debug)]
pub struct LaidOutPrompt {
    pub source: Arc<str>,
    pub tokens: Vec<ResolvedToken>,
    pub content_hash: u64,
    pub lines: Arc<[LaidOutLine]>,
    pub width: f32,
    pub height: f32,
    /// Highlight spans already expanded to full pill boundaries.
    pub highlights: Vec<HighlightSpan>,
}

/// A horizontal highlight span inside a laid-out text run (coordinates relative to run `x`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TextHighlightSlice {
    pub x: f32,
    pub width: f32,
    pub kind: RunHighlight,
}

pub fn prompt_content_hash(source: &str, tokens: &[ResolvedToken]) -> u64 {
    let mut hasher = DefaultHasher::new();
    source.hash(&mut hasher);
    for tok in tokens {
        tok.range.start.hash(&mut hasher);
        tok.range.end.hash(&mut hasher);
        tok.encoded_id.hash(&mut hasher);
        tok.label.hash(&mut hasher);
        tok.text.hash(&mut hasher);
        tok.title.hash(&mut hasher);
    }
    hasher.finish()
}

/// Partitions `source` into verbatim text segments and atomic pill segments covering 100% of bytes.
pub fn build_segments(source: &str, tokens: &[ResolvedToken]) -> Vec<PromptSegment> {
    let mut segments = Vec::new();
    let mut cursor = 0usize;
    for (token_index, tok) in tokens.iter().enumerate() {
        let start = tok.range.start;
        let end = tok.range.end;
        if start < cursor || start >= end || end > source.len() {
            continue;
        }
        if !source.is_char_boundary(start) || !source.is_char_boundary(end) {
            continue;
        }
        if start > cursor {
            segments.push(PromptSegment::Text {
                range: cursor..start,
            });
        }
        segments.push(PromptSegment::Pill {
            token_index,
            range: start..end,
        });
        cursor = end;
    }
    if cursor < source.len() {
        segments.push(PromptSegment::Text {
            range: cursor..source.len(),
        });
    }
    segments
}

/// Parses Chat Find highlight JSON (UTF-16 offsets) and expands any range overlapping a pill
/// so the entire pill highlights (matching web `promptMatchRanges`).
pub fn resolve_highlights_json(
    source: &str,
    tokens: &[ResolvedToken],
    highlights_json: &str,
    active_index: i32,
) -> Vec<HighlightSpan> {
    let trimmed = highlights_json.trim();
    if trimmed.is_empty() || trimmed == "[]" {
        return Vec::new();
    }
    let Ok(specs) = serde_json::from_str::<Vec<HighlightRangeSpec>>(trimmed) else {
        return Vec::new();
    };
    let mut raw = Vec::with_capacity(specs.len());
    for (raw_idx, spec) in specs.into_iter().enumerate() {
        let start = utf16_to_byte(source, spec.start_utf16);
        let end = utf16_to_byte(source, spec.end_utf16);
        if start >= end || end > source.len() {
            continue;
        }
        let active = active_index >= 0 && raw_idx == active_index as usize;
        raw.push(HighlightSpan {
            range: start..end,
            active,
        });
    }
    expand_highlights_to_pills(source.len(), tokens, &raw)
}

/// Expands validated byte-range highlights so any overlap with a pill covers the whole pill.
pub fn expand_highlights_to_pills(
    source_len: usize,
    tokens: &[ResolvedToken],
    raw_highlights: &[HighlightSpan],
) -> Vec<HighlightSpan> {
    let mut expanded = Vec::with_capacity(raw_highlights.len());
    for hl in raw_highlights {
        let mut start = hl.range.start.min(source_len);
        let mut end = hl.range.end.min(source_len);
        if start >= end {
            continue;
        }
        for tok in tokens {
            if tok.range.start < end && start < tok.range.end {
                start = start.min(tok.range.start);
                end = end.max(tok.range.end);
            }
        }
        expanded.push(HighlightSpan {
            range: start..end,
            active: hl.active,
        });
    }
    expanded.sort_by_key(|h| (h.range.start, h.range.end));
    expanded
}

/// Returns the Chat Find highlight state for `token_index` (`ActiveMatch` wins over `Match`).
pub fn pill_match_highlight(doc: &LaidOutPrompt, token_index: usize) -> RunHighlight {
    let Some(tok) = doc.tokens.get(token_index) else {
        return RunHighlight::None;
    };
    let mut found_match = false;
    for hl in &doc.highlights {
        if hl.range.start < tok.range.end && hl.range.end > tok.range.start {
            if hl.active {
                return RunHighlight::ActiveMatch;
            }
            found_match = true;
        }
    }
    if found_match {
        RunHighlight::Match
    } else {
        RunHighlight::None
    }
}

enum LayoutEngine<'a> {
    Measurer(&'a dyn TextMeasurer),
    Wrapper(&'a mut dyn LineWrapBackend),
}

impl LayoutEngine<'_> {
    fn measure_exact(&self, text: &str) -> f32 {
        match self {
            Self::Measurer(m) => m.measure_advance(text),
            Self::Wrapper(w) => w.measure_exact_advance(text),
        }
    }

    /// Pill label width must satisfy both shaped advance and GPUI `LineWrapper::truncate_line`'s
    /// unkerned char-width sum, ceiled to whole DIPs so Taffy layout rounding never spuriously
    /// triggers `text_ellipsis()` on kerning-tight labels such as `/plan` or `file.ts`.
    fn measure_pill_label(&mut self, text: &str) -> f32 {
        match self {
            Self::Measurer(m) => m.measure_advance(text).ceil(),
            Self::Wrapper(w) => {
                let exact = w.measure_exact_advance(text);
                let chars = w.measure_chars_width(text);
                exact.max(chars).ceil()
            }
        }
    }
}

/// Lays out `source` and `tokens` into exact `line_height` rows with inline pill wrapping
/// using a generic [`TextMeasurer`].
pub fn layout_prompt_text(
    source: &str,
    tokens: &[ResolvedToken],
    highlights: Vec<HighlightSpan>,
    line_height: f32,
    max_width: Option<f32>,
    measurer: &dyn TextMeasurer,
) -> LaidOutPrompt {
    let mut engine = LayoutEngine::Measurer(measurer);
    layout_prompt_text_inner(source, tokens, highlights, line_height, max_width, &mut engine)
}

/// Lays out `source` and `tokens` in O(N) using a [`LineWrapBackend`] (GPUI's
/// `LineWrapper` + cached char widths) with exact shaped refinement right before pills.
pub fn layout_prompt_text_with_wrapper(
    source: &str,
    tokens: &[ResolvedToken],
    highlights: Vec<HighlightSpan>,
    line_height: f32,
    max_width: Option<f32>,
    wrapper: &mut dyn LineWrapBackend,
) -> LaidOutPrompt {
    let mut engine = LayoutEngine::Wrapper(wrapper);
    layout_prompt_text_inner(source, tokens, highlights, line_height, max_width, &mut engine)
}

fn layout_prompt_text_inner(
    source: &str,
    tokens: &[ResolvedToken],
    highlights: Vec<HighlightSpan>,
    line_height: f32,
    max_width: Option<f32>,
    engine: &mut LayoutEngine<'_>,
) -> LaidOutPrompt {
    let lh = line_height.max(1.0);
    if source.is_empty() {
        return LaidOutPrompt {
            source: Arc::from(source),
            tokens: tokens.to_vec(),
            content_hash: prompt_content_hash(source, tokens),
            lines: Arc::from([]),
            width: 0.0,
            height: 0.0,
            highlights,
        };
    }

    let wrap_width = max_width.filter(|w| w.is_finite() && *w > 0.0);
    let max_pill_w = match wrap_width {
        Some(mw) => clamp_pill_max_width(mw),
        None => MAX_PILL_WIDTH,
    };

    let mut lines: Vec<LaidOutLine> = Vec::new();
    let mut current_runs: Vec<LaidOutRun> = Vec::new();
    let mut cursor_x = 0.0f32;
    let mut line_start_offset = 0usize;
    // Tracks unrefined char-sum line ends before exact shaping narrows a pre-pill run,
    // so `LaidOutPrompt.width` stays wide enough to reproduce the same line breaks.
    let mut min_wrap_width = 0.0f32;

    for segment in build_segments(source, tokens) {
        match segment {
            PromptSegment::Text { range } => {
                layout_text_segment(
                    source,
                    range,
                    wrap_width,
                    lh,
                    engine,
                    &mut lines,
                    &mut current_runs,
                    &mut cursor_x,
                    &mut line_start_offset,
                );
            }
            PromptSegment::Pill { token_index, range } => {
                // Refine the immediately preceding text run with one exact shaped advance
                // so inline pills stay sub-pixel flush with adjacent kerning pairs.
                if let Some(LaidOutRun::Text {
                    range: prev_range,
                    x: prev_x,
                    width: prev_w,
                }) = current_runs.last_mut()
                {
                    let unrefined_end = *prev_x + *prev_w;
                    let exact_w = engine.measure_exact(&source[prev_range.clone()]);
                    *prev_w = exact_w;
                    cursor_x = *prev_x + exact_w;
                    min_wrap_width = min_wrap_width.max(unrefined_end);
                }
                let tok = &tokens[token_index];
                let icon_w = if tok.kind == PillKind::File {
                    PILL_ICON_SIZE + PILL_GAP
                } else {
                    0.0
                };
                let label_w = engine.measure_pill_label(&tok.label);
                let pill_w = (PILL_PADDING_X * 2.0 + icon_w + label_w).min(max_pill_w);
                if let Some(mw) = wrap_width {
                    if !current_runs.is_empty() && cursor_x + pill_w > mw {
                        let next_start = range.start;
                        finish_line(
                            &mut lines,
                            &mut current_runs,
                            &mut cursor_x,
                            &mut line_start_offset,
                            next_start,
                            lh,
                        );
                    }
                }
                current_runs.push(LaidOutRun::Pill {
                    token_index,
                    range,
                    x: cursor_x,
                    width: pill_w,
                    max_width: max_pill_w,
                });
                cursor_x += pill_w;
            }
        }
    }
    finish_line(
        &mut lines,
        &mut current_runs,
        &mut cursor_x,
        &mut line_start_offset,
        source.len(),
        lh,
    );

    let max_line_w = lines
        .iter()
        .map(|line| line.width)
        .fold(min_wrap_width, f32::max);
    let width = match wrap_width {
        Some(mw) => max_line_w.min(mw),
        None => max_line_w,
    };
    let height = lines.len() as f32 * lh;

    let mut tokens_vec = tokens.to_vec();
    tokens_vec.shrink_to_fit();
    for line in &mut lines {
        line.runs.shrink_to_fit();
    }
    LaidOutPrompt {
        source: Arc::from(source),
        tokens: tokens_vec,
        content_hash: prompt_content_hash(source, tokens),
        lines: Arc::from(lines),
        width,
        height,
        highlights,
    }
}

#[allow(clippy::too_many_arguments)]
fn layout_text_segment(
    source: &str,
    range: Range<usize>,
    wrap_width: Option<f32>,
    line_height: f32,
    engine: &mut LayoutEngine<'_>,
    lines: &mut Vec<LaidOutLine>,
    current_runs: &mut Vec<LaidOutRun>,
    cursor_x: &mut f32,
    line_start_offset: &mut usize,
) {
    let mut part_start = range.start;
    while part_start < range.end {
        let slice = &source[part_start..range.end];
        let (part_end, has_newline) = match slice.find('\n') {
            Some(rel) => (part_start + rel, true),
            None => (range.end, false),
        };
        if part_end > part_start {
            match engine {
                LayoutEngine::Measurer(measurer) => {
                    layout_inline_text(
                        source,
                        part_start..part_end,
                        wrap_width,
                        line_height,
                        *measurer,
                        lines,
                        current_runs,
                        cursor_x,
                        line_start_offset,
                    );
                }
                LayoutEngine::Wrapper(wrapper) => {
                    layout_hard_line_with_wrapper(
                        source,
                        part_start..part_end,
                        wrap_width,
                        line_height,
                        *wrapper,
                        lines,
                        current_runs,
                        cursor_x,
                        line_start_offset,
                    );
                }
            }
        }
        if has_newline {
            let next_start = part_end + 1;
            finish_line(
                lines,
                current_runs,
                cursor_x,
                line_start_offset,
                next_start,
                line_height,
            );
            part_start = next_start;
        } else {
            break;
        }
    }
}

/// Returns `(end_byte_offset, is_whitespace)` for the next contiguous whitespace or
/// non-whitespace chunk starting at `pos` inside non-empty `slice[pos..]`.
fn next_text_chunk(slice: &str, pos: usize) -> (usize, bool) {
    let first = slice[pos..].chars().next().expect("non-empty slice");
    let is_space = first.is_whitespace();
    let mut end = pos + first.len_utf8();
    while end < slice.len() {
        let ch = slice[end..].chars().next().expect("valid boundary");
        if ch.is_whitespace() != is_space {
            break;
        }
        end += ch.len_utf8();
    }
    (end, is_space)
}

/// Outcome of scanning whitespace/word chunks across a slice against `max_width`.
enum FitStop {
    /// Every chunk fit on the current line and was appended to `current_runs`.
    End,
    /// A non-space chunk could not fit inline; any preceding chunks were flushed and
    /// the current line was finished when non-empty. Caller handles `chunk_range` and
    /// any remaining bytes.
    Wrap {
        chunk_range: Range<usize>,
        chunk_w: f32,
    },
}

/// Shared word/whitespace fitting rules used by both the GPUI post-pill continuation path
/// and the generic `TextMeasurer` fallback: trailing spaces stay on the current line, and
/// non-space chunks wrap when they exceed `max_width`.
#[allow(clippy::too_many_arguments)]
fn fit_chunks_until_wrap(
    source: &str,
    range: Range<usize>,
    max_width: f32,
    line_height: f32,
    measure_chunk: &mut dyn FnMut(&str) -> f32,
    lines: &mut Vec<LaidOutLine>,
    current_runs: &mut Vec<LaidOutRun>,
    cursor_x: &mut f32,
    line_start_offset: &mut usize,
) -> FitStop {
    let slice = &source[range.clone()];
    let mut pos = 0usize;
    let mut batch_w = 0.0f32;
    while pos < slice.len() {
        let (end, is_space) = next_text_chunk(slice, pos);
        let chunk_w = measure_chunk(&slice[pos..end]);
        if !is_space {
            let wrap_at = range.start + pos;
            let chunk_range = wrap_at..(range.start + end);
            let has_content = !current_runs.is_empty() || wrap_at > range.start;
            if has_content && *cursor_x + batch_w + chunk_w > max_width {
                if wrap_at > range.start {
                    push_text_run(current_runs, cursor_x, range.start..wrap_at, batch_w);
                }
                finish_line(
                    lines,
                    current_runs,
                    cursor_x,
                    line_start_offset,
                    wrap_at,
                    line_height,
                );
                return FitStop::Wrap {
                    chunk_range,
                    chunk_w,
                };
            }
            if !has_content && chunk_w > max_width {
                return FitStop::Wrap {
                    chunk_range,
                    chunk_w,
                };
            }
        }
        batch_w += chunk_w;
        pos = end;
    }
    if range.start < range.end {
        push_text_run(current_runs, cursor_x, range, batch_w);
    }
    FitStop::End
}

#[allow(clippy::too_many_arguments)]
fn layout_hard_line_with_wrapper(
    source: &str,
    range: Range<usize>,
    wrap_width: Option<f32>,
    line_height: f32,
    wrapper: &mut dyn LineWrapBackend,
    lines: &mut Vec<LaidOutLine>,
    current_runs: &mut Vec<LaidOutRun>,
    cursor_x: &mut f32,
    line_start_offset: &mut usize,
) {
    let Some(mw) = wrap_width else {
        let width = wrapper.measure_chars_width(&source[range.clone()]);
        push_text_run(current_runs, cursor_x, range, width);
        return;
    };

    let rem_start = if !current_runs.is_empty() {
        // Continuing a line after an inline pill: reuse the shared chunk/fit rules until
        // the first wrap, then hand the entire remainder to `wrap_plain_line` in O(N).
        match fit_chunks_until_wrap(
            source,
            range.clone(),
            mw,
            line_height,
            &mut |chunk| wrapper.measure_chars_width(chunk),
            lines,
            current_runs,
            cursor_x,
            line_start_offset,
        ) {
            FitStop::End => return,
            FitStop::Wrap { chunk_range, .. } => chunk_range.start,
        }
    } else {
        range.start
    };

    if rem_start >= range.end {
        return;
    }
    let line = &source[rem_start..range.end];
    let boundaries = wrapper.wrap_plain_line(line, mw);
    let mut prev = 0usize;
    for boundary in boundaries {
        if boundary <= prev || boundary >= line.len() || !line.is_char_boundary(boundary) {
            continue;
        }
        let slice_range = (rem_start + prev)..(rem_start + boundary);
        let slice_w = wrapper.measure_chars_width(&source[slice_range.clone()]);
        push_text_run(current_runs, cursor_x, slice_range, slice_w);
        finish_line(
            lines,
            current_runs,
            cursor_x,
            line_start_offset,
            rem_start + boundary,
            line_height,
        );
        prev = boundary;
    }
    if prev < line.len() {
        let tail_range = (rem_start + prev)..range.end;
        let tail_w = wrapper.measure_chars_width(&source[tail_range.clone()]);
        push_text_run(current_runs, cursor_x, tail_range, tail_w);
    }
}

#[allow(clippy::too_many_arguments)]
fn layout_inline_text(
    source: &str,
    range: Range<usize>,
    wrap_width: Option<f32>,
    line_height: f32,
    measurer: &dyn TextMeasurer,
    lines: &mut Vec<LaidOutLine>,
    current_runs: &mut Vec<LaidOutRun>,
    cursor_x: &mut f32,
    line_start_offset: &mut usize,
) {
    let Some(mw) = wrap_width else {
        let width = measurer.measure_advance(&source[range.clone()]);
        push_text_run(current_runs, cursor_x, range, width);
        return;
    };

    let mut start = range.start;
    while start < range.end {
        match fit_chunks_until_wrap(
            source,
            start..range.end,
            mw,
            line_height,
            &mut |chunk| measurer.measure_advance(chunk),
            lines,
            current_runs,
            cursor_x,
            line_start_offset,
        ) {
            FitStop::End => break,
            FitStop::Wrap {
                chunk_range,
                chunk_w,
            } => {
                if chunk_w > mw {
                    // Single word exceeds container width: hard-wrap at char boundaries.
                    layout_oversized_word(
                        source,
                        chunk_range.clone(),
                        mw,
                        line_height,
                        measurer,
                        lines,
                        current_runs,
                        cursor_x,
                        line_start_offset,
                    );
                } else {
                    push_text_run(current_runs, cursor_x, chunk_range.clone(), chunk_w);
                }
                start = chunk_range.end;
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn layout_oversized_word(
    source: &str,
    range: Range<usize>,
    max_width: f32,
    line_height: f32,
    measurer: &dyn TextMeasurer,
    lines: &mut Vec<LaidOutLine>,
    current_runs: &mut Vec<LaidOutRun>,
    cursor_x: &mut f32,
    line_start_offset: &mut usize,
) {
    let char_ends: Vec<usize> = source[range.clone()]
        .char_indices()
        .map(|(rel, ch)| range.start + rel + ch.len_utf8())
        .collect();
    let mut idx = 0usize;
    let mut seg_start = range.start;
    while idx < char_ends.len() {
        let avail = (max_width - *cursor_x).max(0.0);
        let rem = char_ends.len() - idx;
        let first_w = measurer.measure_advance(&source[seg_start..char_ends[idx]]);
        let (seg_end, seg_w) = if first_w > avail || rem == 1 {
            // Always consume at least one character to guarantee forward progress.
            let end = char_ends[idx];
            idx += 1;
            (end, first_w)
        } else {
            // Galloping + binary search: O(log k) <= O(log W) calls per visual line.
            let mut lo = 0usize;
            let mut lo_w = first_w;
            let mut step = 1usize;
            let mut hi = 0usize;
            let mut hi_overflows = false;
            loop {
                let next = lo + step;
                if next >= rem {
                    let last = rem - 1;
                    if last == lo {
                        break;
                    }
                    let last_w =
                        measurer.measure_advance(&source[seg_start..char_ends[idx + last]]);
                    if last_w <= avail {
                        lo = last;
                        lo_w = last_w;
                    } else {
                        hi = last;
                        hi_overflows = true;
                    }
                    break;
                }
                let w = measurer.measure_advance(&source[seg_start..char_ends[idx + next]]);
                if w <= avail {
                    lo = next;
                    lo_w = w;
                    step *= 2;
                } else {
                    hi = next;
                    hi_overflows = true;
                    break;
                }
            }
            if hi_overflows {
                while lo + 1 < hi {
                    let mid = lo + (hi - lo) / 2;
                    let w = measurer.measure_advance(&source[seg_start..char_ends[idx + mid]]);
                    if w <= avail {
                        lo = mid;
                        lo_w = w;
                    } else {
                        hi = mid;
                    }
                }
            }
            let end = char_ends[idx + lo];
            idx += lo + 1;
            (end, lo_w)
        };
        push_text_run(current_runs, cursor_x, seg_start..seg_end, seg_w);
        seg_start = seg_end;
        if idx < char_ends.len() {
            finish_line(
                lines,
                current_runs,
                cursor_x,
                line_start_offset,
                seg_start,
                line_height,
            );
        }
    }
}

fn push_text_run(
    current_runs: &mut Vec<LaidOutRun>,
    cursor_x: &mut f32,
    range: Range<usize>,
    chunk_w: f32,
) {
    if range.is_empty() {
        return;
    }
    if let Some(LaidOutRun::Text {
        range: prev_range,
        x: prev_x,
        width: prev_w,
    }) = current_runs.last_mut()
    {
        if prev_range.end == range.start {
            prev_range.end = range.end;
            *prev_w += chunk_w;
            *cursor_x = *prev_x + *prev_w;
            return;
        }
    }
    let x = *cursor_x;
    current_runs.push(LaidOutRun::Text {
        range,
        x,
        width: chunk_w,
    });
    *cursor_x = x + chunk_w;
}

fn finish_line(
    lines: &mut Vec<LaidOutLine>,
    current_runs: &mut Vec<LaidOutRun>,
    cursor_x: &mut f32,
    line_start_offset: &mut usize,
    next_line_start: usize,
    line_height: f32,
) {
    let runs = std::mem::take(current_runs);
    let width = runs
        .last()
        .map_or(0.0, |run| run.x() + run.width());
    let y = lines.len() as f32 * line_height;
    lines.push(LaidOutLine {
        runs,
        start_offset: *line_start_offset,
        width,
        y,
        height: line_height,
    });
    *line_start_offset = next_line_start;
    *cursor_x = 0.0;
}

/// Computes highlight slices (selection + Chat Find) for a single laid-out text run.
pub fn text_run_highlights(
    source: &str,
    run_range: &Range<usize>,
    match_highlights: &[HighlightSpan],
    selection: Option<&Range<usize>>,
    measurer: &dyn TextMeasurer,
) -> Vec<TextHighlightSlice> {
    if run_range.is_empty() {
        return Vec::new();
    }
    let mut points = vec![run_range.start, run_range.end];
    for hl in match_highlights {
        if hl.range.start < run_range.end && hl.range.end > run_range.start {
            points.push(hl.range.start.max(run_range.start));
            points.push(hl.range.end.min(run_range.end));
        }
    }
    if let Some(sel) = selection {
        if sel.start < run_range.end && sel.end > run_range.start {
            points.push(sel.start.max(run_range.start));
            points.push(sel.end.min(run_range.end));
        }
    }
    points.sort_unstable();
    points.dedup();

    let run_text = &source[run_range.clone()];
    let mut slices: Vec<TextHighlightSlice> = Vec::new();
    for pair in points.windows(2) {
        let a = pair[0];
        let b = pair[1];
        if a >= b {
            continue;
        }
        let mut best = RunHighlight::None;
        for hl in match_highlights {
            if hl.range.start <= a && hl.range.end >= b {
                let candidate = if hl.active {
                    RunHighlight::ActiveMatch
                } else {
                    RunHighlight::Match
                };
                if candidate.priority() > best.priority() {
                    best = candidate;
                }
            }
        }
        if let Some(sel) = selection {
            if sel.start <= a && sel.end >= b && RunHighlight::Selected.priority() > best.priority()
            {
                best = RunHighlight::Selected;
            }
        }
        if best == RunHighlight::None {
            continue;
        }
        let x0 = measurer.x_for_byte_index(run_text, a - run_range.start);
        let x1 = measurer.x_for_byte_index(run_text, b - run_range.start);
        let width = (x1 - x0).max(0.0);
        if width <= 0.0 {
            continue;
        }
        if let Some(last) = slices.last_mut() {
            if last.kind == best && (last.x + last.width - x0).abs() < 0.01 {
                last.width = x1 - last.x;
                continue;
            }
        }
        slices.push(TextHighlightSlice {
            x: x0,
            width,
            kind: best,
        });
    }
    slices
}

/// Selection state shared by all `PaseoPromptTextView` instances in one renderer.
#[derive(Default)]
pub struct SelectionState {
    held: Mutex<Option<HeldSelection>>,
}

#[derive(Clone, Debug)]
struct HeldSelection {
    tag: i32,
    content_hash: u64,
    start: usize,
    end: usize,
    gesture: Option<Gesture>,
}

#[derive(Clone, Debug)]
struct Gesture {
    unit: SelectionUnit,
    origin: (usize, usize),
    origin_pill: Option<usize>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SelectionUnit {
    Character,
    Word,
    Line,
}

#[derive(Clone, Debug)]
enum HitPoint {
    Text {
        offset: usize,
    },
    Pill {
        token_index: usize,
        edge_offset: usize,
        range: Range<usize>,
    },
}

impl HitPoint {
    fn offset(&self) -> usize {
        match self {
            Self::Text { offset } => *offset,
            Self::Pill { edge_offset, .. } => *edge_offset,
        }
    }
}

impl SelectionState {
    pub fn press(
        &self,
        tag: i32,
        doc: &LaidOutPrompt,
        measurer: &dyn TextMeasurer,
        point: (f32, f32),
        click_count: usize,
    ) {
        let mut held = self.lock();
        let Some(hit) = hit_test(doc, measurer, point) else {
            *held = None;
            return;
        };
        let unit = match click_count {
            0 | 1 => SelectionUnit::Character,
            2 => SelectionUnit::Word,
            _ => SelectionUnit::Line,
        };
        let (start, end, origin_pill) = match (unit, &hit) {
            (SelectionUnit::Character, HitPoint::Text { offset }) => (*offset, *offset, None),
            (
                SelectionUnit::Character,
                HitPoint::Pill {
                    token_index,
                    edge_offset,
                    ..
                },
            ) => (*edge_offset, *edge_offset, Some(*token_index)),
            (
                SelectionUnit::Word,
                HitPoint::Pill {
                    token_index, range, ..
                },
            ) => (range.start, range.end, Some(*token_index)),
            (SelectionUnit::Word, HitPoint::Text { offset }) => {
                let r = word_range_around(&doc.source, &doc.tokens, *offset);
                (r.start, r.end, None)
            }
            (SelectionUnit::Line, _) => {
                let r = hard_line_range(&doc.source, hit.offset());
                (r.start, r.end, None)
            }
        };
        *held = Some(HeldSelection {
            tag,
            content_hash: doc.content_hash,
            start,
            end,
            gesture: Some(Gesture {
                unit,
                origin: (start, end),
                origin_pill,
            }),
        });
    }

    pub fn extend(
        &self,
        tag: i32,
        doc: &LaidOutPrompt,
        measurer: &dyn TextMeasurer,
        point: (f32, f32),
    ) {
        let mut held = self.lock();
        let Some(held) = held.as_mut() else {
            return;
        };
        if held.tag != tag || held.content_hash != doc.content_hash {
            return;
        }
        let Some(gesture) = held.gesture.as_ref() else {
            return;
        };
        let Some(hit) = hit_test(doc, measurer, point) else {
            return;
        };
        match gesture.unit {
            SelectionUnit::Character => {
                let (s, e) = extend_character(&doc.tokens, gesture, &hit);
                held.start = s;
                held.end = e;
            }
            SelectionUnit::Word => {
                let reached = match &hit {
                    HitPoint::Pill { range, .. } => range.clone(),
                    HitPoint::Text { offset } => {
                        word_range_around(&doc.source, &doc.tokens, *offset)
                    }
                };
                let s = gesture.origin.0.min(reached.start);
                let e = gesture.origin.1.max(reached.end);
                let (s, e) = snap_range_out_of_pills(&doc.tokens, s, e);
                held.start = s;
                held.end = e;
            }
            SelectionUnit::Line => {
                let reached = hard_line_range(&doc.source, hit.offset());
                let s = gesture.origin.0.min(reached.start);
                let e = gesture.origin.1.max(reached.end);
                let (s, e) = snap_range_out_of_pills(&doc.tokens, s, e);
                held.start = s;
                held.end = e;
            }
        }
    }

    pub fn finish(&self, tag: i32) {
        if let Some(held) = self.lock().as_mut().filter(|held| held.tag == tag) {
            held.gesture = None;
        }
    }

    pub fn clear(&self, tag: i32) {
        let mut held = self.lock();
        if held.as_ref().is_some_and(|held| held.tag == tag) {
            *held = None;
        }
    }

    pub fn select_all(&self, tag: i32, doc: &LaidOutPrompt) {
        let mut held = self.lock();
        if doc.source.is_empty() {
            *held = None;
            return;
        }
        *held = Some(HeldSelection {
            tag,
            content_hash: doc.content_hash,
            start: 0,
            end: doc.source.len(),
            gesture: None,
        });
    }

    pub fn selected_range(&self, tag: i32, doc: &LaidOutPrompt) -> Option<Range<usize>> {
        let mut held = self.lock();
        let current = held.as_ref().filter(|held| held.tag == tag)?;
        if current.content_hash != doc.content_hash {
            *held = None;
            return None;
        }
        let len = doc.source.len();
        let start = floor_boundary(&doc.source, current.start.min(len));
        let end = floor_boundary(&doc.source, current.end.min(len));
        if start >= end {
            return None;
        }
        let (start, end) = snap_range_out_of_pills(&doc.tokens, start, end);
        (start < end).then_some(start..end)
    }

    pub fn has_selection(&self, tag: i32, doc: &LaidOutPrompt) -> bool {
        self.selected_range(tag, doc).is_some()
    }

    /// Exact raw source slice covered by `tag`'s selection, or `None` when collapsed / empty.
    pub fn selected_text(&self, tag: i32, doc: &LaidOutPrompt) -> Option<String> {
        let range = self.selected_range(tag, doc)?;
        Some(doc.source[range].to_string())
    }

    /// Effective pill highlight combining selection (`Selected` wins) and Chat Find highlights.
    pub fn pill_highlight(&self, tag: i32, doc: &LaidOutPrompt, token_index: usize) -> RunHighlight {
        if let (Some(tok), Some(sel)) = (doc.tokens.get(token_index), self.selected_range(tag, doc))
        {
            if sel.start <= tok.range.start && sel.end >= tok.range.end {
                return RunHighlight::Selected;
            }
        }
        pill_match_highlight(doc, token_index)
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<HeldSelection>> {
        self.held.lock().unwrap_or_else(|e| e.into_inner())
    }
}

fn extend_character(tokens: &[ResolvedToken], gesture: &Gesture, hit: &HitPoint) -> (usize, usize) {
    match hit {
        HitPoint::Pill {
            token_index, range, ..
        } => {
            if gesture.origin_pill == Some(*token_index) {
                return (range.start, range.end);
            }
            let anchor = gesture.origin.0;
            let (raw_s, raw_e) = if anchor <= range.start {
                (anchor, range.end)
            } else {
                (range.start, anchor)
            };
            snap_range_out_of_pills(tokens, raw_s, raw_e)
        }
        HitPoint::Text { offset } => {
            if let Some(origin_idx) = gesture.origin_pill {
                if let Some(origin_tok) = tokens.get(origin_idx) {
                    let (raw_s, raw_e) = if *offset >= origin_tok.range.end {
                        (origin_tok.range.start, *offset)
                    } else if *offset <= origin_tok.range.start {
                        (*offset, origin_tok.range.end)
                    } else {
                        (origin_tok.range.start, origin_tok.range.end)
                    };
                    return snap_range_out_of_pills(tokens, raw_s, raw_e);
                }
            }
            let anchor = gesture.origin.0;
            snap_range_out_of_pills(tokens, anchor.min(*offset), anchor.max(*offset))
        }
    }
}

fn hit_test(doc: &LaidOutPrompt, measurer: &dyn TextMeasurer, point: (f32, f32)) -> Option<HitPoint> {
    if doc.lines.is_empty() {
        return None;
    }
    let (x, y) = point;
    if y < 0.0 {
        return Some(HitPoint::Text { offset: 0 });
    }
    if y >= doc.height {
        return Some(HitPoint::Text {
            offset: doc.source.len(),
        });
    }
    let line_idx = doc
        .lines
        .iter()
        .position(|line| y >= line.y && y < line.y + line.height)
        .unwrap_or(doc.lines.len() - 1);
    let line = &doc.lines[line_idx];
    if line.runs.is_empty() {
        return Some(HitPoint::Text {
            offset: line.start_offset,
        });
    }
    let first = &line.runs[0];
    if x <= first.x() {
        return Some(HitPoint::Text {
            offset: first.range().start,
        });
    }
    for run in &line.runs {
        let start_x = run.x();
        let end_x = start_x + run.width();
        if x < start_x {
            return Some(HitPoint::Text {
                offset: run.range().start,
            });
        }
        if x <= end_x {
            return match run {
                LaidOutRun::Text { range, .. } => {
                    let rel = measurer.closest_byte_index(&doc.source[range.clone()], x - start_x);
                    Some(HitPoint::Text {
                        offset: floor_boundary(&doc.source, range.start + rel),
                    })
                }
                LaidOutRun::Pill {
                    token_index,
                    range,
                    width,
                    ..
                } => {
                    // Exact left or right boundary rests outside the pill.
                    if x <= start_x {
                        Some(HitPoint::Text {
                            offset: range.start,
                        })
                    } else if x >= end_x {
                        Some(HitPoint::Text { offset: range.end })
                    } else {
                        let edge_offset = if x < start_x + width * 0.5 {
                            range.start
                        } else {
                            range.end
                        };
                        Some(HitPoint::Pill {
                            token_index: *token_index,
                            edge_offset,
                            range: range.clone(),
                        })
                    }
                }
            };
        }
    }
    let last = line.runs.last().expect("non-empty line");
    Some(HitPoint::Text {
        offset: last.range().end,
    })
}

fn snap_range_out_of_pills(tokens: &[ResolvedToken], mut start: usize, mut end: usize) -> (usize, usize) {
    if start == end {
        return (start, end);
    }
    for tok in tokens {
        if tok.range.start < start && start < tok.range.end {
            start = tok.range.start;
        }
        if tok.range.start < end && end < tok.range.end {
            end = tok.range.end;
        }
    }
    (start, end)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum CharClass {
    Word,
    Space,
    Other,
}

fn char_class(ch: char) -> CharClass {
    if ch.is_alphanumeric() || ch == '_' {
        CharClass::Word
    } else if ch.is_whitespace() {
        CharClass::Space
    } else {
        CharClass::Other
    }
}

fn word_range_around(source: &str, tokens: &[ResolvedToken], offset: usize) -> Range<usize> {
    let offset = floor_boundary(source, offset);
    let in_pill = |at: usize| tokens.iter().any(|tok| tok.range.contains(&at));
    if let Some(tok) = tokens
        .iter()
        .find(|tok| tok.range.start <= offset && offset < tok.range.end)
    {
        return tok.range.clone();
    }
    let next = source[offset..].chars().next();
    let prev = source[..offset].chars().next_back();
    let anchor = match (next, prev) {
        (Some(n), _) if char_class(n) != CharClass::Space => Some((offset, n)),
        (_, Some(p)) if char_class(p) != CharClass::Space && !in_pill(offset - p.len_utf8()) => {
            Some((offset - p.len_utf8(), p))
        }
        (Some(n), _) => Some((offset, n)),
        (None, Some(p)) if !in_pill(offset - p.len_utf8()) => Some((offset - p.len_utf8(), p)),
        _ => None,
    };
    let Some((at, ch)) = anchor else {
        return offset..offset;
    };
    let class = char_class(ch);
    let same = |(pos, c): (usize, char)| char_class(c) == class && !in_pill(pos);
    let start = source[..at]
        .char_indices()
        .rev()
        .take_while(|&entry| same(entry))
        .last()
        .map_or(at, |(pos, _)| pos);
    let end = source[at..]
        .char_indices()
        .take_while(|&(pos, c)| same((at + pos, c)))
        .last()
        .map_or(at, |(pos, c)| at + pos + c.len_utf8());
    start..end
}

fn hard_line_range(source: &str, offset: usize) -> Range<usize> {
    let offset = floor_boundary(source, offset);
    let start = source[..offset].rfind('\n').map_or(0, |at| at + 1);
    let end = source[offset..]
        .find('\n')
        .map_or(source.len(), |at| offset + at);
    start..end
}

fn floor_boundary(text: &str, mut offset: usize) -> usize {
    offset = offset.min(text.len());
    while offset > 0 && !text.is_char_boundary(offset) {
        offset -= 1;
    }
    offset
}
