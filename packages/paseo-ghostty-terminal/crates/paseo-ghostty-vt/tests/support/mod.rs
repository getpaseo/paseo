#![allow(dead_code)]

use paseo_ghostty_vt::{CharacterWidths, CursorStyle, Palette, Terminal, TerminalOptions};

pub fn options(cols: u16, rows: u16) -> TerminalOptions {
    TerminalOptions {
        cols,
        rows,
        character_widths: CharacterWidths::Graphemes,
        scrollback_lines: 10_000,
        palette: Palette::default(),
        cursor_style: CursorStyle::Block,
        cursor_blink: false,
    }
}

pub fn terminal(cols: u16, rows: u16) -> Terminal {
    Terminal::new(options(cols, rows)).unwrap()
}

/// The viewport as text, without trailing blanks.
pub fn screen(terminal: &mut Terminal) -> Vec<String> {
    let mut frame = terminal.frame().unwrap();
    let mut lines = Vec::new();
    let mut rows = frame.rows();
    while let Some(mut row) = rows.next() {
        let mut line = String::new();
        let mut cells = row.cells();
        while let Some(cell) = cells.next() {
            let before = line.len();
            cell.text(&mut line);
            if line.len() == before && cell.width() == paseo_ghostty_vt::CellWidth::Narrow {
                line.push(' ');
            }
        }
        lines.push(line.trim_end().to_owned());
    }
    lines
}

pub fn cursor_column(terminal: &mut Terminal) -> u16 {
    let frame = terminal.frame().unwrap();
    frame.cursor().position.unwrap().column
}

/// Numbered lines, the last without a newline.
pub fn write_lines(terminal: &mut Terminal, count: usize) {
    let lines: Vec<String> = (0..count).map(|line| format!("line {line}")).collect();
    terminal.write(lines.join("\r\n").as_bytes());
}

pub const fn pixels(size: u32) -> std::num::NonZeroU32 {
    match std::num::NonZeroU32::new(size) {
        Some(size) => size,
        None => panic!("a size of zero pixels"),
    }
}
