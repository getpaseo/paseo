//! The terminal as a platform input method sees it: somewhere to type, holding
//! only what is being composed. The program is sent what the input method
//! commits, and nothing before.

use std::ops::Range;

use gpui::{
    App, Bounds, ClipboardItem, Context, ElementInputHandler, Entity, EntityInputHandler,
    InputHandler, Keystroke, Pixels, Point, TextInputConfiguration, UTF16Selection, Window,
};

use super::{SurfaceEvent, TerminalSurface};

#[derive(Default)]
pub(super) struct Ime {
    composition: Option<Composition>,
    /// The last press the window dispatched: what the next commit is for,
    /// unless the input method composes first.
    pressed: Option<Keystroke>,
}

struct Composition {
    text: String,
    /// The input method's caret or selection in `text`, in UTF-16 units.
    selected: Range<usize>,
    /// The session's [`crate::session::TerminalSession::erased`] when it began.
    erased: u64,
}

impl Composition {
    fn len(&self) -> usize {
        self.text.encode_utf16().count()
    }
}

impl Ime {
    /// The text being composed.
    pub fn composing(&self) -> Option<&str> {
        self.composition
            .as_ref()
            .map(|composition| composition.text.as_str())
    }

    pub fn cancel(&mut self) {
        self.composition = None;
    }

    /// Cancels a composition begun over what the session has since erased.
    pub fn cancel_if_erased(&mut self, erased: u64) {
        if self
            .composition
            .as_ref()
            .is_some_and(|composition| composition.erased != erased)
        {
            self.cancel();
        }
    }

    pub fn pressed(&mut self, keystroke: &Keystroke) {
        self.pressed = Some(keystroke.clone());
    }
}

impl EntityInputHandler for TerminalSurface {
    fn text_for_range(
        &mut self,
        range: Range<usize>,
        adjusted: &mut Option<Range<usize>>,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<String> {
        let composition = self.ime.composition.as_ref()?;
        let len = composition.len();
        let range = range.start.min(len)..range.end.min(len);
        let text: Vec<u16> = composition.text.encode_utf16().collect();
        let part = String::from_utf16_lossy(text.get(range.clone())?);
        *adjusted = Some(range);
        Some(part)
    }

    fn selected_text_range(
        &mut self,
        _ignore_disabled_input: bool,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<UTF16Selection> {
        let range = self
            .ime
            .composition
            .as_ref()
            .map_or(0..0, |composition| composition.selected.clone());
        Some(UTF16Selection {
            range,
            reversed: false,
        })
    }

    fn marked_text_range(
        &self,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<Range<usize>> {
        let composition = self.ime.composition.as_ref()?;
        Some(0..composition.len())
    }

    fn unmark_text(&mut self, _window: &mut Window, cx: &mut Context<Self>) {
        self.ime.cancel();
        cx.notify();
    }

    fn replace_text_in_range(
        &mut self,
        _range: Option<Range<usize>>,
        text: &str,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.ime.cancel();
        let key = self.ime.pressed.take();
        if !text.is_empty() {
            cx.emit(SurfaceEvent::Text {
                text: text.to_string(),
                key,
            });
        }
        cx.notify();
    }

    fn replace_and_mark_text_in_range(
        &mut self,
        _range: Option<Range<usize>>,
        text: &str,
        selected: Option<Range<usize>>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if text.is_empty() {
            self.ime.cancel();
        } else {
            // It is shown at the cursor, so the cursor has to be on screen.
            if self.ime.composition.is_none() {
                self.session().scroll_to_bottom();
            }
            let len = text.encode_utf16().count();
            let selected =
                selected.map_or(len..len, |range| range.start.min(len)..range.end.min(len));
            self.ime.pressed = None;
            self.ime.composition = Some(Composition {
                text: text.to_string(),
                selected,
                erased: self.session().erased(),
            });
        }
        window.invalidate_character_coordinates();
        cx.notify();
    }

    /// Where the input method puts its candidates: the cell under `range` of
    /// what it is composing, or the cursor's.
    fn bounds_for_range(
        &mut self,
        range: Range<usize>,
        _element_bounds: Bounds<Pixels>,
        window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<Bounds<Pixels>> {
        let text = self.ime.composing().unwrap_or_default();
        let preedit = self
            .frame
            .as_ref()?
            .preedit(text, self.bounds.get(), window);
        Some(preedit.cell_at(range.start))
    }

    fn character_index_for_point(
        &mut self,
        _point: Point<Pixels>,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<usize> {
        None
    }
}

/// The surface's input handler. GPUI's own for a view, except that macOS repeats
/// a held key instead of offering its accents.
pub struct TextInput(ElementInputHandler<TerminalSurface>);

impl TextInput {
    pub fn new(bounds: Bounds<Pixels>, surface: Entity<TerminalSurface>) -> TextInput {
        TextInput(ElementInputHandler::new(bounds, surface))
    }
}

impl InputHandler for TextInput {
    fn apple_press_and_hold_enabled(&mut self) -> bool {
        false
    }

    fn selected_text_range(
        &mut self,
        ignore_disabled_input: bool,
        window: &mut Window,
        cx: &mut App,
    ) -> Option<UTF16Selection> {
        self.0
            .selected_text_range(ignore_disabled_input, window, cx)
    }

    fn marked_text_range(&mut self, window: &mut Window, cx: &mut App) -> Option<Range<usize>> {
        self.0.marked_text_range(window, cx)
    }

    fn text_for_range(
        &mut self,
        range: Range<usize>,
        adjusted: &mut Option<Range<usize>>,
        window: &mut Window,
        cx: &mut App,
    ) -> Option<String> {
        self.0.text_for_range(range, adjusted, window, cx)
    }

    fn replace_text_in_range(
        &mut self,
        range: Option<Range<usize>>,
        text: &str,
        window: &mut Window,
        cx: &mut App,
    ) {
        self.0.replace_text_in_range(range, text, window, cx);
    }

    fn replace_and_mark_text_in_range(
        &mut self,
        range: Option<Range<usize>>,
        text: &str,
        selected: Option<Range<usize>>,
        window: &mut Window,
        cx: &mut App,
    ) {
        self.0
            .replace_and_mark_text_in_range(range, text, selected, window, cx);
    }

    fn unmark_text(&mut self, window: &mut Window, cx: &mut App) {
        self.0.unmark_text(window, cx);
    }

    fn paste(&mut self, item: ClipboardItem, window: &mut Window, cx: &mut App) {
        self.0.paste(item, window, cx);
    }

    fn bounds_for_range(
        &mut self,
        range: Range<usize>,
        window: &mut Window,
        cx: &mut App,
    ) -> Option<Bounds<Pixels>> {
        self.0.bounds_for_range(range, window, cx)
    }

    fn selection_bounds_for_range(
        &mut self,
        range: Range<usize>,
        window: &mut Window,
        cx: &mut App,
    ) -> Vec<Bounds<Pixels>> {
        self.0.selection_bounds_for_range(range, window, cx)
    }

    fn character_index_for_point(
        &mut self,
        point: Point<Pixels>,
        window: &mut Window,
        cx: &mut App,
    ) -> Option<usize> {
        self.0.character_index_for_point(point, window, cx)
    }

    fn set_selected_text_range(&mut self, range: Range<usize>, window: &mut Window, cx: &mut App) {
        self.0.set_selected_text_range(range, window, cx);
    }

    fn element_bounds(&mut self, window: &mut Window, cx: &mut App) -> Option<Bounds<Pixels>> {
        self.0.element_bounds(window, cx)
    }

    fn text_length_utf16(&mut self, window: &mut Window, cx: &mut App) -> Option<usize> {
        self.0.text_length_utf16(window, cx)
    }

    fn accepts_text_input(&mut self, window: &mut Window, cx: &mut App) -> bool {
        self.0.accepts_text_input(window, cx)
    }

    fn prefers_ime_for_printable_keys(&mut self, window: &mut Window, cx: &mut App) -> bool {
        self.0.prefers_ime_for_printable_keys(window, cx)
    }

    fn text_input_configuration(
        &mut self,
        window: &mut Window,
        cx: &mut App,
    ) -> TextInputConfiguration {
        self.0.text_input_configuration(window, cx)
    }

    fn text_input_editable_range(
        &mut self,
        window: &mut Window,
        cx: &mut App,
    ) -> Option<Range<usize>> {
        self.0.text_input_editable_range(window, cx)
    }
}
