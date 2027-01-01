# ghostty-vt

A VT terminal backed by the official, unpatched `libghostty-vt` WASM build. The daemon uses it
through `headless-terminal.ts`. It imports nothing from the rest of `packages/server`, so it can move
to a shared package when a second consumer needs it.

```ts
const ghostty = await loadGhosttyVtModule();
const terminal = ghostty.createTerminal({ rows, cols, palette, callbacks });
terminal.write(ptyOutput);
const replay = terminal.serializeReplay({ scrollbackLines: 1000 });
const lines = terminal.formatPlainRange({ startRow: 0, endRow: terminal.getTotalRows() - 1 });
```

The module exposes VT primitives only: 0-based row ranges, default colors and whether the program
enabled color scheme reports (DEC mode 2031). Policy such as negative line indexes, trimming a
command's output or writing the unsolicited scheme report belongs to the caller.

## Provenance

`VERSION` pins the release URL, the SHA-256 and the upstream minisign public key.

- `node scripts/fetch-official-wasm.mjs` downloads the release and checks both the hash and the signature.
- `node scripts/fetch-official-wasm.mjs --verify` checks the committed `wasm/ghostty-vt.wasm` offline.
- `node scripts/build-callbacks-wasm.mjs` regenerates `wasm/ghostty-callbacks.wasm`, a 275-byte module.
  libghostty-vt calls back through function pointers, which are indices into a WebAssembly table
  that only WebAssembly functions can fill. This module holds seven forwarding functions that call one
  JS import. `--check` verifies it still matches the generator.

Struct layouts and enum values are read from `ghostty_type_json()` at load time (`internal/abi.ts`),
so upgrading the pinned version surfaces a renamed type, field or enum value as an error instead of a wrong offset. A field that keeps its name but changes width is not caught at load time: check the 2-byte device attribute features and the 4-byte feature count in `internal/runtime.ts` against the new header.

## Behavior to know about

- Each terminal gets its own `WebAssembly.Instance`. A trap replaces that terminal's instance with an
  empty one of the same size (and reports it through `onRecovered`), so siblings are unaffected, and dropping a terminal returns its memory to the OS.
- The scrollback line limit is an estimate. libghostty prunes whole pages, so retained history
  overshoots the limit by up to a few hundred lines.
- The official build has no Kitty graphics support, so there is no image storage limit to set.
- DECXCPR (`CSI ? 6 n`) is answered as `CSI ? row ; col ; 1 R`, with a page number xterm.js omits.
- The formatter reads only the active screen. For the alternate screen, `serializeReplay` formats a
  clone switched back to the primary screen, then the live alternate screen.
