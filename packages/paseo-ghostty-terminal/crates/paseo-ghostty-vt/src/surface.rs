//! The pixel space pointers arrive in, shared by mouse reporting and selection.

use std::num::NonZeroU32;

use crate::ffi;

/// Where the grid sits on the surface, in pixels. A view that has not been laid
/// out has no geometry.
#[derive(Clone, Copy, Debug)]
pub struct SurfaceGeometry {
    pub screen_width: u32,
    pub screen_height: NonZeroU32,
    pub cell_width: NonZeroU32,
    pub cell_height: NonZeroU32,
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
        let index = |position: f32, padding: u32, size: NonZeroU32| {
            ((position - padding as f32) / size.get() as f32) as u16
        };
        ffi::GhosttyPointCoordinate {
            x: index(pointer.x, self.padding_left, self.cell_width).min(cols - 1),
            y: u32::from(index(pointer.y, self.padding_top, self.cell_height).min(rows - 1)),
        }
    }
}
