// What terminal-regression.fixture.js draws and terminal.native.test.ts looks
// for. Rows and columns are zero-based cells of the 80x24 terminal.

const CSI = "\x1b[";

const DARK = {
  foreground: 0xd4d4d4,
  background: 0x181b1a,
  cursor: 0xffa500,
  selectionBackground: 0x33ffffff,
  selectionForeground: 0xffffff,
  ansi: [
    0x2e3436, 0xcc0000, 0x4e9a06, 0xc4a000, 0x3465a4, 0x75507b, 0x06989a, 0xd3d7cf, 0x555753,
    0xef2929, 0x8ae234, 0xfce94f, 0x729fcf, 0xad7fa8, 0x34e2e2, 0xeeeeec,
  ],
};

const LIGHT = {
  foreground: 0x1f2328,
  background: 0xffffff,
  cursor: 0x0969da,
  selectionBackground: 0x26000000,
  selectionForeground: 0x1f2328,
  ansi: [
    0x24292f, 0xcf222e, 0x116329, 0x4d2d00, 0x0969da, 0x8250df, 0x1b7c83, 0x6e7781, 0x57606a,
    0xa40e26, 0x1a7f37, 0x633c01, 0x218bff, 0xa475f9, 0x3192aa, 0x8c959f,
  ],
};

const cells = (count, cell) => Array.from({ length: count }, (_, index) => cell(index)).join("");
const background = (r, g, b) => `${CSI}48;2;${r};${g};${b}m `;

const GRADIENT_CELLS = 64;
const gradient = (column) => [column * 4, 64, 252 - column * 4];

// One row of the screen each.
const LINES = [
  // 0: forty cells of one color, to measure the cell from.
  `${CSI}48;2;255;0;255m${" ".repeat(40)}${CSI}0m`,
  // 1, 2: truecolor backgrounds and foregrounds.
  `${cells(GRADIENT_CELLS, (column) => background(...gradient(column)))}${CSI}0m`,
  `${cells(GRADIENT_CELLS, (column) => `${CSI}38;2;${gradient(column).join(";")}m█`)}${CSI}0m`,
  // 3: the sixteen palette colors, two cells each. 4: the same as text.
  `${cells(16, (index) => `${CSI}48;5;${index}m  `)}${CSI}0m ${CSI}48;5;196m  ${CSI}0m`,
  `${cells(16, (index) => `${CSI}38;5;${index}mAa`)}${CSI}0m`,
  // 5: the same word in each weight, eight columns apart.
  `sample  ${CSI}1msample${CSI}0m  ${CSI}3msample${CSI}0m  ${CSI}2msample${CSI}0m  ` +
    `${CSI}7msample${CSI}0m  ${CSI}8msample${CSI}0m  ${CSI}1;3msample${CSI}0m`,
  // 6: single, double, curly, dotted, dashed, strikethrough, overline.
  `${[`4`, `4:2`, `4:3`, `4:4`, `4:5`, `9`, `53`]
    .map((style) => `${CSI}${style}m      ${CSI}0m  `)
    .join("")}`,
  // 7: the same over text, with a colored underline.
  `${CSI}4msingle${CSI}0m  ${CSI}4:2mdouble${CSI}0m  ${CSI}4:3;58;2;255;0;0mcurly!${CSI}0m  ` +
    `${CSI}4:4mdotted${CSI}0m  ${CSI}4:5mdashed${CSI}0m  ${CSI}9mstruck${CSI}0m  ` +
    `${CSI}53moverln${CSI}0m`,
  // 8-12: a box table.
  "┌──────────┬──────────┐  ╭────────╮  ━━━━┳━━━━",
  "│ name     │ state    │  │ round  │      ┃",
  "├──────────┼──────────┤  ╰────────╯  ━━━━╋━━━━",
  "│ painter  │ ready    │                  ┃",
  "└──────────┴──────────┘              ━━━━┻━━━━",
  // 13, 14: a solid bar two rows tall. 15-17: partial blocks and shades.
  "██████████████████████████████",
  "██████████████████████████████",
  "██████████▌  ▏▎▍▌▋▊▉█  ▁▂▃▄▅▆▇█  ░░▒▒▓▓  ▖▗▘▙▚▛▜▝▞▟",
  "▀▀▀▀▀▀▀▀▀▀",
  "▄▄▄▄▄▄▄▄▄▄",
  // 18-20: an X in column 10 after narrow, wide and joined characters.
  "abcdefghijX |",
  "日本語abcdX |",
  "👩🏽‍💻abcdefghX |",
  // 21: combining marks and right to left text stay in their cells.
  "e\u0301a\u0308o\u0302 ffi => != שלום X",
];

const OUTPUT = `${CSI}?25l${LINES.join("\r\n")}`;

// A 20x5 terminal to search for "needle": one match in the scrollback, one after
// wide characters, and one that wraps.
const FIND_GRID = { cols: 20, rows: 5 };
const FIND_OUTPUT = `${CSI}?25l${[
  "needle up here",
  ...Array.from({ length: 6 }, () => "-"),
  "日本needle ok",
  "plain",
  "0123456789012345 needle",
  "$ ",
].join("\r\n")}`;

// A 24x4 terminal with each kind of link: a URL in the text, an OSC 8 link, a
// file, and a URL that wraps onto a second row.
const LINK_GRID = { cols: 24, rows: 4 };
const LINK_OUTPUT = `${CSI}?25l${[
  "see https://paseo.sh now",
  "\x1b]8;;https://docs.example\x1b\\the docs\x1b]8;;\x1b\\ at src/app.ts:3",
  "https://example.com/a/long/path",
].join("\r\n")}`;

module.exports = {
  CSI,
  DARK,
  LIGHT,
  LINES,
  OUTPUT,
  GRADIENT_CELLS,
  gradient,
  FIND_GRID,
  FIND_OUTPUT,
  LINK_GRID,
  LINK_OUTPUT,
};
