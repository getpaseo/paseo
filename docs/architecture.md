# Architecture

Cross-package invariants for Paseo's daemon, protocol, client, app, CLI, relay, and desktop wrapper. See [connected-hosts.md](connected-hosts.md), [hub.md](hub.md), [relay-endpoint-security.md](relay-endpoint-security.md), and [SECURITY.md](../SECURITY.md) for boundary details.

## Package boundaries

- **Server subpath imports:** Desktop and CLI must import `@getpaseo/server/daemon-control`, `/configuration`, or `/process`, never the root export. The root export loads daemon bootstrap and wire schemas eagerly. Shared configuration schemas belong in protocol leaf modules.
- **Terminal worker:** PTYs run in a detached worker process that survives daemon restarts, crashes, and upgrades. See [terminal.md](terminal.md).
- **Project Git observer vs checkout watcher:** The daemon keeps one global non-recursive watch on each active project root's `.git` entry (including empty projects, with no clients connected). It is deliberately separate from the recursive working-tree watcher, which intentionally drops non-Git directories.
- **Workspace git and forge runtime store:** In-memory and keyed by directory. Refcounted watches control refresh only; session cleanup and archive retain snapshots. Only removing the final active workspace for a directory clears it.
- **App data-reading boundary:** Read data in `packages/app/src` only through `@/sync`, `@/data/host-query`, or `@/data/query`. Raw TanStack Query hooks are restricted to `packages/app/src/data/`. Query keys must name host and resource, never connection state.
- **Client creation adapter exception:** `packages/client/src/creation/` adapts keyed creation to legacy create/send on old hosts. This adapter is an explicit exception to the no-fallback rule in [protocol-compatibility.md](protocol-compatibility.md).

## WebSocket protocol

- **Handshake:** There is no separate welcome frame. The daemon sends one initial `status.server_info` after accepting `hello`.
- **Logical sessions and provenance:** One logical `Session` spans multiple physical sockets. Each socket owns its capabilities, subscriptions, and in-flight operations. `session.supports(...)` reads the requesting or observing source socket; a socket must never borrow a sibling's capabilities.
- **Application liveness (`ping`/`pong`):** Clients send top-level JSON `ping`/`pong` every 10 seconds, not RFC6455 control pings or session RPCs. Two missed windows tear the socket down. On foregrounding, the client runs two fresh 5-second windows, discarding pre-suspension misses and timers that fired late after another suspension. The first ping claims an ownership lease; raw/legacy sockets that never send ping never enter the lease and never expire.
- **Slow-client limit and RPC timeout:** Every physical send path enforces an 8 MiB outbound high-water mark (above the terminal 4 MiB soft threshold). Broadcast JSON is serialized once; crossing the limit terminates only that physical socket without disturbing siblings on the same logical session. Default session RPC timeout is 60 seconds.
- **Terminal PTY resize:** Last-interacting-client-wins. Passive attach, restore, font settling, or refit must never emit resize frames.
- **Creation ownership:** Creation is daemon-owned across socket lifetimes. Workspace readiness publishes before provider startup. Agent registration commits creation, so a rejected first prompt is a turn error on that agent, never a creation failure. Receipt replay must not resend the prompt.
- **Directory search:** `directory_suggestions_request` is one daemon-owned engine. Clients may prepend recent projects for bare queries, but must not parse filesystem query syntax or re-filter the daemon response.

### Compatibility rules

Schema rules, capability gating, `COMPAT(...)` tags, RPC naming, and AOT validation live in [protocol-compatibility.md](protocol-compatibility.md).

## Right-sidebar boundary: directory-backed vs workspace-owned

Two workspaces can share one `cwd`. Right-sidebar surfaces stay consistent by keying state on what owns it:

- **Directory-backed — keyed by `(serverId, cwd)`, never `workspaceId`:** git status, git diff, forge change request status, change request timeline, file preview content, and directory listings.
- **Workspace-owned — keyed by opaque `workspaceId` (`cwd` fallback only for old payloads):** review draft comments, working diff comparison, composer attachments, and file-explorer open/expand state.

Do not "fix" same-`cwd` sharing away. Re-keying directory-backed queries by `workspaceId` makes two views of the same checkout diverge. Re-keying workspace-owned state by `cwd` leaks drafts and UI state between siblings. Duplicate listing caches inside `workspaceId`-keyed explorer state are acceptable because both read the same directory.

## Desktop and supervisor invariants

- **GUI or CLI:** On Windows one executable is both, so the desktop and the `paseo` CLI decide what an argument list asks for with the same function, `packages/cli/src/classify.ts`. Change the rules there, never in a desktop-only check. `packages/desktop/src/desktop-launch-args.ts` removes the executable, the development entrypoint and Electron's own switches first.
- **`desktopManaged` flag:** Only Desktop launch writes `desktopManaged: true` to `paseo.pid`; CLI strips it. Bundled CLIs before v0.9.0 exported it, so Desktop replaces those daemons on update. Quit, Settings, and host removal stop only daemons launched by the current session, matched by `{pid, startedAt}`.
- **Supervisor `paseo.pid` trust boundary:** Only the supervisor publishes its ready worker's endpoint in `paseo.pid`, clearing it before respawn. `config.json` expresses desired state, never an endpoint fallback. This metadata is not cryptographic listener ownership (edited endpoints, PID reuse, and address takeover races remain outside it). A stale heartbeat never reclaims a live lock.
- **In-app browser partitions and ownership:** Partition names `(route, profile)` are identity (`persist:paseo-browser` and `persist:paseo-browser-host-<16hex>` predate profiles; never rename them). Active browser state is keyed by `(host window, workspace)`. Agent keys use `skipIfUnhandled` so unhandled Enter stops in the guest instead of reaching the host composer.
- **Multi-window geometry:** Only the first window persists saved geometry. Additional windows cascade at default size to avoid overwriting the single window-state store.

## Relay

- `packages/protocol/src/relay-endpoints.ts` is the only module that parses relay addresses and chooses their default TLS setting.
- `relay-runtime.ts` alone starts, stops, or moves the outbound transport for `daemon.relay.set`, config patches, and `paseo reload`. Leaving a relay revokes its tunnel tickets and ends its client sessions immediately, without the reconnect grace window.
- A relay switch runs on `setImmediate` so the response leaves before a caller on the old relay disconnects. `daemon.relay.set` requires `confirmed: true` before applying a change that disconnects active relay clients.

## Outbound networking

The daemon and its plugins honor `HTTPS_PROXY`, `HTTP_PROXY`, and `NO_PROXY`. Lowercase forms take precedence. Loopback (`localhost`, `127.0.0.1`, `::1`) always connects direct. SOCKS-only `ALL_PROXY` and system proxy settings are unsupported. Agent and terminal environments stay untouched.
