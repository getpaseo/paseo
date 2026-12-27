# Protocol Compatibility

The app and daemon ship separately, and dev reloads can also run new app code against an old daemon. Check the connected daemon version when diagnosing cross-boundary behavior.

## The protocol contract: always compatible

Old apps must parse messages from new daemons, and new daemons must parse messages from old apps.

- New fields are `.optional()`. Never flip optional to required, remove a field, or narrow a type (`string` to enum, nullable to non-null). Keep reading fields you stop sending.
- Wire objects ignore unknown keys. Do not put `.strict()` on wire schemas. The one exception is browser automation requests, which reject legacy tab targeting.
- **`hello.rejected` downgrade rules:** Emit `hello.rejected` only when the client sent `hello.auth` or advertised `hello_rejection` or `evolvable_hello_rejection`. Never send it for transient restarts (it stops reconnects). For `hello_rejection`-only clients, downgrade unknown reasons to `password_required` or `incompatible_protocol`, restrict `accepts` to `["password"]` or `[]`, and omit `message`.
- **Unknown-variant pruning:** `safeParseSkippingUnknownVariants` drops unknown elements inside arrays, keeping the message. Pruning traverses only objects, arrays, and discriminated unions; lists inside plain `z.union()` branches or record values are not pruned. Skipping is not support: gate new values at serialization with `session.supports(...)` when old clients must see something.

## The feature contract: per feature, gated once

Gate new features once on `server_info.features.*`, then run the feature or ask the user to update the host.

- No fallback paths or defensive branches scattered through a feature.
- Never gate an established request on a new enhancement (for example, whole-turn pagination needs a capability, reading history does not).

## Client capability ownership

Add every new capability to `@getpaseo/client` exhaustive defaults and implement its decoding or subscription behavior there. On capable daemons, connecting creates no stream or event demand; subscriptions own their membership and restore on reconnect.

A capability can also change what a reply to an existing request contains. `bounded_timeline_pages`
tells the daemon that the client pages through history instead of expecting `limit: 0` to return all
of it, so the daemon may cut the reply at its page budget. The request and response schemas are the
same for both kinds of client. A client that omits the capability keeps complete replies until the
`COMPAT(boundedTimelinePages)` shim is removed; see [timeline-sync.md](timeline-sync.md).

## Terminal ANSI replay

Terminal replay intentionally drops JSON-era apps (requires app v0.1.81 or newer). `terminal_chunked_replay` is SDK-owned delivery behavior. `observeTerminal` defaults to an explicit full snapshot because omitting restore on an ANSI-era host selects its discarded JSON path. Terminals require `terminal-restore-modes`.

## Frame transport

- **Negotiation:** `frame_codecs` is omitted on `local` transports unless explicitly requested; routed hosts behind a loopback origin still compress end to end. The daemon sends `server_info` before applying the negotiated codec.
- **Framing (`0x31`):** Stateless per-frame compression (no cross-frame dictionary). `START | END | ENCODED` (`0x07`) works without `binary_chunking_v1`; multi-chunk or unencoded chunking requires `binary_chunking_v1`. ENCODED frames without a negotiated codec fail closed. Receivers enforce a 100 MiB decompression cap.
- **Async codecs:** Node uses `node:zlib` synchronously up to 256 KiB and libuv async above it. Async codecs preserve FIFO order. When a peer disconnects, the daemon awaits `flushInbound()` before `close()`.
- **Android queue limit:** React Native WebSocket does not expose queued bytes, and OkHttp hard-closes past 16 MiB queued. Native disables outbound chunking (including routed channels) while keeping inbound chunking and single-frame compression enabled.

## Owned observations

`owned_subscriptions` negotiates source-owned delivery ([architecture.md](architecture.md#websocket-protocol)). Against older daemons, the client uses legacy RPCs and shared last-query-wins slots.

- Legacy slots at the daemon are keyed by physical socket so an old connection cannot replace a modern sibling sharing the same logical client ID.
- `workspace_setup_observation` clients never request details via the legacy session event category. Broadcast-era hosts require an update before wire silence is guaranteed.

## RPC naming

- New session RPCs use dotted names ending in direction: `domain.namespace.verb.(request|response)`. Use verbs (prefix reads with `get_`). Never use slashes or add new flat names.
- Finite streaming requests emit `.update` frames sharing `requestId` before the terminal `.response` (for example, `usage.list_reports.*`). Register updates as replies of the originating request for source-owned routing.
- Requests put parameters at the top level; responses nest results under `payload`. Both carry `requestId`.
- Keep `checkout.forge.*` and `forge.search.*` strictly forge-neutral (no GitHub-specific enums). Retain `checkout.github.*` only for legacy compatibility.

## AOT validation and schema purity

Inbound WebSocket validation uses exact-pinned `zod-aot` for Hermes mobile performance (a 353 KB snapshot dropped from 10.9 ms / 5.9 MB on Zod to 2.5 ms / 1.2 MB).

- Keep one generated validator function per message type. Whole-envelope compilation produced an 11 MB function causing ~800 MB V8 Maglev compile stalls (`ws-outbound.test.ts` enforces <1 MB per function).
- Wire schemas must be pure structural declarations: no `.transform()`, `.catch()`, or `.preprocess()`. Use `z.discriminatedUnion()` for shared literal tags. Put `.default()` on primitive leaves only.
- Generation runs on `prebuild`, `pretypecheck`, `pretest`, and `watch`, never on install.
- `compile-validation-aot.mjs` replaces `zod-aot`'s `CompiledSchema` import so published `.d.ts` files stay free of devDependency `TS2307` errors (`published-declarations.test.ts` enforces this).

## Compatibility shims

Tag every shim at the site that must be deleted:

```ts
// COMPAT(workspaceFileEditing): added in v0.2.0, remove after 2027-01-18 once daemon floor >= v0.2.0.
```

`rg "COMPAT\("` is the cleanup backlog. Never hide compatibility in untagged `??` fallbacks.

## QA

If you touch `packages/protocol`, state in the pull request why an older app still parses your message and why an older daemon still satisfies your app. See [qa.md](qa.md).
