# Terminals

Rules for the terminal worker, rendering and performance. Read this before changing anything under `packages/server/src/terminal/` or `packages/app/src/terminal/`.

## Terminals outlive the daemon

Every PTY lives in the terminal worker, so restarts, crashes and upgrades keep terminals running. Outside a connected daemon, only the reaper signals terminal processes. On Windows, a desktop stop still closes them, because a surviving worker would lock the install folder.

## Worker protocol

Bump `TERMINAL_WORKER_PROTOCOL_VERSION` when a request, response, event, or wire framing changes shape. Keep an adapter for the previous version so its worker can drain, and drop the adapter for the one before.

Protocol `v10+` uses a runtime-neutral tagged binary envelope (4-byte big-endian payload length; tag `0x01` for UTF-8 JSON frames; tag `0x02` for a 4-byte length-prefixed UTF-8 JSON header plus raw binary bytes on `terminalReplay` `data` chunks) so live terminals survive Node and Bun daemon switches.

Workers at protocol `<= v9` used raw `node:v8` serialization (`0xFF` prefix in Node). When connecting to a worker whose record reports `protocolVersion <= 9`, the terminal manager, reaper, and legacy socket ownership check select the legacy `v8` codec so draining upgrades and obsolete worker shutdowns keep working.

The 4-byte length prefix, the `v10+` neutral envelope, `hello`/`helloAck`, the `listTerminals` info fields, and `shutdown` stay frozen across versions.

## Rendering

xterm owns the grid. It decides which column each cell occupies, and font shaping never moves a cell. Cursor, selection, hit-testing and copy depend on that.

Daemon, native and web buffers must use the same character width table. A mismatch moves the cursor after a replay.

Android grapheme clusters follow the OS ICU version. We accept that to avoid bundling about 14 MB of ICU4J data.

Rows draw left to right in logical order, so Arabic letters join on the wrong side. Fixing it changes which column a character appears in, so decide that product behavior before you write code.

## Size, replay and input

- Only a `claim` (focus or direct interaction) transfers PTY size. An `update` from any other connection is ignored, so an idle phone cannot steal it.
- Do not resize the renderer during a replay. Apply the latest size after the replay and before live bytes.
- Input is dropped until the terminal reattaches. Queued input would run against a screen the user has not seen.
- Plugin sessions report queued IPC bytes as `bufferedAmount`, which feeds terminal backpressure.

## Performance

Terminal frames share the daemon's main event loop with all agent traffic. Add no per-chunk work there.

Measure before and after a change to the pipeline:

- Server: `npx tsx scripts/benchmark-terminal-latency.ts`. Baseline (2026-06): echo p50 about 2.3 ms, p95 about 3.3 ms.
- Browser: the `terminal-performance` and `terminal-keystroke-stress` specs in `packages/app/e2e/browser`, with `PASEO_TERMINAL_PERF_E2E=1`.
- Production: `eventLoopDelay` and `bufferedAmount` in the `ws_runtime_metrics` line of `daemon.log`.

For native rendering, use the scripts in `packages/app/e2e/mobile/terminal-rendering`. Focus the terminal first on iOS. In a debug build, the dev client's gear button covers some ruler cells and fails them.

## Known limits

- macOS can miss a HUP-ignoring child of a shell that exited before cleanup started.
- Linux never signals a job that cleared its environment (`env -i`). It reports the pid as unconfirmed.
- Terminals are not restored after a reboot.
- Shells measure width with the C library, so a line editor can disagree with the terminal on emoji and Indic conjuncts.
