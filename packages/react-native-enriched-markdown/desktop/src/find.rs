//! Find in a rendered message: which text matches, where the active match is,
//! and what the view reports back.
//!
//! Matching follows web: the query's words, case-insensitively, across any
//! whitespace between them, inside one block of rendered text. Both sides run
//! `find-vectors.json`.

use crate::layout::LaidOutDocument;
use crate::selection::{
    paragraph_text, text_blocks, BlockSource, TextBlock, TextGeometry, TextScroller,
};
use regex::{Regex, RegexBuilder};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::ops::Range;
use std::sync::{Arc, Mutex, MutexGuard};

/// What JavaScript's `\s`, `trim` and `split` call whitespace.
const SPACES: [(char, char); 10] = [
    ('\t', '\r'),
    (' ', ' '),
    ('\u{A0}', '\u{A0}'),
    ('\u{1680}', '\u{1680}'),
    ('\u{2000}', '\u{200A}'),
    ('\u{2028}', '\u{2029}'),
    ('\u{202F}', '\u{202F}'),
    ('\u{205F}', '\u{205F}'),
    ('\u{3000}', '\u{3000}'),
    ('\u{FEFF}', '\u{FEFF}'),
];

fn is_space(c: char) -> bool {
    SPACES.iter().any(|&(from, to)| (from..=to).contains(&c))
}

/// The expression for `query`, or `None` when it has no words. Its case folding
/// is Unicode's simple folding, the same as JavaScript's `/iu`.
fn pattern(query: &str) -> Option<Regex> {
    let words: Vec<String> = query
        .split(is_space)
        .filter(|word| !word.is_empty())
        .map(regex::escape)
        .collect();
    if words.is_empty() {
        return None;
    }
    let spaces: String = SPACES
        .iter()
        .map(|&(from, to)| format!("\\u{{{:X}}}-\\u{{{:X}}}", from as u32, to as u32))
        .collect();
    RegexBuilder::new(&words.join(&format!("[{spaces}]+")))
        .case_insensitive(true)
        // A pasted paragraph is a valid query.
        .size_limit(usize::MAX)
        .build()
        .ok()
}

/// A block's text as a reader sees it: without the characters that only hold
/// room for an inline image.
fn searched_text(block: &TextBlock<'_>) -> String {
    let mut text = paragraph_text(block.paragraph);
    for atom in block.atoms.iter().rev() {
        text.replace_range(atom.byte_range.clone(), "");
    }
    text
}

/// `range` of the searched text as a range of the block's text.
fn in_block(block: &TextBlock<'_>, range: Range<usize>) -> Range<usize> {
    let Range { mut start, mut end } = range;
    for atom in block.atoms {
        if atom.byte_range.start <= start {
            start += atom.byte_range.len();
        }
        if atom.byte_range.start < end {
            end += atom.byte_range.len();
        }
    }
    start..end
}

/// One occurrence: a block of the document and the bytes of its text.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct FindMatch {
    pub(crate) source: BlockSource,
    pub(crate) range: Range<usize>,
}

/// Where the active match is, in the view's coordinates.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct MatchRect {
    pub(crate) top: f32,
    /// Ignores sideways scrolling.
    pub(crate) left: f32,
    pub(crate) width: f32,
    pub(crate) height: f32,
    /// The match is in a table or code block that scrolls sideways, which the
    /// view does itself.
    pub(crate) in_scroller: bool,
}

/// Where the active match starts inside the table or code block that scrolls it:
/// the box of its first line, which is what a reader has to see.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Reveal {
    pub(crate) scroller: TextScroller,
    /// From the start of the scrolled content.
    pub(crate) left: f32,
    pub(crate) width: f32,
}

impl Reveal {
    /// The sideways scroll that shows the match, or `None` if `current` does.
    pub(crate) fn scroll_from(&self, current: f32) -> Option<f32> {
        let TextScroller {
            viewport, content, ..
        } = self.scroller;
        if self.left >= current && self.left + self.width <= current + viewport {
            return None;
        }
        // Centred, or from its start when it is wider than what shows.
        let centred = self.left - (viewport - self.width).max(0.0) / 2.0;
        Some(centred.clamp(0.0, (content - viewport).max(0.0)))
    }
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ActiveMatch {
    pub(crate) found: FindMatch,
    pub(crate) rect: MatchRect,
    pub(crate) reveal: Option<Reveal>,
}

#[derive(Debug, Default, PartialEq)]
pub(crate) struct FindResult {
    pub(crate) count: usize,
    pub(crate) active: Option<ActiveMatch>,
}

impl FindResult {
    /// The `onFindResult` payload, naming the request it answers: a caller that
    /// has since asked for something else can tell this answer is stale.
    fn payload(&self, query: &str, active: Option<usize>) -> Value {
        let mut payload = json!({ "count": self.count, "query": query });
        if let Some(index) = active {
            payload["activeIndex"] = index.into();
        }
        if let Some(ActiveMatch { rect, .. }) = &self.active {
            payload["activeRect"] = json!({
                "top": rect.top,
                "left": rect.left,
                "width": rect.width,
                "height": rect.height,
                "inScroller": rect.in_scroller,
            });
        }
        payload
    }
}

/// Counts every match and places only the active one, so the cost of a result
/// does not grow with the number of rectangles.
fn find_in_document(
    doc: &LaidOutDocument,
    pattern: &Regex,
    active: Option<usize>,
    geometry: &dyn TextGeometry,
) -> FindResult {
    let mut result = FindResult::default();
    for block in text_blocks(doc) {
        for found in pattern.find_iter(&searched_text(&block)) {
            if active == Some(result.count) {
                result.active = place(&block, in_block(&block, found.range()), geometry);
            }
            result.count += 1;
        }
    }
    result
}

/// The match at `range` of `block`, with the box around it.
fn place(
    block: &TextBlock<'_>,
    range: Range<usize>,
    geometry: &dyn TextGeometry,
) -> Option<ActiveMatch> {
    let text = paragraph_text(block.paragraph);
    let (mut left, mut top, mut right, mut bottom) = (f32::MAX, f32::MAX, f32::MIN, f32::MIN);
    // One hard line at a time: the shaper stretches a line that ends in a break
    // to the edge of the paragraph.
    let mut at = range.start;
    let mut first = None;
    for line in text.get(range.clone())?.split('\n') {
        if !line.is_empty() {
            for rect in geometry.range_rects(block.paragraph, block.width, at..at + line.len()) {
                first.get_or_insert(rect);
                left = left.min(rect.x);
                top = top.min(rect.y);
                right = right.max(rect.x + rect.width);
                bottom = bottom.max(rect.y + rect.height);
            }
        }
        at += line.len() + 1;
    }
    let first = first?;
    let left_in_view = block.origin.0 + left;
    Some(ActiveMatch {
        found: FindMatch {
            source: block.source,
            range,
        },
        rect: MatchRect {
            top: block.origin.1 + top,
            left: left_in_view,
            width: right - left,
            height: bottom - top,
            in_scroller: block.scroller.is_some(),
        },
        reveal: block.scroller.map(|scroller| Reveal {
            scroller,
            left: block.origin.0 + first.x - scroller.left,
            width: first.width,
        }),
    })
}

/// What a view's props ask for: the query and the index of the active match.
fn requested(props: &Value) -> Option<(&str, Option<usize>)> {
    let query = props.get("findQuery")?.as_str()?;
    if query.chars().all(is_space) {
        return None;
    }
    // Negative means no match is active.
    let active = props.get("findActiveIndex").and_then(Value::as_u64);
    Some((query, active.and_then(|index| usize::try_from(index).ok())))
}

pub(crate) fn is_searching(props: &Value) -> bool {
    requested(props).is_some()
}

#[derive(PartialEq)]
struct Reported {
    content_hash: u64,
    payload: Value,
}

#[derive(PartialEq)]
struct Revealed {
    found: FindMatch,
    viewport: f32,
    generation: u64,
}

struct View {
    doc: Arc<LaidOutDocument>,
    query: String,
    active: Option<usize>,
    result: Arc<FindResult>,
    reported: Option<Reported>,
    revealed: Option<Revealed>,
}

/// What each view was asked to find, and what it has already said about it.
#[derive(Default)]
pub(crate) struct FindState {
    views: Mutex<HashMap<i32, View>>,
}

impl FindState {
    /// The result for the view `tag`, or `None` when it is not being searched.
    /// Computed once for each layout, query and index.
    pub(crate) fn result(
        &self,
        tag: i32,
        props: &Value,
        doc: &Arc<LaidOutDocument>,
        geometry: &dyn TextGeometry,
    ) -> Option<Arc<FindResult>> {
        let Some((query, active)) = requested(props) else {
            self.forget(tag);
            return None;
        };
        let mut views = self.views();
        let held = views.get(&tag);
        if let Some(view) = held {
            if Arc::ptr_eq(&view.doc, doc) && view.query == query && view.active == active {
                return Some(view.result.clone());
            }
        }
        let result = Arc::new(find_in_document(doc, &pattern(query)?, active, geometry));
        // A new ask is revealed again, even where it lands on an earlier match.
        let (reported, revealed) = views.remove(&tag).map_or((None, None), |view| {
            let same_ask = view.query == query && view.active == active;
            (view.reported, view.revealed.filter(|_| same_ask))
        });
        views.insert(
            tag,
            View {
                doc: doc.clone(),
                query: query.to_string(),
                active,
                result: result.clone(),
                reported,
                revealed,
            },
        );
        Some(result)
    }

    /// The `onFindResult` payload to send, or `None` when nothing changed.
    pub(crate) fn report(
        &self,
        tag: i32,
        props: &Value,
        doc: &Arc<LaidOutDocument>,
        geometry: &dyn TextGeometry,
    ) -> Option<Value> {
        let result = self.result(tag, props, doc, geometry)?;
        let mut views = self.views();
        let view = views.get_mut(&tag)?;
        let payload = result.payload(&view.query, view.active);
        let report = Some(Reported {
            content_hash: doc.content_hash,
            payload: payload.clone(),
        });
        if view.reported == report {
            return None;
        }
        view.reported = report;
        Some(payload)
    }

    /// Whether the active match still has to be scrolled into view in the
    /// scroller of this `generation`. A reader who scrolls away is left there.
    pub(crate) fn reveal_due(&self, tag: i32, generation: u64) -> bool {
        let mut views = self.views();
        let Some(view) = views.get_mut(&tag) else {
            return false;
        };
        let Some(ActiveMatch {
            found,
            reveal: Some(reveal),
            ..
        }) = &view.result.active
        else {
            return false;
        };
        let revealed = Some(Revealed {
            found: found.clone(),
            viewport: reveal.scroller.viewport,
            generation,
        });
        if view.revealed == revealed {
            return false;
        }
        view.revealed = revealed;
        true
    }

    pub(crate) fn forget(&self, tag: i32) {
        self.views().remove(&tag);
    }

    fn views(&self) -> MutexGuard<'_, HashMap<i32, View>> {
        self.views.lock().unwrap_or_else(|e| e.into_inner())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::layout::{layout_document, LaidOutItem};
    use crate::model::MarkdownSnapshot;
    use crate::selection::tests::{doc_of, paragraph, text, Grid};
    use crate::selection::HighlightRect;
    use react_native_gpui::host_component::RichParagraph;
    use serde_json::json;

    const TAG: i32 = 7;

    /// The byte ranges of `text` that `query` matches.
    fn matches_in(query: &str, text: &str) -> Vec<Range<usize>> {
        pattern(query).map_or_else(Vec::new, |pattern| {
            pattern.find_iter(text).map(|found| found.range()).collect()
        })
    }

    fn search(doc: &LaidOutDocument, query: &str, active: i64) -> Arc<FindResult> {
        let props = json!({ "findQuery": query, "findActiveIndex": active });
        FindState::default()
            .result(TAG, &props, &Arc::new(doc.clone()), &Grid)
            .expect("a search")
    }

    fn active(doc: &LaidOutDocument, query: &str, index: i64) -> ActiveMatch {
        search(doc, query, index)
            .active
            .clone()
            .expect("an active match")
    }

    fn code_block(content: &str) -> Value {
        json!({ "type": "CodeBlock", "content": content })
    }

    fn table(cells: &[&str]) -> Value {
        let cells: Vec<Value> = cells
            .iter()
            .map(|cell| json!({ "type": "TableCell", "children": [text(cell)] }))
            .collect();
        json!({ "type": "Table", "children": [{ "type": "TableRow", "children": cells }] })
    }

    #[test]
    fn matching_follows_the_web_rule_on_the_shared_vectors() {
        #[derive(serde::Deserialize)]
        struct Vector {
            name: String,
            query: String,
            text: String,
            ranges: Vec<(usize, usize)>,
        }
        let vectors: Vec<Vector> =
            serde_json::from_str(include_str!("../find-vectors.json")).expect("vectors");
        let utf16 = |text: &str, offset: usize| text[..offset].encode_utf16().count();
        let wrong: Vec<String> = vectors
            .iter()
            .filter_map(|vector| {
                let found: Vec<(usize, usize)> = matches_in(&vector.query, &vector.text)
                    .into_iter()
                    .map(|range| {
                        (
                            utf16(&vector.text, range.start),
                            utf16(&vector.text, range.end),
                        )
                    })
                    .collect();
                (found != vector.ranges)
                    .then(|| format!("{}: native {found:?} web {:?}", vector.name, vector.ranges))
            })
            .collect();
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    #[test]
    fn every_block_is_searched_on_its_own_and_in_reading_order() {
        let doc = doc_of(json!([
            paragraph("needle one"),
            code_block("needle two"),
            table(&["needle three", "needle four"]),
        ]));

        let sources: Vec<BlockSource> = (0..search(&doc, "needle", -1).count)
            .map(|index| active(&doc, "needle", index as i64).found.source)
            .collect();

        assert_eq!(
            sources,
            [
                BlockSource::Paragraph(0),
                BlockSource::Code(1),
                BlockSource::TableCell { item: 2, cell: 0 },
                BlockSource::TableCell { item: 2, cell: 1 },
            ]
        );
        assert_eq!(search(&doc, "one needle", -1).count, 0, "across two blocks");
    }

    #[test]
    fn link_addresses_and_markdown_syntax_are_not_searched() {
        let doc = doc_of(json!([{ "type": "Paragraph", "children": [
            { "type": "Link", "attributes": { "url": "https://example.com/hidden" },
              "children": [text("shown")] },
        ] }]));

        assert_eq!(search(&doc, "shown", -1).count, 1);
        assert_eq!(search(&doc, "hidden", -1).count, 0);
        assert_eq!(search(&doc, "](", -1).count, 0);
    }

    #[test]
    fn an_inline_image_does_not_split_the_words_around_it() {
        let doc = doc_of(json!([{ "type": "Paragraph", "children": [
            text("before "),
            { "type": "Image", "attributes": { "url": "data:image/png;base64,AAAA", "inline": "true" } },
            text("after and after"),
        ] }]));
        let LaidOutItem::Paragraph(laid_out) = &doc.items[0] else {
            panic!("a paragraph");
        };
        assert_eq!(laid_out.image_atoms.len(), 1, "the image is in the line");

        let found = active(&doc, "before after", 0).found;
        let shown: String = laid_out
            .paragraph
            .runs
            .iter()
            .map(|run| run.text.as_str())
            .collect();

        assert!(shown[found.range.clone()].starts_with("before "));
        assert!(shown[found.range].ends_with("after"));
    }

    #[test]
    fn only_the_active_index_has_a_rectangle() {
        let doc = doc_of(json!([paragraph("ab needle needle")]));
        let LaidOutItem::Paragraph(laid_out) = &doc.items[0] else {
            panic!("a paragraph");
        };

        assert_eq!(
            active(&doc, "needle", 1).rect,
            MatchRect {
                top: laid_out.y,
                left: laid_out.x + 100.0,
                width: 60.0,
                height: 20.0,
                in_scroller: false,
            }
        );
        for unset in [-1, 2] {
            let result = search(&doc, "needle", unset);
            assert_eq!(
                (result.count, result.active.is_none()),
                (2, true),
                "{unset}"
            );
        }
    }

    /// Code does not wrap, whatever width the fixed-width shaper would want.
    struct Unwrapped;

    impl TextGeometry for Unwrapped {
        fn index_at(&self, _: &RichParagraph, _: f32, _: f32, _: f32) -> Option<usize> {
            None
        }

        fn range_rects(
            &self,
            paragraph: &RichParagraph,
            _: f32,
            range: Range<usize>,
        ) -> Vec<HighlightRect> {
            Grid.range_rects(paragraph, 1_000_000.0, range)
        }
    }

    /// The real shaper stretches a line that ends in a break to the right edge.
    struct Bleeding;

    impl TextGeometry for Bleeding {
        fn index_at(&self, _: &RichParagraph, _: f32, _: f32, _: f32) -> Option<usize> {
            None
        }

        fn range_rects(
            &self,
            paragraph: &RichParagraph,
            width: f32,
            range: Range<usize>,
        ) -> Vec<HighlightRect> {
            let text: String = paragraph.runs.iter().map(|run| run.text.as_str()).collect();
            let mut rects = Grid.range_rects(paragraph, width, range.clone());
            if text[range].contains('\n') {
                rects[0].width = width - rects[0].x;
            }
            rects
        }
    }

    #[test]
    fn a_match_across_a_hard_break_stops_where_its_lines_end() {
        let doc = Arc::new(doc_of(json!([code_block("say hello\nworld")])));
        let props = json!({ "findQuery": "hello world", "findActiveIndex": 0 });

        let result = FindState::default()
            .result(TAG, &props, &doc, &Bleeding)
            .expect("a search");
        let rect = result.active.as_ref().expect("an active match").rect;

        assert_eq!(
            rect.width, 90.0,
            "from the start of `world` to the end of `hello`"
        );
        assert_eq!(rect.height, 40.0);
    }

    #[test]
    fn a_match_far_along_a_wide_code_line_is_scrolled_to() {
        let mut doc = doc_of(json!([code_block(&format!("{} needle", "x".repeat(200)))]));
        let LaidOutItem::CodeBlock(code) = &mut doc.items[0] else {
            panic!("a code block");
        };
        // As wide as the fixed-width shaper draws the line.
        code.content_width = 2070.0;
        let doc = Arc::new(doc);
        let props = json!({ "findQuery": "needle", "findActiveIndex": 0 });

        let result = FindState::default().result(TAG, &props, &doc, &Unwrapped);
        let found = result
            .expect("a search")
            .active
            .clone()
            .expect("an active match");
        let reveal = found.reveal.expect("the block scrolls");
        let scroll = reveal.scroll_from(0.0).expect("out of view");

        assert!(found.rect.in_scroller);
        assert_eq!(reveal.left, 2010.0);
        let viewport = reveal.scroller.viewport;
        assert!(scroll <= reveal.left && reveal.left + reveal.width <= scroll + viewport);
        assert_eq!(reveal.scroll_from(scroll), None, "already in view");
    }

    #[test]
    fn a_match_wrapping_onto_the_next_code_line_is_scrolled_to_where_it_starts() {
        let mut doc = doc_of(json!([code_block(&format!(
            "{} needle\nsecond",
            "x".repeat(200)
        ))]));
        let LaidOutItem::CodeBlock(code) = &mut doc.items[0] else {
            panic!("a code block");
        };
        code.content_width = 2070.0;
        let doc = Arc::new(doc);
        let props = json!({ "findQuery": "needle second", "findActiveIndex": 0 });

        let result = FindState::default().result(TAG, &props, &doc, &Unwrapped);
        let found = result
            .expect("a search")
            .active
            .clone()
            .expect("an active match");
        let reveal = found.reveal.expect("the block scrolls");

        // `needle`, the first line, though `second` below it starts further left.
        assert_eq!((reveal.left, reveal.width), (2010.0, 60.0));
        assert_eq!((found.rect.width, found.rect.height), (2070.0, 40.0));
    }

    #[test]
    fn a_wide_table_scrolls_by_where_the_cell_is_in_the_table() {
        // Columns too many to squeeze in keep their natural width.
        let cells: Vec<&str> = std::iter::repeat_n("xxxxxxxxxx", 13)
            .chain(["needle"])
            .collect();
        let mut doc = doc_of(json!([paragraph("above"), table(&cells)]));
        let LaidOutItem::Table(laid_out) = &mut doc.items[1] else {
            panic!("a table");
        };
        assert!(laid_out.scrolls());
        // A table that does not start at the left edge, as in a list.
        laid_out.x += 40.0;
        laid_out.cells.iter_mut().for_each(|cell| cell.x += 40.0);
        let cell = laid_out.cells.last().expect("a last cell");
        let in_table = cell.x - laid_out.x + cell.pad_x;

        let reveal = active(&doc, "needle", 0).reveal.expect("the table scrolls");

        assert_eq!(reveal.left, in_table);
        let TextScroller {
            item,
            viewport,
            content,
            ..
        } = reveal.scroller;
        assert_eq!(item, 1);
        let scroll = reveal.scroll_from(0.0).expect("out of view");
        assert!(scroll <= content - viewport);
        assert!(reveal.left + reveal.width <= scroll + viewport);
    }

    #[test]
    fn a_result_is_reported_once_for_each_thing_asked() {
        let state = FindState::default();
        let doc = Arc::new(doc_of(json!([paragraph("needle needle")])));
        let report = |query: &str, index: i64| {
            let props = json!({ "findQuery": query, "findActiveIndex": index });
            state.report(TAG, &props, &doc, &Grid)
        };

        let unset = json!({ "count": 2, "query": "needle" });
        assert_eq!(report("needle", -1), Some(unset));
        assert_eq!(report("needle", -1), None, "nothing changed");
        let second = report("needle", 1).expect("a new index");
        assert_eq!(second["count"], 2);
        assert_eq!(second["activeRect"]["width"], 60.0);
        assert_eq!(second["activeRect"]["inScroller"], false);
        assert_eq!(report("needl", 1).expect("a new query")["count"], 2);
        let absent = json!({ "count": 0, "query": "absent", "activeIndex": 0 });
        assert_eq!(report("absent", 0), Some(absent.clone()));
        assert_eq!(report("", -1), None, "nothing is asked");
        assert_eq!(report("absent", 0), Some(absent), "asked again");
    }

    #[test]
    fn every_request_is_answered_by_name_even_when_the_result_is_the_same() {
        let state = FindState::default();
        let doc = Arc::new(doc_of(json!([paragraph("needle needle")])));
        // Past the last match, so only the request tells these answers apart.
        for (query, index) in [("needle", 5), ("needle", 6), ("needle ", 6)] {
            let props = json!({ "findQuery": query, "findActiveIndex": index });
            assert_eq!(
                state.report(TAG, &props, &doc, &Grid),
                Some(json!({ "count": 2, "query": query, "activeIndex": index })),
            );
        }
    }

    #[test]
    fn new_text_is_reported_even_when_the_numbers_do_not_change() {
        let state = FindState::default();
        let props = json!({ "findQuery": "needle" });
        let report = |content: &str, hash: u64| {
            let mut snapshot: MarkdownSnapshot = serde_json::from_value(json!({
                "ast": { "type": "Document", "children": [paragraph(content)] },
                "style": {},
            }))
            .expect("snapshot");
            snapshot.content_hash = hash;
            let doc = Arc::new(layout_document(&snapshot, Some(600.0)));
            state.report(TAG, &props, &doc, &Grid)
        };

        let found = json!({ "count": 1, "query": "needle" });
        assert_eq!(report("one needle", 1), Some(found.clone()));
        assert_eq!(report("two needle", 2), Some(found));
    }

    #[test]
    fn a_match_is_revealed_once_per_scroller() {
        let state = FindState::default();
        let doc = Arc::new(doc_of(json!([code_block(&format!(
            "{} needle needle",
            "x".repeat(200)
        ))])));
        let search = |index: i64| {
            let props = json!({ "findQuery": "needle", "findActiveIndex": index });
            state.result(TAG, &props, &doc, &Grid)
        };

        search(0);
        assert!(state.reveal_due(TAG, 1));
        search(0);
        assert!(!state.reveal_due(TAG, 1), "the reader may have scrolled");
        assert!(
            state.reveal_due(TAG, 2),
            "a rebuilt scroller starts at zero"
        );
        search(1);
        assert!(state.reveal_due(TAG, 2), "another match");
        search(-1);
        search(1);
        assert!(state.reveal_due(TAG, 2), "the same match, asked for again");
    }
}
