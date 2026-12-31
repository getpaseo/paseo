//! Selecting text across the blocks of one Markdown view.
//!
//! The view paints each paragraph, code block and table cell as its own run of
//! shaped text, so there is no single string to select in. This module treats
//! them as one document read top to bottom: a position is a block and a byte
//! offset in it, and a selection is two positions.
//!
//! A drag follows the pointer even when it leaves the text: above the first
//! block it reaches the start, below the last the end, and between blocks the
//! nearest one. A double click selects a word and a triple click a block; a
//! drag that follows keeps growing by that unit.
//!
//! Inline images are atoms. The text holds placeholder characters for the room
//! they take, a selection never ends inside one, and copying writes the image's
//! label instead of the placeholders.
//!
//! The shaper answers where a point lands in a paragraph and what a range
//! covers. That question is a [`TextGeometry`], so the rules above can be tested
//! without a window.

use crate::find::FindMatch;
use crate::layout::{text_with_image_alts, ImageAtom, LaidOutDocument, LaidOutItem};
use crate::render::subtract_ranges;
use react_native_gpui::host_component::{rich_text_index_at, rich_text_range_rects, RichParagraph};
use std::collections::HashMap;
use std::ops::Range;
use std::sync::Mutex;

/// A place in the document's text: a block and a byte offset in its text.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct TextPos {
    pub block: usize,
    pub offset: usize,
}

/// Where a block of text sits in the laid out document, which is how the
/// renderer finds the highlight that belongs to what it is painting.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum BlockSource {
    /// A paragraph, heading or admonition title: the item at this index.
    Paragraph(usize),
    /// The code of the code block at this item index.
    Code(usize),
    TableCell {
        item: usize,
        cell: usize,
    },
}

/// A rectangle in a block's own text coordinates.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct HighlightRect {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

/// What the shaper knows about a paragraph.
pub trait TextGeometry {
    /// The byte offset nearest `(x, y)`, in the paragraph's own coordinates.
    fn index_at(&self, paragraph: &RichParagraph, width: f32, x: f32, y: f32) -> Option<usize>;
    /// The rectangles `range` covers, one per line it touches.
    fn range_rects(
        &self,
        paragraph: &RichParagraph,
        width: f32,
        range: Range<usize>,
    ) -> Vec<HighlightRect>;
}

/// The shaper the window paints with.
pub struct ShapedText;

impl TextGeometry for ShapedText {
    fn index_at(&self, paragraph: &RichParagraph, width: f32, x: f32, y: f32) -> Option<usize> {
        rich_text_index_at(paragraph, width, x, y)
    }

    fn range_rects(
        &self,
        paragraph: &RichParagraph,
        width: f32,
        range: Range<usize>,
    ) -> Vec<HighlightRect> {
        rich_text_range_rects(paragraph, width, range)
            .into_iter()
            .map(|(x, y, width, height)| HighlightRect {
                x,
                y,
                width,
                height,
            })
            .collect()
    }
}

/// The highlights of one selection, by the block they belong to.
/// What is marked on a view's text: the selection, and the active find match.
#[derive(Default)]
pub struct Highlights {
    selected: HashMap<BlockSource, (Range<usize>, Vec<HighlightRect>)>,
    found: Option<FindMatch>,
}

impl Highlights {
    /// The selection's rectangles in `source`.
    pub fn rects(&self, source: BlockSource) -> &[HighlightRect] {
        let selected = self.selected.get(&source);
        selected.map_or(&[], |(_, rects)| rects.as_slice())
    }

    #[cfg(test)]
    fn is_empty(&self) -> bool {
        self.selected.is_empty()
    }

    pub(crate) fn with_match(mut self, found: FindMatch) -> Self {
        self.found = Some(found);
        self
    }

    /// The parts of `source` to paint as the find match. What is selected shows
    /// as selected.
    pub(crate) fn match_ranges(&self, source: BlockSource) -> Vec<Range<usize>> {
        let Some(found) = self.found.as_ref().filter(|found| found.source == source) else {
            return Vec::new();
        };
        let selected = self.selected.get(&source).map(|(range, _)| range.clone());
        subtract_ranges(found.range.clone(), selected.as_slice())
    }
}

/// The selection a view holds, and the gesture that is changing it.
#[derive(Default)]
pub struct SelectionState {
    held: Mutex<Option<Held>>,
}

struct Held {
    tag: i32,
    content_hash: u64,
    start: TextPos,
    end: TextPos,
    gesture: Option<Gesture>,
}

struct Gesture {
    unit: Unit,
    origin: (TextPos, TextPos),
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Unit {
    Character,
    Word,
    Block,
}

impl SelectionState {
    /// A press: a caret for one click, a word for two, a block for three.
    pub fn press(
        &self,
        tag: i32,
        doc: &LaidOutDocument,
        geometry: &dyn TextGeometry,
        point: (f32, f32),
        click_count: usize,
        scroll_x: &dyn Fn(usize) -> f32,
    ) {
        let blocks = text_blocks(doc);
        let mut held = self.lock();
        let Some(pos) = locate(&blocks, geometry, point, scroll_x) else {
            *held = None;
            return;
        };
        let unit = match click_count {
            0 | 1 => Unit::Character,
            2 => Unit::Word,
            _ => Unit::Block,
        };
        let origin = unit_range(&blocks, pos, unit);
        *held = Some(Held {
            tag,
            content_hash: doc.content_hash,
            start: origin.0,
            end: origin.1,
            gesture: Some(Gesture { unit, origin }),
        });
    }

    /// The pointer moved with the button down.
    pub fn extend(
        &self,
        tag: i32,
        doc: &LaidOutDocument,
        geometry: &dyn TextGeometry,
        point: (f32, f32),
        scroll_x: &dyn Fn(usize) -> f32,
    ) {
        let blocks = text_blocks(doc);
        let mut held = self.lock();
        let Some(held) = held.as_mut() else {
            return;
        };
        let Some(gesture) = held.gesture.as_ref() else {
            return;
        };
        if held.tag != tag || held.content_hash != doc.content_hash {
            return;
        }
        let Some(pos) = locate(&blocks, geometry, point, scroll_x) else {
            return;
        };
        let reached = unit_range(&blocks, pos, gesture.unit);
        let (start, end) = (
            gesture.origin.0.min(reached.0),
            gesture.origin.1.max(reached.1),
        );
        held.start = start;
        held.end = end;
    }

    /// The button came up or the drag was cancelled; the selection stays.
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

    pub fn select_all(&self, tag: i32, doc: &LaidOutDocument) {
        let blocks = text_blocks(doc);
        let mut held = self.lock();
        let Some(last) = blocks.last() else {
            *held = None;
            return;
        };
        *held = Some(Held {
            tag,
            content_hash: doc.content_hash,
            start: TextPos {
                block: 0,
                offset: 0,
            },
            end: TextPos {
                block: blocks.len() - 1,
                offset: last.len(),
            },
            gesture: None,
        });
    }

    /// Whether there is anything to copy, without building it.
    pub fn has_selection(&self, tag: i32, doc: &LaidOutDocument) -> bool {
        self.holds(tag) && self.selected_range(tag, doc, &text_blocks(doc)).is_some()
    }

    fn holds(&self, tag: i32) -> bool {
        self.lock().as_ref().is_some_and(|held| held.tag == tag)
    }

    /// The selected text as plain text, or `None` when nothing is selected.
    pub fn selected_text(&self, tag: i32, doc: &LaidOutDocument) -> Option<String> {
        let blocks = text_blocks(doc);
        let (start, end) = self.selected_range(tag, doc, &blocks)?;
        Some(copy_text(&blocks, start, end))
    }

    pub fn highlights(
        &self,
        tag: i32,
        doc: &LaidOutDocument,
        geometry: &dyn TextGeometry,
    ) -> Highlights {
        // Every view asks on every render; only the holder reads its document.
        if !self.holds(tag) {
            return Highlights::default();
        }
        let blocks = text_blocks(doc);
        let Some((start, end)) = self.selected_range(tag, doc, &blocks) else {
            return Highlights::default();
        };
        let mut highlights = HashMap::new();
        for index in start.block..=end.block {
            let block = &blocks[index];
            let (from, to) = covered(&blocks, start, end, index);
            if from >= to {
                continue;
            }
            let rects = geometry.range_rects(block.paragraph, block.width, from..to);
            if !rects.is_empty() {
                highlights.insert(block.source, (from..to, rects));
            }
        }
        Highlights {
            selected: highlights,
            found: None,
        }
    }

    /// The selection of `tag` as a range that is not collapsed, does not end
    /// inside an inline image, and lies inside `blocks`.
    fn selected_range(
        &self,
        tag: i32,
        doc: &LaidOutDocument,
        blocks: &[TextBlock<'_>],
    ) -> Option<(TextPos, TextPos)> {
        let mut held = self.lock();
        let current = held.as_ref().filter(|held| held.tag == tag)?;
        if current.content_hash != doc.content_hash {
            *held = None;
            return None;
        }
        let (start, end) = (current.start, current.end);
        if start == end || end.block >= blocks.len() || end.offset > blocks[end.block].len() {
            return None;
        }
        Some(snap_to_atoms(blocks, start, end))
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<Held>> {
        self.held.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// The selected range of block `index`, as byte offsets.
fn covered(blocks: &[TextBlock<'_>], start: TextPos, end: TextPos, index: usize) -> (usize, usize) {
    let from = if index == start.block {
        start.offset
    } else {
        0
    };
    let to = if index == end.block {
        end.offset
    } else {
        blocks[index].len()
    };
    (from, to)
}

/// Moves a range's ends out of any inline image they fall inside.
fn snap_to_atoms(blocks: &[TextBlock<'_>], start: TextPos, end: TextPos) -> (TextPos, TextPos) {
    let inside = |pos: TextPos| {
        blocks[pos.block]
            .atoms
            .iter()
            .find(|atom| atom.byte_range.start < pos.offset && pos.offset < atom.byte_range.end)
    };
    let start = match inside(start) {
        Some(atom) => TextPos {
            offset: atom.byte_range.start,
            ..start
        },
        None => start,
    };
    let end = match inside(end) {
        Some(atom) => TextPos {
            offset: atom.byte_range.end,
            ..end
        },
        None => end,
    };
    (start, end)
}

fn unit_range(blocks: &[TextBlock<'_>], pos: TextPos, unit: Unit) -> (TextPos, TextPos) {
    match unit {
        Unit::Character => (pos, pos),
        Unit::Block => (
            TextPos {
                block: pos.block,
                offset: 0,
            },
            TextPos {
                block: pos.block,
                offset: blocks[pos.block].len(),
            },
        ),
        Unit::Word => {
            let range = word_around(&blocks[pos.block], pos.offset);
            (
                TextPos {
                    block: pos.block,
                    offset: range.start,
                },
                TextPos {
                    block: pos.block,
                    offset: range.end,
                },
            )
        }
    }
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

/// The word under a caret at `offset`: an inline image, or a run of letters,
/// spaces or punctuation. A caret at the end of a word belongs to that word.
fn word_around(block: &TextBlock<'_>, offset: usize) -> Range<usize> {
    if let Some(atom) = block
        .atoms
        .iter()
        .find(|atom| atom.byte_range.start <= offset && offset < atom.byte_range.end)
    {
        return atom.byte_range.clone();
    }
    let text = block.text();
    let offset = floor_boundary(&text, offset);
    let in_atom = |at: usize| block.atoms.iter().any(|atom| atom.byte_range.contains(&at));
    let next = text[offset..].chars().next();
    let previous = text[..offset].chars().next_back();
    let anchor = match (next, previous) {
        (Some(n), _) if char_class(n) != CharClass::Space => Some((offset, n)),
        (_, Some(p)) if char_class(p) != CharClass::Space && !in_atom(offset - p.len_utf8()) => {
            Some((offset - p.len_utf8(), p))
        }
        (Some(n), _) => Some((offset, n)),
        (None, Some(p)) => Some((offset - p.len_utf8(), p)),
        (None, None) => None,
    };
    let Some((at, ch)) = anchor else {
        return offset..offset;
    };
    let class = char_class(ch);
    let same = |(pos, c): (usize, char)| char_class(c) == class && !in_atom(pos);
    let start = text[..at]
        .char_indices()
        .rev()
        .take_while(|&entry| same(entry))
        .last()
        .map_or(at, |(pos, _)| pos);
    let end = text[at..]
        .char_indices()
        .take_while(|&(pos, c)| same((at + pos, c)))
        .last()
        .map_or(at, |(pos, c)| at + pos + c.len_utf8());
    start..end
}

fn floor_boundary(text: &str, mut offset: usize) -> usize {
    offset = offset.min(text.len());
    while !text.is_char_boundary(offset) {
        offset -= 1;
    }
    offset
}

/// Where in the document a pointer at `point` is. Above or below the whole
/// document it is the start or end of it. Otherwise it is in the block under the
/// pointer, or the nearest one, and above or below that block's text the start
/// or end of the block.
fn locate(
    blocks: &[TextBlock<'_>],
    geometry: &dyn TextGeometry,
    point: (f32, f32),
    scroll_x: &dyn Fn(usize) -> f32,
) -> Option<TextPos> {
    let last = blocks.last()?;
    // Decided before the nearest box: under a table's first column the nearest
    // cell is not the one that ends the document.
    let top = blocks.iter().map(|b| b.hit.y).fold(f32::INFINITY, f32::min);
    let bottom = blocks
        .iter()
        .map(|b| b.hit.y + b.hit.height)
        .fold(f32::NEG_INFINITY, f32::max);
    if point.1 < top {
        return Some(TextPos {
            block: 0,
            offset: 0,
        });
    }
    if point.1 >= bottom {
        return Some(TextPos {
            block: blocks.len() - 1,
            offset: last.len(),
        });
    }
    let (index, block) = blocks
        .iter()
        .enumerate()
        .map(|(index, block)| (index, block, block.distance_to(point, scroll_x)))
        .fold(
            None::<(usize, &TextBlock<'_>, f32)>,
            |best, candidate| match best {
                Some(best) if best.2 <= candidate.2 => Some(best),
                _ => Some(candidate),
            },
        )
        .map(|(index, block, _)| (index, block))?;
    let scrolled = block
        .scroller
        .map_or(0.0, |scroller| scroll_x(scroller.item));
    let x = point.0 - block.origin.0 + scrolled;
    let y = point.1 - block.origin.1;
    let text = block.text();
    let offset = if y < 0.0 {
        0
    } else if y >= block.height {
        text.len()
    } else {
        geometry.index_at(block.paragraph, block.width, x, y)?
    };
    Some(TextPos {
        block: index,
        offset: floor_boundary(&text, offset),
    })
}

fn copy_text(blocks: &[TextBlock<'_>], start: TextPos, end: TextPos) -> String {
    let mut out = String::new();
    let mut wrote_any = false;
    for index in start.block..=end.block {
        let block = &blocks[index];
        let (from, to) = covered(blocks, start, end, index);
        let text = block.text();
        let range = floor_boundary(&text, from)..floor_boundary(&text, to);
        let piece = text_with_image_alts(&text, block.atoms, range);
        // A selection that only touches the end of its first block or the start
        // of its last takes nothing from it. A blank cell is taken whole, and
        // keeps its column.
        let is_edge = index == start.block || index == end.block;
        if start.block != end.block && is_edge && piece.is_empty() && block.len() > 0 {
            continue;
        }
        if wrote_any {
            out.push_str(match block.join {
                Join::Newline => "\n",
                Join::Tab => "\t",
            });
        }
        out.push_str(&piece);
        wrote_any = true;
    }
    out
}

impl TextBlock<'_> {
    fn text(&self) -> String {
        paragraph_text(self.paragraph)
    }

    fn len(&self) -> usize {
        self.paragraph.runs.iter().map(|run| run.text.len()).sum()
    }

    /// How far `point` is from the block's box, with a table's scroll applied.
    fn distance_to(&self, point: (f32, f32), scroll_x: &dyn Fn(usize) -> f32) -> f32 {
        let x = point.0 + self.box_scroll.map_or(0.0, scroll_x);
        let outside =
            |value: f32, from: f32, size: f32| (from - value).max(value - (from + size)).max(0.0);
        let dx = outside(x, self.hit.x, self.hit.width);
        let dy = outside(point.1, self.hit.y, self.hit.height);
        dx * dx + dy * dy
    }
}

/// How a block joins the one before it in copied text.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Join {
    Newline,
    Tab,
}

/// What scrolls a block's text sideways.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct TextScroller {
    pub(crate) item: usize,
    /// Where the scrolled content starts, in the document.
    pub(crate) left: f32,
    /// How much of the content shows.
    pub(crate) viewport: f32,
    pub(crate) content: f32,
}

/// A run of text a reader can select, with where it is and how it is shaped.
pub(crate) struct TextBlock<'a> {
    pub(crate) source: BlockSource,
    pub(crate) paragraph: &'a RichParagraph,
    pub(crate) atoms: &'a [ImageAtom],
    /// What a press lands in: the paragraph's box, a code block's card, a cell.
    hit: HighlightRect,
    /// Where the text starts, in the document.
    pub(crate) origin: (f32, f32),
    /// The width the shaper lays the text out in.
    pub(crate) width: f32,
    height: f32,
    /// The scroller whose offset moves the hit box.
    box_scroll: Option<usize>,
    /// The scroller whose offset moves the text.
    pub(crate) scroller: Option<TextScroller>,
    join: Join,
}

pub(crate) fn text_blocks(doc: &LaidOutDocument) -> Vec<TextBlock<'_>> {
    let mut blocks = Vec::new();
    for (item_idx, item) in doc.items.iter().enumerate() {
        match item {
            LaidOutItem::Paragraph(p) => blocks.push(TextBlock {
                source: BlockSource::Paragraph(item_idx),
                paragraph: &p.paragraph,
                atoms: &p.image_atoms,
                hit: HighlightRect {
                    x: p.x,
                    y: p.y,
                    width: p.width,
                    height: p.height,
                },
                origin: (p.x, p.y),
                width: p.width.max(0.0),
                height: p.height.max(0.0),
                box_scroll: None,
                scroller: None,
                join: Join::Newline,
            }),
            LaidOutItem::CodeBlock(cb) => {
                let view = cb.viewport();
                blocks.push(TextBlock {
                    source: BlockSource::Code(item_idx),
                    paragraph: &cb.paragraph,
                    atoms: &[],
                    hit: HighlightRect {
                        x: cb.x,
                        y: cb.y,
                        width: cb.width,
                        height: cb.height,
                    },
                    origin: (cb.x + view.x, cb.y + view.y),
                    width: view.text_width,
                    height: view.text_height,
                    box_scroll: None,
                    scroller: view.scrolls.then_some(TextScroller {
                        item: item_idx,
                        left: cb.x + view.x,
                        viewport: view.width,
                        content: view.text_width,
                    }),
                    join: Join::Newline,
                });
            }
            LaidOutItem::Table(table) => {
                let scrolls = table.scrolls();
                for (cell_idx, cell) in table.cells.iter().enumerate() {
                    let (width, height) = cell.text_size();
                    blocks.push(TextBlock {
                        source: BlockSource::TableCell {
                            item: item_idx,
                            cell: cell_idx,
                        },
                        paragraph: &cell.paragraph,
                        atoms: &[],
                        hit: HighlightRect {
                            x: cell.x,
                            y: cell.y,
                            width: cell.width,
                            height: cell.height,
                        },
                        origin: (cell.x + cell.pad_x, cell.y + cell.pad_y),
                        width,
                        height,
                        box_scroll: scrolls.then_some(item_idx),
                        scroller: scrolls.then_some(TextScroller {
                            item: item_idx,
                            left: table.x,
                            viewport: table.width,
                            content: table.content_width.max(table.width),
                        }),
                        join: if cell.starts_row {
                            Join::Newline
                        } else {
                            Join::Tab
                        },
                    });
                }
            }
            _ => {}
        }
    }
    blocks
}

pub(crate) fn paragraph_text(paragraph: &RichParagraph) -> String {
    paragraph.runs.iter().map(|run| run.text.as_str()).collect()
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::layout::layout_document;
    use crate::model::MarkdownSnapshot;
    use serde_json::{json, Value};

    const TAG: i32 = 7;
    const CELL_W: f32 = 10.0;
    const LINE_H: f32 = 20.0;

    /// A shaper with fixed-width characters and hard line breaks, so a column
    /// and a line name a character exactly.
    pub(crate) struct Grid;

    impl Grid {
        /// The byte offset of the character at `column` on `line`, wrapping every
        /// `per_line` characters and at each `\n`.
        fn offset_of(text: &str, per_line: usize, line: usize, column: usize) -> usize {
            let mut at_line = 0;
            let mut at_column = 0;
            for (offset, ch) in text.char_indices() {
                if at_line == line && at_column == column {
                    return offset;
                }
                if ch == '\n' {
                    if at_line == line {
                        return offset;
                    }
                    at_line += 1;
                    at_column = 0;
                    continue;
                }
                at_column += 1;
                if at_column == per_line {
                    at_line += 1;
                    at_column = 0;
                }
            }
            text.len()
        }

        fn position_of(text: &str, per_line: usize, offset: usize) -> (usize, usize) {
            let mut line = 0;
            let mut column = 0;
            for (at, ch) in text.char_indices() {
                if at >= offset {
                    break;
                }
                if ch == '\n' {
                    line += 1;
                    column = 0;
                    continue;
                }
                column += 1;
                if column == per_line {
                    line += 1;
                    column = 0;
                }
            }
            (line, column)
        }
    }

    impl TextGeometry for Grid {
        fn index_at(&self, paragraph: &RichParagraph, width: f32, x: f32, y: f32) -> Option<usize> {
            let text = paragraph_text(paragraph);
            let per_line = ((width / CELL_W) as usize).max(1);
            // Like the real shaper, a point below the text lands on its last line.
            let last_line = Grid::position_of(&text, per_line, text.len()).0;
            let line = ((y / LINE_H).floor().max(0.0) as usize).min(last_line);
            let column = (x / CELL_W).round().max(0.0) as usize;
            Some(Grid::offset_of(&text, per_line, line, column))
        }

        fn range_rects(
            &self,
            paragraph: &RichParagraph,
            width: f32,
            range: Range<usize>,
        ) -> Vec<HighlightRect> {
            let text = paragraph_text(paragraph);
            let per_line = ((width / CELL_W) as usize).max(1);
            let (first_line, first_column) = Grid::position_of(&text, per_line, range.start);
            let (last_line, last_column) = Grid::position_of(&text, per_line, range.end);
            (first_line..=last_line)
                .map(|line| {
                    let from = if line == first_line { first_column } else { 0 };
                    let to = if line == last_line {
                        last_column
                    } else {
                        per_line
                    };
                    HighlightRect {
                        x: from as f32 * CELL_W,
                        y: line as f32 * LINE_H,
                        width: (to.saturating_sub(from)) as f32 * CELL_W,
                        height: LINE_H,
                    }
                })
                .filter(|rect| rect.width > 0.0)
                .collect()
        }
    }

    /// A shaper that lands inside multi-byte characters, which a real one never
    /// does but a stale offset could.
    struct OffBoundary;

    impl TextGeometry for OffBoundary {
        fn index_at(&self, paragraph: &RichParagraph, _: f32, x: f32, _: f32) -> Option<usize> {
            let text = paragraph_text(paragraph);
            Some((x as usize).min(text.len()))
        }

        fn range_rects(&self, _: &RichParagraph, _: f32, _: Range<usize>) -> Vec<HighlightRect> {
            Vec::new()
        }
    }

    fn snapshot(children: Value) -> MarkdownSnapshot {
        let mut snapshot: MarkdownSnapshot = serde_json::from_value(json!({
            "ast": { "type": "Document", "children": children },
            "style": { "paragraph": { "fontSize": 15.0, "lineHeight": LINE_H } },
        }))
        .expect("snapshot");
        snapshot.content_hash = 1;
        snapshot.selectable = true;
        snapshot
    }

    pub(crate) fn text(content: &str) -> Value {
        json!({ "type": "Text", "content": content })
    }

    pub(crate) fn paragraph(content: &str) -> Value {
        json!({ "type": "Paragraph", "children": [text(content)] })
    }

    pub(crate) fn doc_of(children: Value) -> LaidOutDocument {
        layout_document(&snapshot(children), Some(600.0))
    }

    fn no_scroll(_: usize) -> f32 {
        0.0
    }

    /// Where each run of text starts, read off the layout and not off the
    /// selection's own view of it, so a wrong origin there misses the text.
    fn text_origins(doc: &LaidOutDocument) -> Vec<(f32, f32)> {
        doc.items
            .iter()
            .flat_map(|item| match item {
                LaidOutItem::Paragraph(p) => vec![(p.x, p.y)],
                LaidOutItem::CodeBlock(c) => {
                    vec![(c.x + c.inset, c.y + c.header_height + c.inset)]
                }
                LaidOutItem::Table(t) => t
                    .cells
                    .iter()
                    .map(|cell| (cell.x + cell.pad_x, cell.y + cell.pad_y))
                    .collect(),
                _ => Vec::new(),
            })
            .collect()
    }

    /// The window point over `column` of `line` in block `block`.
    fn point(doc: &LaidOutDocument, block: usize, line: usize, column: usize) -> (f32, f32) {
        let (x, y) = text_origins(doc)[block];
        (
            x + column as f32 * CELL_W,
            y + line as f32 * LINE_H + LINE_H / 2.0,
        )
    }

    fn press(state: &SelectionState, doc: &LaidOutDocument, at: (f32, f32), clicks: usize) {
        state.press(TAG, doc, &Grid, at, clicks, &no_scroll);
    }

    fn drag(state: &SelectionState, doc: &LaidOutDocument, to: (f32, f32)) {
        state.extend(TAG, doc, &Grid, to, &no_scroll);
    }

    fn selected(state: &SelectionState, doc: &LaidOutDocument) -> Option<String> {
        state.selected_text(TAG, doc)
    }

    #[test]
    fn a_drag_inside_a_paragraph_selects_the_characters_between_its_ends() {
        let doc = doc_of(json!([paragraph("Hello brave world")]));
        let state = SelectionState::default();
        press(&state, &doc, point(&doc, 0, 0, 6), 1);
        drag(&state, &doc, point(&doc, 0, 0, 11));
        state.finish(TAG);
        assert_eq!(selected(&state, &doc).as_deref(), Some("brave"));
    }

    #[test]
    fn dragging_backwards_selects_the_same_characters() {
        let doc = doc_of(json!([paragraph("Hello brave world")]));
        let state = SelectionState::default();
        press(&state, &doc, point(&doc, 0, 0, 11), 1);
        drag(&state, &doc, point(&doc, 0, 0, 6));
        assert_eq!(selected(&state, &doc).as_deref(), Some("brave"));
    }

    fn mixed_document() -> LaidOutDocument {
        doc_of(json!([
            { "type": "Heading", "attributes": { "level": "1" }, "children": [text("Title")] },
            paragraph("First paragraph"),
            { "type": "UnorderedList", "children": [
                { "type": "ListItem", "children": [paragraph("one")] },
                { "type": "ListItem", "children": [paragraph("two")] },
            ] },
            { "type": "CodeBlock", "content": "let a = 1;\nlet b = 2;", "attributes": { "language": "rust" } },
            { "type": "Blockquote", "children": [paragraph("Quoted")] },
            { "type": "Table", "children": [
                { "type": "TableHead", "children": [
                    { "type": "TableRow", "children": [
                        { "type": "TableCell", "children": [text("Name")] },
                        { "type": "TableCell", "children": [text("Role")] },
                    ] },
                ] },
                { "type": "TableBody", "children": [
                    { "type": "TableRow", "children": [
                        { "type": "TableCell", "children": [text("Ada")] },
                        { "type": "TableCell", "children": [text("Maths")] },
                    ] },
                ] },
            ] },
        ]))
    }

    #[test]
    fn a_drag_across_every_kind_of_block_copies_them_in_reading_order() {
        let doc = mixed_document();
        let blocks = text_blocks(&doc);
        let last = blocks.len() - 1;
        let state = SelectionState::default();
        press(&state, &doc, point(&doc, 0, 0, 0), 1);
        let end = point(&doc, last, 0, 5);
        drag(&state, &doc, end);
        assert_eq!(
            selected(&state, &doc).as_deref(),
            Some(
                "Title\nFirst paragraph\none\ntwo\nlet a = 1;\nlet b = 2;\nQuoted\nName\tRole\nAda\tMaths"
            )
        );
    }

    #[test]
    fn a_drag_that_starts_mid_block_and_ends_mid_block_keeps_only_the_covered_text() {
        let doc = mixed_document();
        let state = SelectionState::default();
        // From "paragraph" in the second block to "let" in the code.
        let blocks = text_blocks(&doc);
        let code = blocks
            .iter()
            .position(|b| matches!(b.source, BlockSource::Code(_)))
            .expect("code block");
        press(&state, &doc, point(&doc, 1, 0, 6), 1);
        drag(&state, &doc, point(&doc, code, 0, 3));
        assert_eq!(
            selected(&state, &doc).as_deref(),
            Some("paragraph\none\ntwo\nlet")
        );
    }

    #[test]
    fn a_drag_below_the_last_block_selects_through_its_end() {
        let doc = doc_of(json!([paragraph("alpha"), paragraph("omega")]));
        let state = SelectionState::default();
        press(&state, &doc, point(&doc, 0, 0, 2), 1);
        drag(&state, &doc, (3.0, doc.height + 200.0));
        assert_eq!(selected(&state, &doc).as_deref(), Some("pha\nomega"));
    }

    #[test]
    fn a_drag_below_a_table_takes_its_whole_last_row_from_under_any_column() {
        let doc = mixed_document();
        let state = SelectionState::default();
        press(&state, &doc, point(&doc, 0, 0, 0), 1);
        drag(&state, &doc, (3.0, doc.height + 50.0));
        let copied = selected(&state, &doc).expect("a selection");
        assert!(copied.ends_with("Name\tRole\nAda\tMaths"), "{copied:?}");
    }

    #[test]
    fn a_drag_above_a_table_takes_its_whole_first_row_from_under_any_column() {
        let doc = doc_of(json!([{ "type": "Table", "children": [
            { "type": "TableBody", "children": [
                { "type": "TableRow", "children": [
                    { "type": "TableCell", "children": [text("Ada")] },
                    { "type": "TableCell", "children": [text("Maths")] },
                ] },
            ] },
        ] }]));
        let state = SelectionState::default();
        press(&state, &doc, point(&doc, 1, 0, 5), 1);
        drag(&state, &doc, (point(&doc, 1, 0, 1).0, -50.0));
        assert_eq!(selected(&state, &doc).as_deref(), Some("Ada\tMaths"));
    }

    #[test]
    fn a_drag_above_the_first_block_selects_from_its_start() {
        let doc = doc_of(json!([paragraph("alpha"), paragraph("omega")]));
        let state = SelectionState::default();
        press(&state, &doc, point(&doc, 1, 0, 3), 1);
        drag(&state, &doc, (3.0, -50.0));
        assert_eq!(selected(&state, &doc).as_deref(), Some("alpha\nome"));
    }

    #[test]
    fn a_drag_past_the_end_of_a_line_selects_to_the_end_of_that_line() {
        let doc = doc_of(json!([paragraph("alpha beta")]));
        let state = SelectionState::default();
        press(&state, &doc, point(&doc, 0, 0, 6), 1);
        drag(&state, &doc, (900.0, point(&doc, 0, 0, 0).1));
        assert_eq!(selected(&state, &doc).as_deref(), Some("beta"));
    }

    #[test]
    fn a_double_click_selects_the_word_under_the_pointer() {
        let doc = doc_of(json!([paragraph("Hello brave world")]));
        let state = SelectionState::default();
        press(&state, &doc, point(&doc, 0, 0, 8), 2);
        assert_eq!(selected(&state, &doc).as_deref(), Some("brave"));
    }

    #[test]
    fn a_double_click_then_drag_grows_the_selection_a_word_at_a_time() {
        let doc = doc_of(json!([paragraph("Hello brave world")]));
        let state = SelectionState::default();
        press(&state, &doc, point(&doc, 0, 0, 8), 2);
        drag(&state, &doc, point(&doc, 0, 0, 14));
        assert_eq!(selected(&state, &doc).as_deref(), Some("brave world"));
    }

    #[test]
    fn a_triple_click_selects_the_whole_block_and_only_that_block() {
        let doc = doc_of(json!([paragraph("first one"), paragraph("second one")]));
        let state = SelectionState::default();
        press(&state, &doc, point(&doc, 1, 0, 3), 3);
        assert_eq!(selected(&state, &doc).as_deref(), Some("second one"));
    }

    #[test]
    fn a_press_without_a_drag_clears_the_selection() {
        let doc = doc_of(json!([paragraph("Hello brave world")]));
        let state = SelectionState::default();
        press(&state, &doc, point(&doc, 0, 0, 6), 1);
        drag(&state, &doc, point(&doc, 0, 0, 11));
        state.finish(TAG);
        assert!(selected(&state, &doc).is_some());
        press(&state, &doc, point(&doc, 0, 0, 2), 1);
        state.finish(TAG);
        assert_eq!(selected(&state, &doc), None);
    }

    #[test]
    fn only_the_node_that_pressed_last_holds_the_selection() {
        let doc = doc_of(json!([paragraph("Hello brave world")]));
        let state = SelectionState::default();
        state.press(1, &doc, &Grid, point(&doc, 0, 0, 0), 2, &no_scroll);
        assert!(state.selected_text(1, &doc).is_some());
        state.press(2, &doc, &Grid, point(&doc, 0, 0, 8), 2, &no_scroll);
        assert_eq!(state.selected_text(1, &doc), None);
        assert_eq!(state.selected_text(2, &doc).as_deref(), Some("brave"));
    }

    #[test]
    fn clearing_drops_the_selection_of_that_node_only() {
        let doc = doc_of(json!([paragraph("Hello brave world")]));
        let state = SelectionState::default();
        press(&state, &doc, point(&doc, 0, 0, 8), 2);
        state.clear(TAG + 1);
        assert!(selected(&state, &doc).is_some());
        state.clear(TAG);
        assert_eq!(selected(&state, &doc), None);
    }

    #[test]
    fn a_blank_cell_at_either_end_of_a_selection_keeps_its_column() {
        let row = |first: &str, second: &str| {
            json!({ "type": "TableRow", "children": [
                { "type": "TableCell", "children": [text(first)] },
                { "type": "TableCell", "children": [text(second)] },
            ]})
        };
        let doc = doc_of(json!([{ "type": "Table", "children": [
            { "type": "TableHead", "children": [row("", "Role")] },
            { "type": "TableBody", "children": [row("Ada", "")] },
        ]}]));
        let state = SelectionState::default();
        state.select_all(TAG, &doc);
        assert_eq!(selected(&state, &doc).as_deref(), Some("\tRole\nAda\t"));
    }

    #[test]
    fn select_all_covers_every_block() {
        let doc = doc_of(json!([paragraph("alpha"), paragraph("omega")]));
        let state = SelectionState::default();
        state.select_all(TAG, &doc);
        assert_eq!(selected(&state, &doc).as_deref(), Some("alpha\nomega"));
    }

    #[test]
    fn a_selection_survives_a_relayout_and_not_a_change_of_text() {
        let state = SelectionState::default();
        let narrow = layout_document(
            &snapshot(json!([paragraph("Hello brave world")])),
            Some(300.0),
        );
        press(&state, &narrow, point(&narrow, 0, 0, 8), 2);
        let wide = layout_document(
            &snapshot(json!([paragraph("Hello brave world")])),
            Some(500.0),
        );
        assert_eq!(selected(&state, &wide).as_deref(), Some("brave"));

        let mut edited = snapshot(json!([paragraph("Hello brave world!")]));
        edited.content_hash = 2;
        let edited = layout_document(&edited, Some(500.0));
        assert_eq!(selected(&state, &edited), None);
    }

    #[test]
    fn highlights_cover_only_the_selected_blocks() {
        let doc = doc_of(json!([
            paragraph("alpha"),
            paragraph("beta"),
            paragraph("gamma")
        ]));
        let state = SelectionState::default();
        press(&state, &doc, point(&doc, 0, 0, 2), 1);
        drag(&state, &doc, point(&doc, 1, 0, 2));
        let highlights = state.highlights(TAG, &doc, &Grid);
        let blocks = text_blocks(&doc);
        assert_eq!(
            highlights.rects(blocks[0].source),
            [HighlightRect {
                x: 20.0,
                y: 0.0,
                width: 30.0,
                height: LINE_H
            }]
        );
        assert_eq!(
            highlights.rects(blocks[1].source),
            [HighlightRect {
                x: 0.0,
                y: 0.0,
                width: 20.0,
                height: LINE_H
            }]
        );
        assert!(highlights.rects(blocks[2].source).is_empty());
    }

    #[test]
    fn a_collapsed_selection_paints_nothing() {
        let doc = doc_of(json!([paragraph("alpha")]));
        let state = SelectionState::default();
        press(&state, &doc, point(&doc, 0, 0, 2), 1);
        assert!(state.highlights(TAG, &doc, &Grid).is_empty());
    }

    /// "see ", an inline image, " here", as the layout reserves room for it.
    fn inline_image_document() -> LaidOutDocument {
        doc_of(json!([{ "type": "Paragraph", "children": [
            text("see "),
            { "type": "Image", "attributes": { "url": "data:image/png;base64,iVBORw0KGgo=", "alt": "badge" } },
            text(" here"),
        ] }]))
    }

    /// A column inside the image's placeholders, past the first of them.
    fn inside_image(doc: &LaidOutDocument) -> usize {
        let LaidOutItem::Paragraph(p) = &doc.items[0] else {
            panic!("a paragraph")
        };
        let range = p.image_atoms[0].byte_range.clone();
        let text = paragraph_text(&p.paragraph);
        assert!(text[range.clone()].chars().count() > 1);
        text[..range.start].chars().count() + 1
    }

    #[test]
    fn an_inline_image_is_copied_as_its_label_and_never_split() {
        let doc = inline_image_document();
        let state = SelectionState::default();
        press(&state, &doc, point(&doc, 0, 0, 0), 1);
        drag(&state, &doc, (900.0, point(&doc, 0, 0, 0).1));
        assert_eq!(selected(&state, &doc).as_deref(), Some("see badge here"));
    }

    #[test]
    fn a_selection_that_ends_inside_an_inline_image_takes_the_whole_image() {
        let doc = inline_image_document();
        let state = SelectionState::default();
        press(&state, &doc, point(&doc, 0, 0, 0), 1);
        drag(&state, &doc, point(&doc, 0, 0, inside_image(&doc)));
        assert_eq!(selected(&state, &doc).as_deref(), Some("see badge"));
    }

    #[test]
    fn a_selection_that_starts_inside_an_inline_image_takes_the_whole_image() {
        let doc = inline_image_document();
        let state = SelectionState::default();
        press(&state, &doc, point(&doc, 0, 0, inside_image(&doc)), 1);
        drag(&state, &doc, (900.0, point(&doc, 0, 0, 0).1));
        assert_eq!(selected(&state, &doc).as_deref(), Some("badge here"));
    }

    #[test]
    fn a_double_click_on_an_inline_image_selects_the_image() {
        let doc = inline_image_document();
        let state = SelectionState::default();
        press(&state, &doc, point(&doc, 0, 0, inside_image(&doc)), 2);
        assert_eq!(selected(&state, &doc).as_deref(), Some("badge"));
    }

    #[test]
    fn an_offset_inside_a_multibyte_character_never_splits_it() {
        let doc = doc_of(json!([paragraph("héllo wörld 😀 end")]));
        let state = SelectionState::default();
        let y = point(&doc, 0, 0, 0).1;
        let x0 = text_origins(&doc)[0].0;
        // Byte 2 is inside "é"; byte 17 is inside "😀".
        state.press(TAG, &doc, &OffBoundary, (x0 + 2.0, y), 1, &no_scroll);
        state.extend(TAG, &doc, &OffBoundary, (x0 + 15.0, y), &no_scroll);
        // Both ends fall back to the start of the character they are inside.
        assert_eq!(selected(&state, &doc).as_deref(), Some("éllo wörld "));
    }

    #[test]
    fn a_scrolled_table_maps_the_pointer_to_the_cell_underneath() {
        use crate::layout::{LaidOutTable, LaidOutTableCell};
        let cell = |x: f32, label: &str| LaidOutTableCell {
            starts_row: x == 0.0,
            x,
            y: 0.0,
            width: 100.0,
            height: LINE_H,
            pad_x: 0.0,
            pad_y: 0.0,
            bg_color: 0,
            paragraph: RichParagraph {
                runs: vec![react_native_gpui::host_component::RichTextRun {
                    text: label.to_string(),
                    ..Default::default()
                }],
                ..Default::default()
            },
            links: Vec::new(),
            text_width: 100.0,
            text_height: LINE_H,
        };
        let doc = LaidOutDocument {
            content_hash: 1,
            selectable: true,
            width: 100.0,
            height: LINE_H,
            items: vec![LaidOutItem::Table(LaidOutTable {
                x: 0.0,
                y: 0.0,
                width: 100.0,
                height: LINE_H,
                content_width: 300.0,
                border_color: 0,
                border_width: 1.0,
                border_radius: 0.0,
                cells: vec![
                    cell(0.0, "first"),
                    cell(100.0, "second"),
                    cell(200.0, "third"),
                ],
                links: Vec::new(),
            })],
            ..Default::default()
        };
        let state = SelectionState::default();
        let scrolled = |_: usize| 200.0;
        state.press(TAG, &doc, &Grid, (5.0, 10.0), 3, &scrolled);
        assert_eq!(selected(&state, &doc).as_deref(), Some("third"));
    }
}
