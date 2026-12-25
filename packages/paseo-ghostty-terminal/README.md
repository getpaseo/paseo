# Paseo Ghostty terminal

Native terminal views over the official, unpatched `libghostty-vt`.

| Directory                 | What it is                                                          |
| ------------------------- | ------------------------------------------------------------------- |
| `crates/paseo-ghostty-vt` | The terminal engine. No UI framework, so any native host can use it |
| `desktop`                 | The GPUI host, which the GPUI app autolinks                         |
| `src`                     | The JavaScript bindings                                             |

The GPUI app's terminal pane draws with it, through
[`terminal-emulator.gpui.tsx`](../app/src/components/terminal-emulator.gpui.tsx).

## Engine

```rust
let mut terminal = Terminal::new(TerminalOptions {
    cols: 80,
    rows: 24,
    character_widths: CharacterWidths::Graphemes,
    scrollback_lines: 10_000,
    palette: Palette::default(),
    cursor_style: CursorStyle::Block,
    cursor_blink: false,
})?;

terminal.write(pty_output);
let mut frame = terminal.frame()?;
let mut rows = frame.rows();
while let Some(mut row) = rows.next() {
    if row.is_dirty() {
        // paint row.cells()
    }
}
frame.mark_clean();
```

Input goes the other way. Each encoder returns the bytes to write to the pty, shaped by the modes
the program has set.

| You have        | Call                                                     |
| --------------- | -------------------------------------------------------- |
| A key           | `KeyEncoder::encode`                                     |
| A mouse event   | `MouseEncoder::encode`, one encoder per view             |
| Pasted text     | `Terminal::encode_paste`                                 |
| A focus change  | `Terminal::encode_focus`                                 |
| A find query    | `Terminal::search`, then paint `SearchResults::viewport` |
| More history    | `Search::advance` until it returns false                 |
| A pointer drag  | `Terminal::selection`, then paint `Row::selection`       |
| A copy shortcut | `Terminal::selection`, then `Selection::text`            |
| A hovered cell  | `Terminal::logical_line`                                 |

## GPUI host

`NativeGhosttyTerminal` owns terminals by session id and takes pty output as bytes.
`PaseoGhosttyTerminalView` shows one of them.

- Pass output through `toExactArrayBuffer`. The module rejects a `Uint8Array`.
- A view can mount before its session is created, and stays attached across a destroy and create.
- A view with `presented` false is never repainted. Its terminal keeps taking output.
- Nothing repaints between `replayBegin` and `replayEnd`, and a view drawn meanwhile keeps its old
  screen.
- `fontFamily` takes a CSS font list. The first installed family sets the cell size and the others
  are its fallbacks. Unset, the view uses 13 px Menlo on macOS and DejaVu Sans Mono elsewhere.
- The view reports the grid that fits it through `onTerminalResize`. It does not resize the
  session; the caller does.
- Keys, pasted text, mouse and wheel reports and focus reports come out of `onTerminalInput`,
  encoded for the modes the program has set. Input crosses as UTF-8, so a mouse report in the legacy
  encoding is dropped past column 95. SGR reports (`?1006h`) have no limit.
- `onTerminalSelectionChange` says when something becomes selected or nothing is any more.
  `getSelection` returns the text.

### Keys and wheel

- The view claims the keys it sends to the program, so React never sees them. The app's shortcuts
  have to be in `appShortcuts` up front, because React cannot claim a key back.
- Without the Kitty keyboard protocol, Ctrl+[ and Ctrl- or Shift-Enter send the bytes Paseo's web
  terminal sends rather than Ghostty's CSI u.
- The wheel scrolls the history on the normal screen, goes to the program when it tracks the mouse,
  and becomes arrow keys on the alternate screen. Shift keeps it from the program.

### Find

- `search` starts a search or moves through its matches and `clearSearch` ends it. `onSearchResult`
  reports how many there are, which is current counting from the oldest, and where that one ends on
  screen.
- A searched session has a thread of its own. It holds the session's lock for one bounded step of
  the history at a time, and after output it looks again at most every 50 ms.
- While something matches, output leaves the rows in view where they are, at the bottom too.
- Matches are outlined in the theme's yellow. The current one is outlined in blue and selected.

### Input methods and dead keys

- What an input method is composing is underlined over the cells from the cursor, and sent only when
  committed. Blur, hiding the view and `clear` drop it.
- While composing, keys without Ctrl or Command are the input method's.
- On macOS the keys that type a character are left to AppKit, which composes dead keys. A held key
  repeats instead of offering accents.
- Option is Alt on macOS, except on the keys the layout makes dead keys (Option+E, `` ` ``, I, U and
  N on a US layout). Those compose.
- GPUI cannot discard a composition the system holds, so one dropped here can still be committed to
  the terminal that has the keyboard next.
- On macOS with Caps Lock on, the repeats of a held key are lower case.
- On Linux, a dead key followed by a key that does not compose with it, Backspace and Escape included,
  sends the accent and then the key.

### Pointer and selection

- A program that tracks the mouse gets presses, drags, releases and motion. Shift takes the pointer
  back, and so does Option on macOS.
- Otherwise a drag selects characters, a double click a word and a triple click a line. Shift and a
  click extends from the last press, and a drag past the top or bottom scrolls.
- Typing, pasting, clicking once or a press that goes to the program clears the selection.
- A right click, or Control and a click on macOS, opens Copy, Paste and Select All, unless the press
  went to the program.

### Links

The view knows cells and the app knows what a link is.

1. The pointer comes to a line. `onTerminalLinkLine` gives the line an id, its text with wrapped rows
   joined, and the OSC 8 links in it. Offsets are in UTF-16 code units.
2. The app answers with `setLinks`: a start and an end for each link in that text. It can answer
   again, for links that take longer to find.
3. The view underlines the link under the pointer and shows a pointing hand. A left click on it sends
   `onTerminalLinkActivate`, with `side` set when Command, or Control outside macOS, was held.

- An answer for a line that is no longer under the pointer, or whose text has changed, is ignored.
- A drag selects instead. A program that tracks the mouse also gets the click.
- A wrapped line is followed about 2,048 cells up and down from the pointer's row.

### Painting

- The selection is a tint between the cell backgrounds and the glyphs. A theme that recolors
  selected text draws the row a second time in that color and clips each to its side of the edge,
  so no glyph moves when the selection does. Splitting the text runs at the edge would reshape them.
- While a program is inside synchronized output (DEC 2026), a view shows the screen as it was when
  that frame began, for up to a second. The library reports each hold as it starts, so a finished
  frame is not lost when the next one begins before a repaint.
- Box-drawing and block characters are drawn as rectangles on device pixels. Double lines, dashes
  and diagonals come from the font.
- Ghostty's dirty flags have one consumer, the session. Views of a session share its screen and
  find what changed by comparing rows, so a view never clears a flag another still needs.
- GPUI's `force_width` moves a glyph only when it lands more than a pixel off, and treats one that
  advances less than half a cell as a mark on the glyph before. A run that does not come out as one
  glyph per cell is shaped again cell by cell.
- SGR blink is not animated.

## Test

```sh
cd crates/paseo-ghostty-vt
cargo test
```

The host is tested against the GPUI app's installed React Native GPUI, from the repository root:

```sh
npm run gpui:install
node packages/paseo-ghostty-terminal/scripts/test-desktop.mjs
```

The builds need Node, a Rust toolchain and libclang. They run `scripts/prepare-libghostty-vt.mjs`,
which fetches the library on first use. The host also needs what the
[GPUI app](../app/gpui/README.md) needs.

## Provenance

`VERSION` pins the release, its upstream minisign public key, the SHA-256 of each archive and the
Zig release. The script checks the hash and the signature of everything it downloads from the
release, and the hash of Zig.

| Target                      | Library                                       |
| --------------------------- | --------------------------------------------- |
| macOS `aarch64` or `x86_64` | A slice of the official static XCFramework    |
| Linux `x86_64`              | Built offline with Zig from the source bundle |

Windows and Linux `arm64` are not supported.

Downloads and builds are cached in `~/.cache/paseo-ghostty-vt`, or `$XDG_CACHE_HOME`. Set
`PASEO_GHOSTTY_CACHE_DIR` to move the cache. On Linux, set `ZIG` to use an installed Zig of the
pinned minor version.

The Rust bindings are generated from the release headers at build time. Tests compare them with the
layout the linked library reports in `ghostty_type_json()`, so upgrading the pin fails a test rather
than reading a wrong offset.

## Behavior to know about

- A `Terminal` never answers queries. The pty's owner does that.
- Dirty flags stay set until a frame clears them, so reading a frame without painting is safe.
- The scrollback line limit is an estimate, because Ghostty frees whole pages. Scrollback is also
  capped at 16 MiB.
- A cell keeps at most 64 codepoints after its first.
- Kitty graphics are disabled.
- Option is Alt on macOS. When Option typed a symbol, the host lists Alt in
  `KeyEvent::consumed_mods`.
- Search ignores the case of ASCII letters only, and has no regular expression or case options.
- Selecting a match, or a drag past the top or bottom edge, scrolls the viewport.
- A highlighted range takes in a cell when the cell's first column is inside it.
