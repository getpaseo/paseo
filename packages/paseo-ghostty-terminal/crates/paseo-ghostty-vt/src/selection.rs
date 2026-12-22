//! Selection follows the pointer. The platform counts clicks; Ghostty decides
//! what a press and a drag select. The highlight is painted from
//! [`Row::selection`](crate::Row::selection).

use std::ptr;

use crate::error::{check, encode, expect, present, Error};
use crate::ffi;
use crate::selectors::{FormatterOption, GestureData, GestureOption};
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

/// The pointer, as a viewport cell and in surface pixels. During a drag outside
/// the surface, pass the nearest cell and the real pixels.
#[derive(Clone, Copy, Debug)]
pub struct Pointer {
    pub column: u16,
    pub row: u16,
    pub x: f64,
    pub y: f64,
}

#[derive(Clone, Copy, Debug)]
pub struct SelectionGeometry {
    pub cell_width: u32,
    pub padding_left: u32,
    pub screen_height: u32,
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

impl Selection<'_> {
    /// Starts a selection. A single click only clears the previous one.
    pub fn press(&mut self, pointer: Pointer, click: Click) {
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
        self.point_at(event, pointer);
        let selection = self.apply(event);
        self.terminal.select(selection.as_ref());
    }

    /// Extends the selection to the pointer. A rectangle selects a block.
    pub fn drag(&mut self, pointer: Pointer, geometry: SelectionGeometry, rectangle: bool) {
        let event = self.terminal.gesture.drag;
        self.point_at(event, pointer);
        self.shape(event, geometry, rectangle);
        let selection = self.apply(event);
        self.terminal.select(selection.as_ref());
    }

    pub fn release(&mut self) {
        let event = self.terminal.gesture.release;
        self.apply(event);
    }

    /// Set while a drag is beyond the top or bottom edge. Until it clears, call
    /// [`autoscroll_tick`](Self::autoscroll_tick) on a timer.
    pub fn autoscroll(&self) -> Option<Autoscroll> {
        let mut direction: ffi::GhosttySelectionGestureAutoscroll = 0;
        let data = GestureData::AUTOSCROLL.raw();
        let out = ptr::from_mut(&mut direction).cast();
        // SAFETY: the selector fixes the output type.
        present(unsafe {
            ffi::ghostty_selection_gesture_get(
                self.terminal.gesture.gesture,
                self.terminal.raw(),
                data,
                out,
            )
        });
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
        geometry: SelectionGeometry,
        rectangle: bool,
    ) {
        let event = self.terminal.gesture.tick;
        let cell = self.cell(pointer);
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

    /// The selected text as it would be copied: wrapped lines joined and
    /// trailing spaces removed.
    pub fn text(&self) -> Option<String> {
        let selection = self.terminal.selected()?;
        Some(format(self.terminal.raw(), &selection))
    }

    /// The viewport cell under the pointer, kept inside the grid.
    fn cell(&self, pointer: Pointer) -> ffi::GhosttyPointCoordinate {
        ffi::GhosttyPointCoordinate {
            x: pointer.column.min(self.terminal.cols() - 1),
            y: u32::from(pointer.row.min(self.terminal.rows() - 1)),
        }
    }

    fn point_at(&self, event: ffi::GhosttySelectionGestureEvent, pointer: Pointer) {
        let point = ffi::GhosttyPoint {
            tag: ffi::GHOSTTY_POINT_TAG_VIEWPORT,
            value: ffi::GhosttyPointValue {
                coordinate: self.cell(pointer),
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
            x: pointer.x,
            y: pointer.y,
        };
        set(event, GestureOption::POSITION, &position);
    }

    /// What a drag needs besides the pointer.
    fn shape(
        &self,
        event: ffi::GhosttySelectionGestureEvent,
        geometry: SelectionGeometry,
        rectangle: bool,
    ) {
        let geometry = ffi::GhosttySelectionGestureGeometry {
            columns: u32::from(self.terminal.cols()),
            cell_width: geometry.cell_width.max(1),
            padding_left: geometry.padding_left,
            screen_height: geometry.screen_height.max(1),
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
