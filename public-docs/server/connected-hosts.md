---
title: Connected hosts
description: Register remote Paseo daemons on a local daemon so agents, SDK clients, and plugins can run work across machines.
nav: Connected hosts
order: 63
category: Server
---

# Connected hosts

A connected host lets one Paseo daemon (daemon A) maintain a persistent link to another Paseo daemon (daemon B). Agents, CLI commands, SDK clients using [`client.hosts`](/docs/reference/sdk#clienthosts), and server plugins using the [Plugin API](/docs/reference/plugins) can talk to daemon A to create workspaces, launch agent sessions, and subscribe to remote activity on daemon B without holding separate credentials for every machine.

Saved connected hosts belong to the daemon that stores them in `$PASEO_HOME/paseo.db` (mode `0600` on POSIX systems). This list is separate from the host profiles saved in Paseo Desktop or the mobile app.

## Register a connected host

Add a remote daemon with `paseo host add`:

```bash
paseo host add ssh://dev@buildbox --label "Build box"
```

Pass `--meta key=value` (repeatable) to attach searchable metadata such as architecture or environment:

```bash
paseo host add ssh://dev@gpu-box --label "GPU box" --meta gpu=a100 --meta region=eu
```

### Supported connection targets

Daemon A connects to daemon B using any standard Paseo daemon endpoint:

| Target format              | Example                                         |
| -------------------------- | ----------------------------------------------- |
| `host:port`                | `100.64.0.12:6767`                              |
| `tcp://`                   | `tcp://100.64.0.12:6767`                        |
| `ws://` or `wss://`        | `wss://paseo.example.com/ws`                    |
| Unix socket / Windows pipe | `/run/paseo/daemon.sock` or `\\.\pipe\paseo`    |
| `ssh://`                   | `ssh://dev@buildbox:2222?daemonPort=6767`       |
| `relay://`                 | `relay://...` (from `paseo daemon pair --json`) |
| Pairing URL                | `https://app.paseo.sh/#offer=...`               |

Credentials supplied in a connection URI are stored in `$PASEO_HOME/paseo.db` and are never returned by read APIs. Keep this file private when backing up daemon state or collecting diagnostics.

Earlier versions stored connected hosts in `$PASEO_HOME/hosts.json`. The daemon imports that file once and never changes it, so a downgraded daemon sees the hosts as they were before the upgrade. The file still holds their credentials. Delete it once you no longer need to downgrade.

## Manage saved hosts

Every registration receives a stable `registrationId` (`hst_<uuid>`) before daemon B is even reachable. Use `registrationId` with [`paseo host`](/docs/reference/cli#paseo-host) management commands, and use the destination's learned `serverId` when routing API or agent calls.

```bash
paseo host ls
paseo host inspect hst_...
paseo host disable hst_...
paseo host enable hst_...
paseo host update hst_... --label "Primary build box" --meta tier=fast
paseo host update hst_... --remove-meta tier
paseo host rm hst_...
```

Removing a host ends active subscriptions routed to it and notifies subscribed agents that the host is unavailable. Disabling a host closes its link while preserving the registration and opt-out state.

## Identity pinning and recovery

When daemon A connects to daemon B for the first time, it records and pins daemon B's `serverId`. On every reconnect, daemon A verifies that the remote peer presents the same identity before admitting routed channels.

Daemon A rejects a registration and places it in an `error` state for three identity conditions:

- `self_host`: The target resolves to daemon A itself.
- `duplicate_host`: Another registration on daemon A already pins the same `serverId`.
- `server_id_mismatch`: The destination responded with a different `serverId` than the pinned one (for example, after reinstalling or resetting Paseo on daemon B).

To accept a new identity after intentionally resetting daemon B, update the registration with `--replace-identity`:

```bash
paseo host update hst_... --connection ssh://dev@buildbox --replace-identity
```

Transient network drops and SSH errors (such as a locked SSH agent or an unreachable host) keep the host in `offline` status and retry automatically with capped backoff.

## Multiplexing, hops, and limits

Each enabled registration maintains one physical link between daemon A and daemon B. Status monitoring and every routed consumer share that link through isolated virtual sessions (`VirtualHostSocket`).

- **One-hop limit**: A routed session on daemon B cannot route a second hop to a third daemon (`A -> B -> C` is rejected).
- **No reverse access**: Saving daemon B on daemon A does not allow daemon B to open sessions or run commands on daemon A.
- **Capacity caps**: A daemon supports up to 128 saved hosts, 128 simultaneous routed channels in total, and 32 simultaneous channels per caller. An overflowing channel closes without affecting sibling channels or the underlying physical link.

## Authority and permission intersection

Routed calls never widen permissions. When a caller on daemon A opens a routed session to daemon B, daemon B intersects two permission sets:

1. The caller's granted permissions on daemon A.
2. The permission ceiling of the credential used by daemon A's physical link to daemon B.

The resulting virtual session holds only the permissions present in both sets. If the parent credential's grants change or are revoked, daemon B closes existing virtual channels so reconnections re-admit with current authority.

On daemon A, managing host labels and enabling or disabling a registration requires `tunnel.manage`, and changing the connection target or metadata on a registration owned by another producer requires either that producer or `access.manage` under Paseo's [access & permissions](/docs/server/access-and-permissions) model.

## Delegating work across hosts

For multi-machine [orchestration](/docs/orchestration), agents running on daemon A can discover connected hosts with `list_hosts`, then pass the destination `serverId` to fleet tools such as `create_workspace`, `create_agent`, and `send_agent_prompt` (omitting `serverId` targets the calling daemon). Check the [MCP tools reference](/docs/reference/mcp) for the full list of `serverId`-enabled tools.

When creating a remote agent session, specify a destination workspace and explicit provider and model rather than relying on local filesystem defaults. Subscriptions to remote agents persist in daemon A's SQLite database and recover across reconnects and daemon restarts.
