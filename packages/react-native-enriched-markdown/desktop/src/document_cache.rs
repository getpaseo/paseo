//! The parsed and laid-out messages. Measuring, on the layout thread, and
//! rendering, on the UI thread, share them.

use crate::layout::{layout_document, LaidOutDocument};
use crate::model::{AstNode, MarkdownSnapshot};
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard, Weak};

/// Messages kept after nothing shows them, so scrolling back skips the parse.
const RECENT_DOCUMENTS: usize = 64;
/// Bytes of parsed Markdown those messages may hold between them.
const RECENT_BYTES: usize = 4 * 1024 * 1024;
/// Widths kept per message: a measure and the render after it may differ.
const CACHED_WIDTHS: usize = 2;

#[cfg(test)]
thread_local! {
    pub(crate) static SNAPSHOT_PARSES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    pub(crate) static LAYOUT_PASSES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Two widths this close lay out the same.
pub(crate) fn width_key(width: Option<f32>) -> u64 {
    width.map(|w| (w * 10.0).round() as u64).unwrap_or(u64::MAX)
}

type LaidOutWidths = VecDeque<(u64, Arc<LaidOutDocument>)>;

fn laid_out_at(widths: &LaidOutWidths, key: u64) -> Option<Arc<LaidOutDocument>> {
    let found = widths.iter().find(|(width, _)| *width == key);
    found.map(|(_, layout)| layout.clone())
}

/// One parsed message and the layouts built from it.
pub(crate) struct Document {
    snapshot: MarkdownSnapshot,
    bytes: usize,
    widths: Mutex<LaidOutWidths>,
}

impl Document {
    pub(crate) fn new(snapshot: MarkdownSnapshot) -> Self {
        Self {
            bytes: parsed_bytes(&snapshot.ast),
            snapshot,
            widths: Mutex::default(),
        }
    }

    pub(crate) fn layout(&self, max_width: Option<f32>) -> Arc<LaidOutDocument> {
        let key = width_key(max_width);
        if let Some(kept) = laid_out_at(&self.widths(), key) {
            return kept;
        }
        #[cfg(test)]
        LAYOUT_PASSES.set(LAYOUT_PASSES.get() + 1);
        let layout = Arc::new(layout_document(&self.snapshot, max_width));

        // Either thread may have kept this width while the other was laying out.
        let mut widths = self.widths();
        if let Some(kept) = laid_out_at(&widths, key) {
            return kept;
        }
        if widths.len() >= CACHED_WIDTHS {
            widths.pop_front();
        }
        widths.push_back((key, layout.clone()));
        layout
    }

    fn widths(&self) -> MutexGuard<'_, LaidOutWidths> {
        self.widths.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// What a parsed message holds, near enough: its nodes and their text.
fn parsed_bytes(node: &AstNode) -> usize {
    let text = node.content.as_ref().map_or(0, String::len);
    let attributes: usize = node
        .attributes
        .iter()
        .flatten()
        .map(|(name, value)| name.len() + value.len())
        .sum();
    let tokens = node.tokens.as_ref().map_or(0, |tokens| {
        std::mem::size_of_val::<[(usize, usize, u8)]>(tokens)
    });
    let children: usize = node.children_slice().iter().map(parsed_bytes).sum();
    std::mem::size_of::<AstNode>() + text + attributes + tokens + children
}

/// Messages by content hash. A document anyone holds is never parsed again; one
/// nobody holds stays only while it is among the recent ones.
#[derive(Default)]
pub(crate) struct DocumentCache {
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    /// Least recently asked for first.
    recent: VecDeque<Arc<Document>>,
    live: HashMap<u64, Weak<Document>>,
}

impl State {
    fn get(&mut self, content_hash: u64) -> Option<Arc<Document>> {
        let document = self.live.get(&content_hash)?.upgrade()?;
        self.keep(document.clone());
        Some(document)
    }

    fn keep(&mut self, document: Arc<Document>) {
        self.recent.retain(|other| !Arc::ptr_eq(other, &document));
        if document.bytes > RECENT_BYTES {
            return;
        }
        self.recent.push_back(document);
        let mut bytes: usize = self.recent.iter().map(|document| document.bytes).sum();
        while self.recent.len() > RECENT_DOCUMENTS || bytes > RECENT_BYTES {
            let Some(oldest) = self.recent.pop_front() else {
                break;
            };
            bytes -= oldest.bytes;
        }
    }
}

impl DocumentCache {
    /// The document for `content_hash`, parsing it if nothing has it.
    pub(crate) fn document(
        &self,
        content_hash: u64,
        parse: impl FnOnce() -> serde_json::Result<MarkdownSnapshot>,
    ) -> Option<Arc<Document>> {
        if let Some(kept) = self.state().get(content_hash) {
            return Some(kept);
        }
        #[cfg(test)]
        SNAPSHOT_PARSES.set(SNAPSHOT_PARSES.get() + 1);
        let snapshot = match parse() {
            Ok(snapshot) => snapshot,
            Err(error) => {
                log::error!("failed to parse markdown snapshot: {error}");
                return None;
            }
        };

        let mut state = self.state();
        // Either thread may have parsed it while the other was.
        if let Some(kept) = state.get(content_hash) {
            return Some(kept);
        }
        let document = Arc::new(Document::new(snapshot));
        state.live.retain(|_, document| document.strong_count() > 0);
        state.live.insert(content_hash, Arc::downgrade(&document));
        state.keep(document.clone());
        Some(document)
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
}
