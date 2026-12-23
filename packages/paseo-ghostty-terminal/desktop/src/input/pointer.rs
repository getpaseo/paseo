//! Whose a press is, and where it lands: the program's while it tracks the
//! mouse, and otherwise the selection's.

use std::num::NonZeroU32;

use gpui::{Modifiers, Pixels, Point, Size};
use paseo_ghostty_vt::{
    Click, MouseAction, MouseButton, MouseEvent, MouseTracking, Pointer, SurfaceGeometry, Terminal,
};

use super::{encoded, mods, Platform, TerminalInput};
use crate::session::TerminalSession;

/// The pointer doing something over the grid.
#[derive(Clone, Copy, Debug)]
pub struct Mouse {
    pub action: Action,
    pub modifiers: Modifiers,
    /// From the top left of the grid. It may be outside.
    pub position: Point<Pixels>,
    pub cell: Size<Pixels>,
    /// Device pixels per logical one.
    pub scale: f32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    /// `clicks` counts presses in quick succession, from 1.
    Down {
        button: MouseButton,
        clicks: usize,
    },
    Move,
    Up {
        button: MouseButton,
    },
    /// Time passing while the left button is held, for a drag that scrolls.
    Autoscroll,
}

/// Who the held button belongs to, decided when it went down.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Press {
    Program(MouseButton),
    Selection,
}

/// Whether a program that tracks the mouse gets the pointer. Shift takes it
/// back, to select or to open the menu, and so does Option on macOS.
pub fn program_has_mouse(terminal: &Terminal, modifiers: Modifiers, platform: Platform) -> bool {
    let overridden = modifiers.shift || (platform == Platform::Mac && modifiers.alt);
    terminal.input_modes().mouse_tracking != MouseTracking::None && !overridden
}

/// A position over the grid as Ghostty takes it: in whole device pixels, with
/// every cell the same whole number of them.
pub(super) struct GridPointer {
    pub geometry: SurfaceGeometry,
    pub pointer: Pointer,
}

impl GridPointer {
    /// `grid` is the terminal's columns and rows.
    pub fn new(
        (cols, rows): (u16, u16),
        position: Point<Pixels>,
        cell: Size<Pixels>,
        scale: f32,
    ) -> GridPointer {
        let size = |logical: Pixels| {
            NonZeroU32::new((f32::from(logical) * scale).round().max(1.) as u32)
                .expect("at least a pixel")
        };
        let (cell_width, cell_height) = (size(cell.width), size(cell.height));
        let geometry = SurfaceGeometry {
            screen_width: u32::from(cols) * cell_width.get(),
            screen_height: NonZeroU32::new(u32::from(rows) * cell_height.get())
                .expect("a terminal has a row"),
            cell_width,
            cell_height,
            padding_top: 0,
            padding_bottom: 0,
            padding_left: 0,
            padding_right: 0,
        };
        // In cells, then pixels, so that rounding the cell cannot move a column.
        let pointer = Pointer {
            x: position.x / cell.width * cell_width.get() as f32,
            y: position.y / cell.height * cell_height.get() as f32,
        };
        GridPointer { geometry, pointer }
    }

    fn at(grid: (u16, u16), mouse: &Mouse) -> GridPointer {
        GridPointer::new(grid, mouse.position, mouse.cell, mouse.scale)
    }

    /// The nearest point on the grid. A program is only told about cells it has.
    fn clamped(mut self) -> GridPointer {
        let last = |length: u32| (length - 1) as f32;
        self.pointer.x = self.pointer.x.clamp(0., last(self.geometry.screen_width));
        self.pointer.y = self
            .pointer
            .y
            .clamp(0., last(self.geometry.screen_height.get()));
        self
    }
}

impl TerminalInput {
    /// Selects, or returns what to tell a program that tracks the mouse.
    pub fn mouse(&mut self, session: &TerminalSession, mouse: &Mouse) -> Vec<u8> {
        match mouse.action {
            Action::Down { button, clicks } => self.mouse_down(session, mouse, button, clicks),
            Action::Move => match self.press {
                Some(Press::Program(button)) => {
                    self.report(session, mouse, MouseAction::Motion(Some(button)), true)
                }
                Some(Press::Selection) => {
                    session.select(|selection| {
                        let at = GridPointer::at(selection.grid(), mouse);
                        selection.drag(at.pointer, &at.geometry, false);
                        true
                    });
                    Vec::new()
                }
                None => {
                    let hovers = session.read(|terminal| {
                        program_has_mouse(terminal, mouse.modifiers, self.platform)
                    });
                    if hovers != Some(true) {
                        return Vec::new();
                    }
                    self.report(session, mouse, MouseAction::Motion(None), false)
                }
            },
            Action::Up { button } => match self.press {
                Some(Press::Program(pressed)) if pressed == button => {
                    self.press = None;
                    self.report(session, mouse, MouseAction::Release(button), false)
                }
                Some(Press::Selection) if button == MouseButton::Left => {
                    self.press = None;
                    session.select(|selection| {
                        selection.release();
                        false
                    });
                    Vec::new()
                }
                _ => Vec::new(),
            },
            Action::Autoscroll => {
                if self.press == Some(Press::Selection) {
                    session.select(|selection| {
                        if selection.autoscroll().is_none() {
                            return false;
                        }
                        let at = GridPointer::at(selection.grid(), mouse);
                        selection.autoscroll_tick(at.pointer, &at.geometry, false);
                        true
                    });
                }
                Vec::new()
            }
        }
    }

    fn mouse_down(
        &mut self,
        session: &TerminalSession,
        mouse: &Mouse,
        button: MouseButton,
        clicks: usize,
    ) -> Vec<u8> {
        self.press = None;
        let claimed =
            session.read(|terminal| program_has_mouse(terminal, mouse.modifiers, self.platform));
        let Some(claimed) = claimed else {
            return Vec::new();
        };
        if claimed {
            self.press = Some(Press::Program(button));
            session.clear_selection();
            return self.report(session, mouse, MouseAction::Press(button), true);
        }
        // Control and a click is how macOS asks for the context menu.
        let menu = self.platform == Platform::Mac && mouse.modifiers.control;
        if button != MouseButton::Left || menu {
            return Vec::new();
        }
        self.press = Some(Press::Selection);
        session.select(|selection| {
            let at = GridPointer::at(selection.grid(), mouse);
            let extends = mouse.modifiers.shift && clicks == 1;
            if extends && selection.extend(at.pointer, &at.geometry) {
                return true;
            }
            let click = match clicks {
                0 | 1 => Click::Single,
                2 => Click::Double,
                _ => Click::Triple,
            };
            selection.press(at.pointer, &at.geometry, click);
            true
        });
        Vec::new()
    }

    fn report(
        &mut self,
        session: &TerminalSession,
        mouse: &Mouse,
        action: MouseAction,
        any_button_pressed: bool,
    ) -> Vec<u8> {
        let report = session.read(|terminal| {
            let grid = (terminal.cols(), terminal.rows());
            let at = GridPointer::at(grid, mouse).clamped();
            let event = MouseEvent {
                action,
                mods: mods(mouse.modifiers, false),
                pointer: at.pointer,
                any_button_pressed,
            };
            self.mouse.encode(terminal, &at.geometry, &event)
        });
        report.map_or_else(Vec::new, |report| encoded("mouse", report))
    }
}
