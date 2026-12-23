//! Selection follows the pointer. The platform counts clicks; Ghostty decides
//! what a press and a drag select. The highlight is painted from
//! [`Row::selection`](crate::Row::selection).

use std::ptr;

use crate::error::{check, encode, expect, present, Error};
use crate::ffi;
use crate::selectors::{FormatterOption, GestureData, GestureOption};
use crate::surface::{Pointer, SurfaceGeometry};
use crate::terminal::Terminal;

/// What a press selects, and the unit a following drag extends by.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Click {
    Single,
    /// Selects words.
    Double,
    /// Selects lines.
    Triple,
}

/// Which way a drag wants the viewport to move.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Autoscroll {
    Up,
    Down,
}

/// Ghostty's gesture and the reusable events that feed it.
pub(crate) struct Gesture {
    gesture: ffi::GhosttySelectionGesture,
    press: ffi::GhosttySelectionGestureEvent,
    drag: ffi::GhosttySelectionGestureEvent,
    release: ffi::GhosttySelectionGestureEvent,
    tick: ffi::GhosttySelectionGestureEvent,
}

impl Gesture {
    pub(crate) fn new() -> Result<Gesture, Error> {
        let mut new = Gesture {
            gesture: ptr::null_mut(),
            press: ptr::null_mut(),
            drag: ptr::null_mut(),
            release: ptr::null_mut(),
            tick: ptr::null_mut(),
        };
        // SAFETY: each handle is owned by `new`, whose drop accepts NULL.
        check(unsafe { ffi::ghostty_selection_gesture_new(ptr::null(), &mut new.gesture) })?;
        for (event, kind) in [
            (
                &mut new.press,
                ffi::GHOSTTY_SELECTION_GESTURE_EVENT_TYPE_PRESS,
            ),
            (
                &mut new.drag,
                ffi::GHOSTTY_SELECTION_GESTURE_EVENT_TYPE_DRAG,
            ),
            (
                &mut new.release,
                ffi::GHOSTTY_SELECTION_GESTURE_EVENT_TYPE_RELEASE,
            ),
            (
                &mut new.tick,
                ffi::GHOSTTY_SELECTION_GESTURE_EVENT_TYPE_AUTOSCROLL_TICK,
            ),
        ] {
            // SAFETY: as above.
            check(unsafe { ffi::ghostty_selection_gesture_event_new(ptr::null(), event, kind) })?;
        }
        Ok(new)
    }
}

impl Drop for Gesture {
    fn drop(&mut self) {
        // SAFETY: owned here, and freeing NULL is a no-op. The NULL terminal says
        // there is nothing to release in one: the gesture is unused or its
        // terminal is already freed.
        unsafe {
            for event in [self.press, self.drag, self.release, self.tick] {
                ffi::ghostty_selection_gesture_event_free(event);
            }
            ffi::ghostty_selection_gesture_free(self.gesture, ptr::null_mut());
        }
    }
}

pub struct Selection<'a> {
    pub(crate) terminal: &'a mut Terminal,
}

/// A cell by its page, column and row.
type Cell = (usize, u16, u16);

/// Everything that painting the selection depends on. Compare two, taken with no
/// write between them, to tell whether a change in between shows.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Shown {
    /// Rows above the viewport.
    scrolled: u64,
    /// Both ends, and whether they span a block.
    ends: Option<([Cell; 2], bool)>,
}

impl Selection<'_> {
    /// The columns and rows a pointer can be over.
    pub fn grid(&self) -> (u16, u16) {
        (self.terminal.cols(), self.terminal.rows())
    }

    pub fn shown(&self) -> Shown {
        let end = |at: ffi::GhosttyGridRef| (at.node as usize, at.x, at.y);
        Shown {
            scrolled: self.terminal.scrollbar().offset,
            ends: self.terminal.selected().map(|selection| {
                (
                    [end(selection.start), end(selection.end)],
                    selection.rectangle,
                )
            }),
        }
    }

    /// Starts a selection. A single click only clears the previous one.
    pub fn press(&mut self, pointer: Pointer, geometry: &SurfaceGeometry, click: Click) {
        let behavior = match click {
            Click::Single => ffi::GHOSTTY_SELECTION_GESTURE_BEHAVIOR_CELL,
            Click::Double => ffi::GHOSTTY_SELECTION_GESTURE_BEHAVIOR_WORD,
            Click::Triple => ffi::GHOSTTY_SELECTION_GESTURE_BEHAVIOR_LINE,
        };
        // Without a timestamp every press counts as a first click, so the
        // platform's click count alone picks the behavior.
        let behaviors = ffi::GhosttySelectionGestureBehaviors {
            single_click: behavior,
            double_click: behavior,
            triple_click: behavior,
        };
        let event = self.terminal.gesture.press;
        set(event, GestureOption::BEHAVIORS, &behaviors);
        self.point_at(event, pointer, geometry);
        let selection = self.apply(event);
        self.terminal.select(selection.as_ref());
    }

    /// Extends the selection to the pointer. A rectangle selects a block.
    pub fn drag(&mut self, pointer: Pointer, geometry: &SurfaceGeometry, rectangle: bool) {
        let selection = self.drag_to(pointer, geometry, rectangle);
        self.terminal.select(selection.as_ref());
    }

    /// Selects from where the last press was to the pointer, as a Shift+click
    /// does. Returns `false` and changes nothing without a press to extend from,
    /// or with nothing between the two.
    pub fn extend(&mut self, pointer: Pointer, geometry: &SurfaceGeometry) -> bool {
        let mut anchor = ffi::GhosttyGridRef::default();
        if !self.get(GestureData::ANCHOR, &mut anchor) {
            return false;
        }
        let selection = self.drag_to(pointer, geometry, false);
        if let Some(selection) = &selection {
            self.terminal.select(Some(selection));
        }
        selection.is_some()
    }

    pub fn release(&mut self) {
        let event = self.terminal.gesture.release;
        self.apply(event);
    }

    /// Set while a drag is beyond the top or bottom edge. Until it clears, call
    /// [`autoscroll_tick`](Self::autoscroll_tick) on a timer.
    pub fn autoscroll(&self) -> Option<Autoscroll> {
        let mut direction = 0;
        self.get(GestureData::AUTOSCROLL, &mut direction);
        match direction {
            ffi::GHOSTTY_SELECTION_GESTURE_AUTOSCROLL_UP => Some(Autoscroll::Up),
            ffi::GHOSTTY_SELECTION_GESTURE_AUTOSCROLL_DOWN => Some(Autoscroll::Down),
            _ => None,
        }
    }

    /// Scrolls one row toward the pointer and extends the selection there.
    pub fn autoscroll_tick(
        &mut self,
        pointer: Pointer,
        geometry: &SurfaceGeometry,
        rectangle: bool,
    ) {
        let event = self.terminal.gesture.tick;
        let cell = self.cell(pointer, geometry);
        set(event, GestureOption::VIEWPORT, &cell);
        self.position(event, pointer);
        self.shape(event, geometry, rectangle);
        // Nothing to scroll leaves the selection as it is.
        if let Some(selection) = self.apply(event) {
            self.terminal.select(Some(&selection));
        }
    }

    pub fn select_all(&mut self) {
        let mut selection = ffi::GhosttySelection::default();
        // SAFETY: the terminal is live.
        let found = present(unsafe {
            ffi::ghostty_terminal_select_all(self.terminal.raw(), &mut selection)
        });
        self.terminal.select(found.then_some(&selection));
    }

    pub fn clear(&mut self) {
        // SAFETY: the gesture was used with this terminal only.
        unsafe {
            ffi::ghostty_selection_gesture_reset(self.terminal.gesture.gesture, self.terminal.raw())
        };
        self.terminal.select(None);
    }

    /// Whether anything is selected, in view or not.
    pub fn is_active(&self) -> bool {
        self.terminal.selected().is_some()
    }

    /// The selected text as it would be copied: wrapped lines joined and
    /// trailing spaces removed.
    pub fn text(&self) -> Option<String> {
        let selection = self.terminal.selected()?;
        Some(format(self.terminal.raw(), &selection))
    }

    /// What a drag to the pointer selects from the last press.
    fn drag_to(
        &mut self,
        pointer: Pointer,
        geometry: &SurfaceGeometry,
        rectangle: bool,
    ) -> Option<ffi::GhosttySelection> {
        let event = self.terminal.gesture.drag;
        self.point_at(event, pointer, geometry);
        self.shape(event, geometry, rectangle);
        self.apply(event)
    }

    /// Returns whether the gesture has a value for `data`.
    fn get<T>(&self, data: GestureData<T>, out: &mut T) -> bool {
        let out = ptr::from_mut(out).cast();
        // SAFETY: the selector fixes `T`.
        present(unsafe {
            ffi::ghostty_selection_gesture_get(
                self.terminal.gesture.gesture,
                self.terminal.raw(),
                data.raw(),
                out,
            )
        })
    }

    fn cell(&self, pointer: Pointer, geometry: &SurfaceGeometry) -> ffi::GhosttyPointCoordinate {
        geometry.cell(pointer, self.terminal.cols(), self.terminal.rows())
    }

    fn point_at(
        &self,
        event: ffi::GhosttySelectionGestureEvent,
        pointer: Pointer,
        geometry: &SurfaceGeometry,
    ) {
        let point = ffi::GhosttyPoint {
            tag: ffi::GHOSTTY_POINT_TAG_VIEWPORT,
            value: ffi::GhosttyPointValue {
                coordinate: self.cell(pointer, geometry),
            },
        };
        let mut reference = ffi::GhosttyGridRef::default();
        // SAFETY: the point is inside the viewport.
        expect(unsafe {
            ffi::ghostty_terminal_grid_ref(self.terminal.raw(), point, &mut reference)
        });
        set(event, GestureOption::REF, &reference);
        self.position(event, pointer);
    }

    fn position(&self, event: ffi::GhosttySelectionGestureEvent, pointer: Pointer) {
        let position = ffi::GhosttySurfacePosition {
            x: f64::from(pointer.x),
            y: f64::from(pointer.y),
        };
        set(event, GestureOption::POSITION, &position);
    }

    /// What a drag needs besides the pointer.
    fn shape(
        &self,
        event: ffi::GhosttySelectionGestureEvent,
        geometry: &SurfaceGeometry,
        rectangle: bool,
    ) {
        let geometry = ffi::GhosttySelectionGestureGeometry {
            columns: u32::from(self.terminal.cols()),
            cell_width: geometry.cell_width.get(),
            padding_left: geometry.padding_left,
            screen_height: geometry.screen_height.get(),
        };
        set(event, GestureOption::GEOMETRY, &geometry);
        set(event, GestureOption::RECTANGLE, &rectangle);
    }

    fn apply(&mut self, event: ffi::GhosttySelectionGestureEvent) -> Option<ffi::GhosttySelection> {
        let mut selection = ffi::GhosttySelection::default();
        // SAFETY: the gesture and event are live, and the terminal is borrowed.
        let result = unsafe {
            ffi::ghostty_selection_gesture_event(
                self.terminal.gesture.gesture,
                self.terminal.raw(),
                event,
                &mut selection,
            )
        };
        present(result).then_some(selection)
    }
}

fn set<T>(event: ffi::GhosttySelectionGestureEvent, option: GestureOption<T>, value: &T) {
    let value = ptr::from_ref(value).cast();
    // SAFETY: the selector fixes `T`, and the library copies the value.
    expect(unsafe { ffi::ghostty_selection_gesture_event_set(event, option.raw(), value) });
}

fn format(terminal: ffi::GhosttyTerminal, selection: &ffi::GhosttySelection) -> String {
    let mut formatter = ptr::null_mut();
    // SAFETY: the formatter is freed below, before the terminal can change.
    expect(unsafe { ffi::ghostty_formatter_terminal_new(ptr::null(), &mut formatter, terminal) });
    set_formatter(formatter, FormatterOption::UNWRAP, &true);
    set_formatter(formatter, FormatterOption::SELECTION, selection);
    let text = encode(|buffer, len, written| {
        // SAFETY: the buffer is valid for `len` bytes.
        unsafe { ffi::ghostty_formatter_format_buf(formatter, buffer, len, written) }
    });
    // SAFETY: freed once.
    unsafe { ffi::ghostty_formatter_free(formatter) };
    String::from_utf8_lossy(&text.expect("formatting a selection")).into_owned()
}

fn set_formatter<T>(formatter: ffi::GhosttyFormatter, option: FormatterOption<T>, value: &T) {
    let value = ptr::from_ref(value).cast();
    // SAFETY: the selector fixes `T`, and the library copies the value.
    expect(unsafe { ffi::ghostty_formatter_set(formatter, option.raw(), value) });
}
