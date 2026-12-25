# Terminal worker

Every terminal's PTY lives in the terminal worker, a process separate from the daemon. The worker outlives the daemon, so restarts, crashes and upgrades keep terminals running. This doc covers what the code can't tell you: why the process model is shaped this way, the rules nothing enforces, and the known limits.

## Process model

```
supervisor (paseo.pid) ──► daemon worker ──► launcher ──► terminal worker ──► PTY programs
                                                exits      (re-parented to init)
```

- The daemon starts the worker through a launcher (`terminal-worker-process.ts --launch`). The launcher spawns the worker `detached`, waits for `ready` on fd 3, prints the pid and exits, so the worker is re-parented and leaves the daemon's process tree. The supervisor's forced kill uses `tree-kill`, which walks parent pids: a worker that stayed a child, even detached, would die with a hung daemon.
- The worker talks to one daemon at a time over a local socket (named pipe on Windows). Losing the daemon means "no controller", not exit: PTYs keep running, events are dropped, and the headless terminal keeps the screen for the next daemon's `listTerminals`.
- A socket disconnect triggers reconnection to the same worker and a screen replay. Only confirmed process death retires its sessions; the next terminal creation shares one replacement launch. Dead-worker cleanup stays scoped to that worker, so a healthy draining peer keeps running. Shutdown and detach suppress recovery.
- The worker exits on its own when it has no controller and no terminals, on `shutdown`, on SIGTERM (killing its terminals), and when its record disappears (a deleted `$PASEO_HOME`: nobody can ever reach it again).
- Its stderr goes to `$PASEO_HOME/terminal-worker.log`. No pipe to the daemon survives the daemon.

The worker retains up to 10,000 history rows plus the screen in a headless VT emulator (`HeadlessTerminalEmulator`, `packages/server/src/terminal/headless-terminal.ts`). The default engine is libghostty-vt 1.1.0 compiled to WASM (`packages/server/src/terminal/ghostty-vt/`), one WebAssembly instance per terminal so a trap resets that terminal and nothing else. `PASEO_TERMINAL_VT_ENGINE=xterm` selects the previous engine, headless xterm 6 with `@xterm/addon-serialize` 0.14, as a rollback while Ghostty soaks. No second cell grid or lifetime byte log is retained. Both engines answer terminal queries, so `TerminalInputModeTracker` only records protocol modes for the replay preamble (Kitty keyboard, Win32 input). Commit that tracker with parsed output so replay bytes and metadata describe the same cut.

libghostty-vt prunes history a page at a time and caps it at 16 MiB, so a full history keeps a little under 10,000 rows (about 9,700 to 9,950 at 80 to 200 columns) and fewer on very wide terminals. Its replay writes a palette color as `38;5;N` rather than `3N`, and omits `CSI ? 25 h` and DECSCUSR when they are at their defaults; clients reset before a replay, so none of this changes what they draw. An unset program cursor style leaves each client's configured cursor defaults intact. The xterm engine's serializer boundary owns cursor position, visibility and mouse encoding because the addon omits them.

Which triggers keep terminals and which close them is owned by the stop reason (`keepTerminals`) that flows from the request through the supervisor to `stop()`. The kill side always ends in the reaper (`terminal-worker-reaper.ts`), the only path that signals terminal processes outside a connected daemon.

## Record, socket and secret

The worker writes `$PASEO_HOME/terminal-worker/<pid>.json` (owner-only) with its pid, protocol version, socket path, random secret, runtime copy and terminal programs. One daemon holds the home's pid lock. Its records and sockets belong to that home.

- The first frame must be `hello` with the secret; anything else closes the connection. Anyone authenticated can type into every shell, so the record and Unix socket are `0600` inside a `0700` directory.
- New socket names include the record id. A stale record whose pid belongs to a newer worker cannot reach that newer worker. Existing records keep their recorded paths. Legacy paths use only the home and pid, so force-killing through one also requires successful authentication. A legacy socket that cannot authenticate stays unconfirmed.
- A missing pid (`ESRCH`) retires the record without signaling the worker. An accepting socket (`owned`) identifies the live worker without running a process query; cleanup asks it to shut down, then checks again before force-killing it after the grace period (`taskkill /T` on Windows). A live pid whose socket is refused is never treated as gone: cleanup inspects the process (`ps` on POSIX, `Get-CimInstance -ErrorAction Stop` on Windows) for the worker's `--paseo-terminal-worker <recordId>` marker (and any legacy recorded birth time). A proven live worker with a refused socket (`stranded`) is routed to the reaper from startup, reconnect, and shutdown and force-killed; a proven unrelated or reused pid (including POSIX `EPERM` or a birth time newer than `record.createdAt`) retires the stale record unsignaled; an unverified live pid after a refused socket (such as a broken Windows CIM query or unreadable command line) logs a warning and retires unsignaled so updates and the worker limit are not blocked. An inconclusive socket probe (`unknown`) counts toward the worker limit and stays unresolved for retry without signaling it.
- Workers never query their own birth time or command line at startup. Readers accept legacy identity fields and check their birth time during refused-socket fallback. Daemons through 0.15.1 report new records unreadable and cannot adopt them.
- Windows terminal programs have no recorded birth time and terminal creation never launches PowerShell; Windows invokes `Get-CimInstance` only as the refused-socket fallback for a live worker pid. Linux and macOS retain program birth-time checks through `ps` with `LC_ALL=C`; Linux also walks sessions to find surviving jobs.
- Unix socket paths have a byte budget (103 on macOS, 107 on Linux). Long dev homes use an owner-only fallback under `$TMPDIR/paseo-<uid>/` or `/tmp/paseo-<uid>/`. An existing directory must be a real `0700` directory owned by you; a shared root is never chmodded.
- A home on a filesystem that refuses Unix sockets (AFS, some network mounts) passes those checks and then fails the bind with `EPERM`, `EACCES`, `EOPNOTSUPP` or `ENOTSUP`. The worker moves on to the next directory on those codes only; any other listen error fails the start. The record carries the path the worker bound, so nothing else recomputes it.
- A kill cleanup that cannot confirm every process gone writes `closing-<recordId>.json` beside the worker record. The worker rewrites its own record whenever a terminal starts or exits, so the kill intent has to live in a file it never writes. A closing record is never adopted; the next stop or start retries it.
- An unreadable record of either kind makes `daemon status` and a kill restart fail with its path: a kill cleanup that met it could not check what it names, and leaves nothing else behind. A read that fails with `EPERM`, `EBUSY` or `EACCES` is retried for 250ms first: on Windows, opening a record while the worker renames its new copy over it fails that way for a moment.

## Protocol versions

`TERMINAL_WORKER_PROTOCOL_VERSION` (`terminal-worker-protocol.ts`) is bumped whenever a request, response or event changes shape. A daemon classifies each live worker at start:

| Worker reports                     | Daemon does                                                                                                                                                 |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| its own version                    | adopts it                                                                                                                                                   |
| one version older                  | adopts it to drain: it keeps its terminals, takes no new ones, and is let go after its last terminal exits                                                  |
| two or more older                  | shuts it down; its terminals close (logged)                                                                                                                 |
| newer, or a version it cannot read | leaves it running, undriven; `list_terminals` and `create_terminal` answer `rpc_error` `terminal_worker_incompatible`, and `paseo daemon status` prints why |

Never more than two workers run. A new worker launches only when none is current, none is incompatible and fewer than two run. The count comes from the records, so an unreachable worker counts, as does one whose socket probe is inconclusive, and one a cleanup could not confirm gone. When two run, the daemon starts with no current worker, and the first terminal created after one of them exits launches it.

**The frozen envelope never changes across versions:** the frame format (4-byte length + `v8.serialize`), `hello`/`helloAck`, the `listTerminals` info fields and `shutdown`. That is what lets any daemon close any worker: a kill stop sends `shutdown` to a newer worker it cannot otherwise drive. Protocol 5 hard cuts unreleased protocols 1 through 4, including the acknowledgement-based replay contract: those workers are obsolete and close. For future versions, keep a previous-version adapter so the draining worker can still be driven, and drop the adapter for the version before that.

Protocol 8 moves manual title changes into the worker and acknowledges them after it applies them. Protocol 7 workers keep serving their existing terminals, but renaming one returns an error asking you to open a new terminal: those workers have no title-mutation request. Protocol 6 workers are now two versions old and close during startup.

Tests stand up other versions with `PASEO_TERMINAL_WORKER_PROTOCOL_OVERRIDE`, read by the worker. It is test-only.

## Display replay

The worker keeps the headless VT model and generates ANSI. A replay request emits begin metadata (dimensions, retained history, revision and input modes), at most 64 KiB per data chunk, and end. Live output keeps flowing independently during replay. Capture is synchronous with PTY callbacks; flush the output coalescer before the cut so a later batch never includes bytes already in replay. Retained-history metadata counts the worker history before the request limit.

ConPTY renders a console rather than forwarding every program escape sequence unchanged. A program write callback does not establish that its hidden cursor move or input modes reached the worker. Test exact ANSI fidelity at the serializer boundary; PTY integration compares the initial replay plus committed observed output at the capture cut, including startup modes.

The worker paces replay writes on its local socket; the daemon synchronously queues each event into the application's bounded transport. App network delivery does not extend the worker's request deadline. There is no per-chunk acknowledgement or second replay delivery queue in the daemon. The physical application transport owns its 64 MiB high-water close, so a backed-up app cannot hold worker capture open. Each daemon viewer still holds at most 4 MiB of live output during capture, then drops revisions already present in the worker replay. Capture failure and tail overflow affect only that viewer; PTYs and healthy viewers keep running.

Live traffic that fills the shared worker socket beyond 4 MiB disconnects the stalled controller. Reconnection adopts the surviving sessions and requests fresh replay for existing streams. Readiness does not require a revision: adoption announces readiness without one, while the replay capture supplies the revision used for deduplication.

The SDK advertises `terminal_chunked_replay` only because it decodes begin/data/end. Capable clients receive these events directly; the daemon collects one Restore frame only for older ANSI clients. The SDK normalizes an older host's single Restore into the same lifecycle. Capture stays a worker request; bootstrap readiness uses `hasOutput`, not a transported grid.

## Running from its own copy

A worker outlives the installation that started it. An npm or desktop update replaces that installation's files, and the next terminal the old worker creates would load node-pty's `spawn-helper` and the zsh integration from paths that no longer exist. So a built daemon does not launch the worker from its install:

- `npm run build` bundles the worker with esbuild (`packages/server/scripts/build-terminal-worker.mjs`) into `dist/server/terminal-worker/` with its `shell-integration/` and the libghostty-vt `wasm/` beside it. `ghostty-vt` resolves `./wasm/` relative to its own module, so the same code finds the files in dev, in `dist/server/terminal/ghostty-vt/wasm/` (copied by `build:lib`), and next to the bundle. Only node-pty stays external. A package loaded through a module-local `createRequire` is invisible to esbuild and would be missing at run time; `terminal-worker-runtime.test.ts` fails if the bundle loads anything but built-ins and node-pty.
- Before launching, the daemon copies the bundle, the shell integration, the WASM files and node-pty (this platform's native build only) into `$PASEO_HOME/terminal-worker/runtime-<paseoVersion>-<hash>-<attempt>/` and launches from there. The hash covers the bundle, both `.wasm` files and node-pty, so a local rebuild of the same version gets its own copy.
- Each attempt writes straight into its own directory, and a marker file written last publishes it for reuse. Do not publish by renaming a staging directory: Windows refuses to rename a directory while a file inside it is open, and antivirus opens files as they are written. The random attempt suffix keeps a new attempt clear of a failed one that is still locked.
- A copy no record names is deleted after a draining worker exits, after a kill cleanup, and at daemon start, but only once it is 10 minutes old, finished or not. The window protects a copy still being written and one published for a worker that has no record yet. The next copy of the same version and hash removes unfinished attempts without waiting.
- Deletion renames the copy to `.tmp-removed-*` first. If a locked file stops the rename, the copy stays whole and usable; if it stops the delete partway, the next prune finishes it without waiting. The daemon and the reaper delete copies, never the worker itself, so a worker exiting cannot remove a copy a new worker is about to launch from.
- Dev (`.ts` source) launches from source and copies nothing.

Each create carries the controlling daemon's environment and Paseo CLI path (`baseEnv`, `paseoCliPath`), so a terminal opened after an upgrade gets the new installation's `PASEO_CLI` while older terminals keep theirs.

## Desktop

Desktop app updates and version-mismatch restarts stop the daemon with "keep terminals" on macOS and Linux, through `daemon stop --keep-terminals` (the shutdown RPC; SIGTERM always means "stop and close"). A daemon that predates the feature cannot keep terminals: the CLI refuses before sending anything, and desktop logs that and stops it with its terminals closed.

On Windows every desktop stop closes terminals. In the desktop app the worker runs as `Paseo.exe` with `ELECTRON_RUN_AS_NODE`, and a surviving one would lock the install folder the NSIS update replaces. Restarts, crashes and npm self-updates keep terminals on Windows too.

## Known limits

- On macOS `ps` has no session id, so a HUP-ignoring child of a shell that had already exited before cleanup started (re-parented to launchd) is not found. Linux reaches it through the session; a program that `exec`s keeps its entry on every OS.
- On Linux, a member of a gone shell's session is signaled only if its environment carries that terminal's `PASEO_TERMINAL_ID`. A job that scrubbed its environment (`env -i`) is reported as unconfirmed, with its pid, and never signaled.
- The agent-hook activity URL is baked into each shell when it starts. If the daemon's listen address changes across a restart, older shells report to the old address.
- Restoring terminals after a reboot is out of scope: records from an earlier boot are retired without signaling anything.
