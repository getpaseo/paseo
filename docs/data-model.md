# Data Model

Un-encodable persistence, downgrade, caching, and priority-lane invariants across the daemon (`$PASEO_HOME`) and client stores.

## Store surface and identity rules

- **Store surface:** Each store method maps to one SQL statement or transaction. Callers never coordinate read-merge-write locks, queues, or uniqueness races outside the store.
- **Opaque IDs and lexical roots:** Normalize project roots with `path.resolve`, never `realpath`. New `projectId` (`prj_<16 hex>`) and `workspaceId` (`wks_<hex>`) values are opaque; never parse or rekey them. Legacy path- or remote-shaped IDs remain readable without merging.
- **`projectKey`:** Persisted cross-host equivalence metadata. Consumers never derive it from live Git.
- **`cwd` vs `worktreeRoot`:** Intentionally differ for subprojects inside a worktree. Archive runs lifecycle teardown from `cwd` and removes `worktreeRoot` only after its last active reference disappears.
- **Memory caching:** Only unarchived agents and active workspaces stay cached in memory (long-lived hosts carry roughly 100 archived rows per active row). Queries that include archived records must use SQLite indexes; never load the whole table.

## Daemon database

`$PASEO_HOME/paseo.db` uses `node:sqlite` (requires Node 22.16 or newer) and stores agents, workspaces, timelines, message queues, receipts, subscriptions, access control, and MCP tokens.

- **Migrations and downgrades:** Pending migrations run in one startup transaction. Mark destructive changes `breaking` so `schema_versions.min_reader_version` stops older daemons with `DatabaseSchemaTooNewError`. Additive migrations keep older daemons working.
- **Open failures:** `DatabaseOpenError` stops the daemon. Never delete or recreate `paseo.db`.
- **Permissions and durability:** Enforce mode `0600` on `paseo.db`, `-wal`, and `-shm` on every open. Use WAL with `synchronous = NORMAL`.
- **Checkpointing:** SQLite auto-checkpoint stalled the event loop for up to 100 ms during streaming. Keep auto-checkpoint disabled in favor of the worker thread (re-enable only if the worker exits).
- **Synchronous callbacks:** `read` and `write` callbacks must stay synchronous so transactions never span an `await` or interleave.
- **JSON-string columns:** Store text and structured payloads as JSON strings so NUL bytes and lone surrogates round-trip through `node:sqlite`.
- **Legacy migration and copy scripts:** Older daemons cannot read records moved into `paseo.db`. Restoring `agents.migrated/` or `workspaces*.json.migrated` is the only rollback. Tools copying `$PASEO_HOME` metadata must use `scripts/copy-stored-agents.mjs` and `scripts/copy-stored-workspaces.mjs`.
- **Access control downgrade:** Downgrading to `v0.22.4` keeps host passwords enforced, but drops access control and invite-only relay enforcement until re-upgrade (data stays intact on disk).
- **Receipts retention:** Finished receipts expire after 14 days. In-flight creations and `pending` messages are never deleted because their outcome is unknown.

### Agent message queues

Undelivered per-recipient messages persist in `paseo.db` as JSON strings so NUL bytes and lone surrogates survive restarts. See [agent-lifecycle.md](agent-lifecycle.md).

### Agent subscriptions

Durable subscriber-to-target edges in `paseo.db` are unique per `(subscriber_agent_id, target_agent_id, COALESCE(target_server_id, ''))`. Legacy `finish-subscriptions.json` migrates once and renames to `.migrated`. See [agent-lifecycle.md](agent-lifecycle.md#relationships).

## Daemon config and compound commits

- **`config.json` strict parsing:** `PersistedConfigSchema` parses strictly, so older daemons drop unknown fields on write. Gate new config UI on `server_info.features.*`.
- **Profile list semantics:** `terminalProfiles` and `agentProfiles` replace wholesale (never merge). For `terminalProfiles`, absent means defaults while `[]` means none; for `agentProfiles`, both mean none.
- **`paseoTools` scope:** Controls catalog visibility only. It is not a security boundary for agents with shell access.
- **Skill selection:** `agents.skills.selection` does not persist installed state; installed state is derived from disk.
- **Workspace label compound commit:** `workspace-labels.transaction.json` flipping to committed is the durable commit point. Recovery rolls back prepared-only transactions and never reapplies stale after-images over later mutations. If state is uncertain live, writes freeze with `workspace_label_storage_uncertain` until restart.

### Shared ordering

**Path:** `$PASEO_HOME/projects/ui-order.json`

Ordering records and complete device target inventories share one atomic write boundary.
Preferences are partitioned by the admitted principal; a device preference namespace is
that principal plus the hello `clientId`. This is a same-authority preference identifier,
not a credential. Clients sharing a principal can collide on a `clientId` and overwrite
its inventory. Do not use it for access control or describe forgetting preferences as
revoking login.

Disconnect never deletes an inventory, and there is no TTL. `ui.order.devices.forget`
forgets a device inside the requesting principal with the existing ordering write
permission. Its durable epoch fences previously admitted physical sources, including
late target and order writes. A new connection with that `clientId` can register again.
No device-management UI or pairing authority is implied by this operation.

Only the first explicit gesture can initialize a scope at revision zero. Its seed is the
complete dragged pane order for tabs, or the moved host's visible workspace order within
the project or Pinned section. Shared project workspace records populate the Manual cache;
Created/Last prompt remain host-sorted. Sort preferences, project headers, and cross-host
interleaving stay local. Snapshots, cache hydration, and other panes never seed a scope.
Initialization uses the same
revision CAS as later writes: the losing initializer discards its seed and replays only
its precise move on the winner's record. Later gestures never replace the whole order.

The app waits for this connection's authoritative workspace refresh before replaying pending
moves. Cache hydration is not membership authority. An unpinned or archived moved item is
cancelled with visible feedback; removed anchors are discarded while remaining valid moves
stay queued. Read subscriptions require `workspace.read`; inventory and gesture writes use
the server-advertised `workspace.manage` permission.

Inventory replacement and sorting use independent revisions in the same serialized
owner. Cleaning a closed target checks the union of the principal's inventories inside
that commit, so an offline device keeps its targets alive. Scope pruning reads the live
registry inside the ordering queue. `OrderingService` enforces the inventory bounds itself:
at most 4096 workspaces per device and at most 4096 targets per workspace, on both the
incoming inventory and the merged one. Exceeding either bound fails explicitly; history is
never truncated to fit it.

## Client stores

### Replica row store

IndexedDB (web/Electron) and `expo-sqlite` (native) store typed `(serverId, kind, id)` rows. The store is unencrypted at rest.

- **Cap and eviction:** 32 MiB budget with whole-host LRU eviction. Track `(key, utf8ByteSize)` only in memory, never payloads.
- **IndexedDB size index:** Opening an IndexedDB written before the size index existed drops its rows so uncounted rows cannot bypass the budget.
- **Cross-tab safety:** Tabs commit directory deltas only when the persisted checkpoint revision matches the revision they read or wrote.
- **Schema stability:** Add new row kinds without bumping the schema version; a bump drops every cached row. Older builds skip unknown kinds and delete them on the next baseline replacement, so new kinds must be optional on read.
- **Atomicity:** Directory changes and their checkpoint commit together. Invalid directory rows repair together with their checkpoint so a launch cannot accept a partial baseline.
- **Accounts row:** Holds host account metadata for prompt authors across disconnects; permissions, devices, and invites are never saved.

### Saved hosts

`@paseo:daemon-registry` is shared across all builds on a device (including downgrades) and holds passwords. Never remove this key. Read entries individually, skip unreadable ones, and write them back on every save.

## Git process limits

Every daemon Git command shares global rate (default 64 starts/s) and concurrency (default 8) limits across three priority lanes: `high` (worktree create/archive), `normal` (caller-waited operations such as diffs), and `background` (reconciliation, watcher/poll refreshes, fetches).

Daemon-initiated fan-out must run in `background`. One rescan over ~90 worktrees queues over 1,000 commands and starved cold diffs when run in `normal`.
