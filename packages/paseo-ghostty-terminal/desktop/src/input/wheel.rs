//! Wheel and trackpad movement as whole rows.
//!
//! The per-platform factors follow Ghostty's own frontends, by way of the MIT
//! licensed Ghostex (Copyright 2026 Mohamad Yahia).

use gpui::ScrollDelta;

use super::keys::Platform;

/// Rows one notch of a plain mouse wheel scrolls on macOS. Elsewhere GPUI has
/// already multiplied the notch by the system's lines per notch.
const MAC_ROWS_PER_NOTCH: f32 = 3.;
/// Ghostty's macOS frontend doubles what a trackpad reports.
const MAC_TRACKPAD_SPEED: f32 = 2.;

/// Keeps the part of a row not yet scrolled, so that slow movement adds up.
#[derive(Clone, Copy, Debug, Default)]
pub struct WheelAccumulator {
    pending: f32,
}

impl WheelAccumulator {
    /// The rows to scroll for one event; positive is up.
    pub fn rows(
        &mut self,
        delta: ScrollDelta,
        shift: bool,
        platform: Platform,
        cell_height: f32,
        viewport_rows: u16,
    ) -> i32 {
        if cell_height <= 0. {
            return 0;
        }
        let mac = platform == Platform::Mac;
        // Some systems turn Shift and the wheel into horizontal movement.
        let vertical = |x: f32, y: f32| if y == 0. && shift { x } else { y };
        let pixels = match delta {
            ScrollDelta::Pixels(moved) => {
                let speed = if mac { MAC_TRACKPAD_SPEED } else { 1. };
                vertical(f32::from(moved.x), f32::from(moved.y)) * speed
            }
            ScrollDelta::Lines(moved) => {
                let mut lines = vertical(moved.x, moved.y);
                // macOS reports a slow click of the wheel as a tenth of one.
                if mac && lines != 0. {
                    lines = lines.signum() * lines.abs().max(1.) * MAC_ROWS_PER_NOTCH;
                }
                // Windows can ask for a screen per notch, as an enormous count.
                let screen = f32::from(viewport_rows.saturating_sub(1).max(1));
                lines.clamp(-screen, screen) * cell_height
            }
        };
        let total = self.pending + pixels;
        let rows = (total / cell_height).trunc();
        self.pending = total - rows * cell_height;
        rows as i32
    }
}

#[cfg(test)]
mod tests {
    use gpui::{point, px};

    use super::*;

    fn pixels(y: f32) -> ScrollDelta {
        ScrollDelta::Pixels(point(px(0.), px(y)))
    }

    fn lines(y: f32) -> ScrollDelta {
        ScrollDelta::Lines(point(0., y))
    }

    /// The rows each event scrolls, from a fresh accumulator.
    fn scrolled(platform: Platform, events: &[ScrollDelta]) -> Vec<i32> {
        let mut wheel = WheelAccumulator::default();
        events
            .iter()
            .map(|&delta| wheel.rows(delta, false, platform, 10., 24))
            .collect()
    }

    #[test]
    fn parts_of_a_row_add_up() {
        let events = [
            pixels(4.),
            pixels(4.),
            pixels(4.),
            pixels(-2.),
            pixels(-20.),
        ];

        assert_eq!(scrolled(Platform::Linux, &events), [0, 0, 1, 0, -2]);
    }

    #[test]
    fn a_mac_trackpad_scrolls_twice_as_far() {
        assert_eq!(scrolled(Platform::Mac, &[pixels(10.)]), [2]);
        assert_eq!(scrolled(Platform::Linux, &[pixels(10.)]), [1]);
    }

    #[test]
    fn a_wheel_notch_scrolls_three_rows() {
        // Linux and Windows report the three themselves.
        for platform in [Platform::Linux, Platform::Windows] {
            assert_eq!(scrolled(platform, &[lines(3.), lines(-3.)]), [3, -3]);
        }
        assert_eq!(scrolled(Platform::Mac, &[lines(1.), lines(-0.1)]), [3, -3]);
        assert_eq!(scrolled(Platform::Mac, &[lines(2.)]), [6]);
    }

    #[test]
    fn a_screen_per_notch_stops_at_a_screen() {
        let events = [lines(u32::MAX as f32)];

        assert_eq!(scrolled(Platform::Windows, &events), [23]);
    }

    #[test]
    fn shift_takes_back_a_wheel_turned_sideways() {
        let sideways = ScrollDelta::Lines(point(3., 0.));
        let mut wheel = WheelAccumulator::default();

        assert_eq!(wheel.rows(sideways, false, Platform::Linux, 10., 24), 0);
        assert_eq!(wheel.rows(sideways, true, Platform::Linux, 10., 24), 3);
    }
}
