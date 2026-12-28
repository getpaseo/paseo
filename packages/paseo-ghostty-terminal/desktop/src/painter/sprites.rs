//! Box-drawing and block characters drawn as rectangles on the device's pixels,
//! so that neighboring cells join without seams. Double lines, dashes and
//! diagonals are left to the font.

/// Part of a cell, in device pixels from its top left.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rect {
    pub x0: i32,
    pub y0: i32,
    pub x1: i32,
    pub y1: i32,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Sprite {
    Fill {
        rect: Rect,
        alpha: f32,
    },
    /// A rounded corner: a `thickness` line along the two sides of `rect` that
    /// meet at `corner`, turning there in a quarter circle.
    Arc {
        rect: Rect,
        corner: Corner,
        thickness: i32,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Corner {
    TopLeft,
    TopRight,
    BottomRight,
    BottomLeft,
}

/// The arms of U+2500 to U+254B, each as left, right, up and down: 0 for none,
/// 1 for light, 2 for heavy. The dashed lines in the range have none.
#[rustfmt::skip]
const LINES: [&[u8; 4]; 0x4C] = [
    b"1100", b"2200", b"0011", b"0022", b"0000", b"0000", b"0000", b"0000",
    b"0000", b"0000", b"0000", b"0000", b"0101", b"0201", b"0102", b"0202",
    b"1001", b"2001", b"1002", b"2002", b"0110", b"0210", b"0120", b"0220",
    b"1010", b"2010", b"1020", b"2020", b"0111", b"0211", b"0121", b"0112",
    b"0122", b"0221", b"0212", b"0222", b"1011", b"2011", b"1021", b"1012",
    b"1022", b"2021", b"2012", b"2022", b"1101", b"2101", b"1201", b"2201",
    b"1102", b"2102", b"1202", b"2202", b"1110", b"2110", b"1210", b"2210",
    b"1120", b"2120", b"1220", b"2220", b"1111", b"2111", b"1211", b"2211",
    b"1121", b"1112", b"1122", b"2121", b"1221", b"2112", b"1212", b"2221",
    b"2212", b"2122", b"1222", b"2222",
];

/// The same for the half lines, U+2574 to U+257F.
#[rustfmt::skip]
const HALF_LINES: [&[u8; 4]; 12] = [
    b"1000", b"0010", b"0100", b"0001", b"2000", b"0020", b"0200", b"0002",
    b"1200", b"0012", b"2100", b"0021",
];

fn arms(glyph: char) -> Option<[i32; 4]> {
    let code = u32::from(glyph);
    let digits = match code {
        0x2500..=0x254B => LINES[(code - 0x2500) as usize],
        0x2574..=0x257F => HALF_LINES[(code - 0x2574) as usize],
        _ => return None,
    };
    let arms = digits.map(|digit| i32::from(digit - b'0'));
    (arms != [0; 4]).then_some(arms)
}

/// A character drawn here instead of by the font.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Shape {
    /// Straight arms from the middle of the cell, as in [`LINES`].
    Lines([i32; 4]),
    /// A rounded corner.
    Arc(Corner),
    /// A block element, by its code point.
    Block(u32),
}

impl Shape {
    /// `None` for a character the font draws.
    pub fn of(glyph: char) -> Option<Shape> {
        match glyph {
            '╭' => Some(Shape::Arc(Corner::TopLeft)),
            '╮' => Some(Shape::Arc(Corner::TopRight)),
            '╯' => Some(Shape::Arc(Corner::BottomRight)),
            '╰' => Some(Shape::Arc(Corner::BottomLeft)),
            '\u{2580}'..='\u{259F}' => Some(Shape::Block(u32::from(glyph))),
            _ => arms(glyph).map(Shape::Lines),
        }
    }

    /// Its parts in a cell of `width` by `height` device pixels whose light
    /// lines are `light` thick.
    pub fn sprites(self, width: i32, height: i32, light: i32) -> Vec<Sprite> {
        match self {
            Shape::Lines(arms) => lines(arms, width, height, light),
            Shape::Arc(corner) => vec![arc(corner, width, height, light)],
            Shape::Block(code) => blocks(code, width, height),
        }
    }
}

fn arc(corner: Corner, width: i32, height: i32, light: i32) -> Sprite {
    // Where a line starts to sit in the middle.
    let middle = |extent: i32| (extent - light).div_euclid(2);
    let (x, y) = (middle(width), middle(height));
    let (x0, y0, x1, y1) = match corner {
        Corner::TopLeft => (x, y, width, height),
        Corner::TopRight => (0, y, x + light, height),
        Corner::BottomRight => (0, 0, x + light, y + light),
        Corner::BottomLeft => (x, 0, width, y + light),
    };
    Sprite::Arc {
        rect: Rect { x0, y0, x1, y1 },
        corner,
        thickness: light,
    }
}

fn fill(x0: i32, y0: i32, x1: i32, y1: i32) -> Sprite {
    Sprite::Fill {
        rect: Rect { x0, y0, x1, y1 },
        alpha: 1.,
    }
}

fn lines(arms: [i32; 4], width: i32, height: i32, light: i32) -> Vec<Sprite> {
    let [left, right, up, down] = arms.map(|weight| weight * light);
    let middle = |extent: i32, thickness: i32| (extent - thickness).div_euclid(2);
    // Each arm reaches across the thickest line it meets, so junctions are solid.
    let (across, along) = (up.max(down), left.max(right));
    let mut sprites = Vec::new();
    if left > 0 {
        let y = middle(height, left);
        sprites.push(fill(0, y, middle(width, across) + across, y + left));
    }
    if right > 0 {
        let y = middle(height, right);
        sprites.push(fill(middle(width, across), y, width, y + right));
    }
    if up > 0 {
        let x = middle(width, up);
        sprites.push(fill(x, 0, x + up, middle(height, along) + along));
    }
    if down > 0 {
        let x = middle(width, down);
        sprites.push(fill(x, middle(height, along), x + down, height));
    }
    sprites
}

fn blocks(code: u32, width: i32, height: i32) -> Vec<Sprite> {
    // Rounding the same fraction the same way makes complements meet exactly.
    let x = |eighths: i32| (width * eighths + 4) / 8;
    let y = |eighths: i32| (height * eighths + 4) / 8;
    let (half_x, half_y) = (x(4), y(4));
    let shade = |alpha| {
        vec![Sprite::Fill {
            rect: Rect {
                x0: 0,
                y0: 0,
                x1: width,
                y1: height,
            },
            alpha,
        }]
    };
    let quadrants = |filled: &[u8]| {
        filled
            .iter()
            .map(|quadrant| match quadrant {
                0 => fill(0, 0, half_x, half_y),
                1 => fill(half_x, 0, width, half_y),
                2 => fill(0, half_y, half_x, height),
                _ => fill(half_x, half_y, width, height),
            })
            .collect()
    };
    match code {
        0x2580 => vec![fill(0, 0, width, half_y)],
        // Lower one eighth up to the full block.
        0x2581..=0x2588 => vec![fill(0, y(8 - (code - 0x2580) as i32), width, height)],
        // Left seven eighths down to one eighth.
        0x2589..=0x258F => vec![fill(0, 0, x(8 - (code - 0x2588) as i32), height)],
        0x2590 => vec![fill(half_x, 0, width, height)],
        0x2591 => shade(0.25),
        0x2592 => shade(0.5),
        0x2593 => shade(0.75),
        0x2594 => vec![fill(0, 0, width, y(1))],
        0x2595 => vec![fill(x(7), 0, width, height)],
        0x2596 => quadrants(&[2]),
        0x2597 => quadrants(&[3]),
        0x2598 => quadrants(&[0]),
        0x2599 => quadrants(&[0, 2, 3]),
        0x259A => quadrants(&[0, 3]),
        0x259B => quadrants(&[0, 1, 2]),
        0x259C => quadrants(&[0, 1, 3]),
        0x259D => quadrants(&[1]),
        0x259E => quadrants(&[1, 2]),
        0x259F => quadrants(&[1, 2, 3]),
        _ => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rects(glyph: char, width: i32, height: i32) -> Vec<Rect> {
        let shape = Shape::of(glyph).unwrap();
        shape
            .sprites(width, height, 1)
            .into_iter()
            .map(|sprite| match sprite {
                Sprite::Fill { rect, .. } | Sprite::Arc { rect, .. } => rect,
            })
            .collect()
    }

    fn covered(glyph: char, width: i32, height: i32) -> Vec<(i32, i32)> {
        let rects = rects(glyph, width, height);
        (0..height)
            .flat_map(|y| (0..width).map(move |x| (x, y)))
            .filter(|(x, y)| {
                rects
                    .iter()
                    .any(|r| (r.x0..r.x1).contains(x) && (r.y0..r.y1).contains(y))
            })
            .collect()
    }

    #[test]
    fn lines_reach_the_cell_edges_they_join() {
        // ├ has a full height stem and an arm to the right edge.
        let pixels = covered('├', 7, 15);
        assert!((0..15).all(|y| pixels.contains(&(3, y))));
        assert!((3..7).all(|x| pixels.contains(&(x, 7))));
        assert_eq!(pixels.len(), 15 + 3);

        // ─ and │ meet the same pixels as the arms of a junction.
        assert_eq!(
            covered('─', 7, 15),
            (0..7).map(|x| (x, 7)).collect::<Vec<_>>()
        );
        assert_eq!(
            covered('│', 7, 15),
            (0..15).map(|y| (3, y)).collect::<Vec<_>>()
        );
    }

    #[test]
    fn a_corner_has_no_gap_or_overhang() {
        let pixels = covered('┌', 8, 16);
        let (x, y) = (3, 7);
        assert!(pixels.contains(&(x, y)));
        assert!(pixels.iter().all(|(px, py)| *px >= x && *py >= y));
        assert_eq!(pixels.len(), (8 - x as usize) + (16 - y as usize) - 1);
    }

    #[test]
    fn heavy_lines_are_twice_as_thick() {
        assert_eq!(covered('━', 8, 16).len(), 8 * 2);
        assert_eq!(covered('┃', 8, 16).len(), 16 * 2);
    }

    #[test]
    fn opposite_blocks_split_a_cell_exactly() {
        for (width, height) in [(7, 15), (8, 16), (15, 31)] {
            for (one, other) in [('▀', '▄'), ('▌', '▐')] {
                let (one, other) = (covered(one, width, height), covered(other, width, height));
                assert!(one.iter().all(|pixel| !other.contains(pixel)));
                assert_eq!(one.len() + other.len(), (width * height) as usize);
            }
            assert_eq!(covered('█', width, height).len(), (width * height) as usize);
        }
    }

    #[test]
    fn eighths_grow_from_the_bottom_and_shrink_from_the_left() {
        assert_eq!(
            rects('▁', 8, 16),
            [Rect {
                x0: 0,
                y0: 14,
                x1: 8,
                y1: 16
            }]
        );
        assert_eq!(
            rects('▏', 8, 16),
            [Rect {
                x0: 0,
                y0: 0,
                x1: 1,
                y1: 16
            }]
        );
        assert_eq!(
            rects('▉', 8, 16),
            [Rect {
                x0: 0,
                y0: 0,
                x1: 7,
                y1: 16
            }]
        );
    }

    #[test]
    fn every_shape_has_parts_and_the_rest_is_left_to_the_font() {
        for glyph in ('\u{2500}'..='\u{259F}').filter(|glyph| Shape::of(*glyph).is_some()) {
            assert!(!rects(glyph, 8, 16).is_empty(), "{glyph}");
        }
        // Dashed, double and diagonal lines come from the font.
        for glyph in ['┄', '═', '╱', 'a'] {
            assert_eq!(Shape::of(glyph), None, "{glyph}");
        }
    }
}
