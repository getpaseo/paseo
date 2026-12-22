//! The pixel space pointers arrive in, shared by mouse reporting and selection.

use crate::ffi;

/// Where the grid sits on the surface, in pixels. Cells must not be zero-sized.
#[derive(Clone, Copy, Debug, Default)]
pub struct SurfaceGeometry {
    pub screen_width: u32,
    pub screen_height: u32,
    pub cell_width: u32,
    pub cell_height: u32,
    pub padding_top: u32,
    pub padding_bottom: u32,
    pub padding_left: u32,
    pub padding_right: u32,
}

/// A position in pixels from the top left of the surface. It may lie outside,
/// as it does while a drag leaves the view.
#[derive(Clone, Copy, Debug, Default)]
pub struct Pointer {
    pub x: f32,
    pub y: f32,
}

impl SurfaceGeometry {
    /// The viewport cell under the pointer, or the nearest one.
    pub(crate) fn cell(
        &self,
        pointer: Pointer,
        cols: u16,
        rows: u16,
    ) -> ffi::GhosttyPointCoordinate {
        // A float cast saturates, so left of or above the grid is cell zero.
        let index = |position: f32, padding: u32, size: u32| {
            ((position - padding as f32) / size.max(1) as f32) as u16
        };
        ffi::GhosttyPointCoordinate {
            x: index(pointer.x, self.padding_left, self.cell_width).min(cols - 1),
            y: u32::from(index(pointer.y, self.padding_top, self.cell_height).min(rows - 1)),
        }
    }
}
