# paseo-ghostty-vt

A Rust terminal engine over the official, unpatched `libghostty-vt`, for native terminal views. It
depends on no UI framework, so any native host can use it. Nothing links it yet.

```rust
let mut terminal = Terminal::new(TerminalOptions {
    cols: 80,
    rows: 24,
    character_widths: CharacterWidths::Graphemes,
    scrollback_lines: 10_000,
    palette: Palette::default(),
})?;
let mut state = RenderState::new()?;

terminal.write(pty_output);
let mut frame = state.update(&mut terminal)?;
let mut rows = frame.rows();
while let Some(mut row) = rows.next() {
    if row.is_dirty() {
        // paint row.cells()
        row.clear_dirty();
    }
}
frame.mark_clean();
```

## Test

```sh
cd crates/paseo-ghostty-vt
cargo test
```

The build needs Node, a Rust toolchain and libclang. It runs `scripts/prepare-libghostty-vt.mjs`,
which fetches the library on first use.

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
- Use one `RenderState` per `Terminal`. Updating consumes the terminal's change tracking.
- The scrollback line limit is an estimate, because Ghostty frees whole pages. Scrollback is also
  capped at 16 MiB.
- A cell keeps at most 64 codepoints after its first.
- Kitty graphics are disabled.
