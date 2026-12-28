---
title: Access & permissions
description: Control who can reach your Paseo host with access control, host passwords, single-use invites, and semantic permissions.
nav: Access & permissions
order: 65
category: Server
---

# Access & permissions

Access control decides whether a device needs an invite to connect to your host. When it is on, every device on a network or relay route needs a saved sign-in, a single-use invite, or the host password. Use a host password for a single-owner network or Docker deployment, and invites when you share a host with teammates or want to sign out devices one at a time.

Access settings, accounts, saved sign-ins, and pending invites live in `$PASEO_HOME/paseo.db`. Local trust boundaries, `$PASEO_HOME` secret protection, and DNS rebinding checks are covered in the [Security overview](/docs/security).

## Host password {#daemon-password}

Set a host password as a way to sign in as the Owner. The app saves the host password and sends it on each connection, so the host keeps no saved sign-in for a device that connects this way. Some devices may still have a saved sign-in that a password change does not remove: devices on an older Nightly app that does not keep the host password, and devices that connected with the password while the host ran an earlier Nightly or set the host's first password over the network. A device that has the current host password can sign in again after you sign it out, so change the host password too if you want to keep it out. While a host password is set, every remote route requires sign-in, including localhost TCP, browser sessions, explicit CLI `--host` connections, reverse proxies, and relay connections. The host password is separate from [access control](#access-control): setting, changing, or removing it leaves access control and invite-only relay as they are.

To set a host password:

```bash
paseo daemon set-password
```

On WebSocket connections, the host password is accepted alongside a valid invite or a saved sign-in. Invites and saved sign-ins work without the host password even when one is set. On ordinary HTTP bearer endpoints from remote devices, the host password is required because saved sign-ins apply only to WebSocket sessions.

To remove the host password:

```bash
paseo daemon set-password --remove
```

Removing the host password disconnects every device that has no saved sign-in, including phones and computers that connected with the password. What they need to reconnect depends on [access control](#access-control). If access control is on, they need an invite. If it is off, direct connections require no sign-in, so anyone who can reach the host directly can connect; over the relay, devices need an invite once invite-only relay is on. `set-password --remove` prints who can connect once the password is gone. To keep a phone or another computer connected either way, connect it with [an invite](#pairing-invitations) before you remove the host password so it gets a saved sign-in.

If any route will require an invite after removal, a device that connects with the host password alone and cannot keep a saved sign-in cannot remove the password, and the host refuses the request. A device that can keep a saved sign-in gets one as it removes the password and stays connected. If that device is already signed in to another account, the host refuses the request.

In foreground deployments (`paseo daemon run` or Docker), you can also set `PASEO_PASSWORD` in the environment. When `PASEO_PASSWORD` controls the host password, `paseo daemon set-password` refuses edits until you update or unset the environment variable and restart.

### Password behavior and limits

- **Storage**: Stored as a bcrypt hash (cost 12) under `daemon.auth.password` in `$PASEO_HOME/config.json`. Maximum length is 72 UTF-8 bytes.
- **Live updates**: Setting, changing, or removing the host password with `paseo daemon set-password`, or reloading `config.json` with `paseo daemon reload`, applies immediately and disconnects other active remote sessions that do not have a saved sign-in.
- **Rate limiting**: The host allows 3 failed attempts without delay, then applies exponential backoff from 500 ms up to 5 seconds, with a cap of 2 concurrent verifications and 16 queued attempts.
- **Local route bypass**: Local CLI commands and Paseo Desktop connect over the host's user-private IPC socket (`ownerEndpoint`, mode `0600` on Unix or a random user-scoped named pipe on Windows) and sign in as Owner without the host password.
- **Separate from access control**: Turning access control on or off never sets or removes the host password. An earlier Nightly turned access control on when you set a password; a host that ran it keeps access control on until you turn it off.
- **Route confidentiality**: Relay connections send the host password inside the [end-to-end encrypted relay channel](/docs/security/relay-encryption), so the relay never sees it. Direct HTTP and WebSocket connections do not encrypt traffic on their own, so terminate TLS at a reverse proxy or VPN on untrusted networks.
- **Exempt paths**: `GET /api/health`, CORS `OPTIONS` preflights, and static [self-hosted web UI](/docs/server/web-ui) assets load without the host password so health checks and the sign-in screen work. All API and WebSocket agent endpoints require sign-in.

## Access control

Turn access control on or off in the app under **Settings → Devices → Access control**, or with the [`paseo access`](/docs/reference/cli#paseo-access) commands. Check the current state:

```bash
paseo access status
```

| Command                              | Effect                                                                                                                    |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `paseo access enable`                | Every direct and relay device needs a saved sign-in, an invite, or the host password.                                     |
| `paseo access disable`               | Direct connections require no sign-in. Relay connections still need an invite once invite-only relay is on.               |
| `paseo access require-relay-invites` | Relay connections need a saved sign-in or an invite. Direct and Tailscale routes stay as they are. This cannot be undone. |

`enable` also turns on invite-only relay, so a later `disable` leaves direct connections requiring no sign-in while keeping the relay invite-only.

While a host password is set, every remote device still needs the host password, a saved sign-in, or an invite, whatever access control is set to. A device that signs in with the host password is an Owner and can turn access control on or off.

Turning either requirement on disconnects open sessions that do not meet it. If the daemon is stopped, `paseo access` reads and updates `paseo.db` directly, and the change applies on the next start.

Downgrading to Stable `v0.22.4` keeps a host password enforced, while access control and invite-only relay do not exist in `v0.22.4` so a host without a password accepts connections without an invite while `v0.22.4` runs; nothing is lost on disk and your settings return when you upgrade again.

## Invites {#pairing-invitations}

Create a single-use invite to connect another one of your own devices or invite a teammate.

Invite a new account (defaults to the `collaborator` role and a 24-hour expiration):

```bash
paseo access invite --account "Alex" --role collaborator --expires 2h
```

Grant Owner authority to a new account:

```bash
paseo access invite --account "Ops" --role owner --expires 1h
```

Connect another device to an existing account without creating a separate account (keeps the account's existing permissions):

```bash
paseo access invite --add-device acc_... --expires 30m
```

### How invite redemption works {#how-invitation-redemption-works}

- **Single-use token**: Each invite generates a `paseo_inv_...` token displayed once. The host persists only its SHA-256 hash.
- **Expiration**: Default TTL is 24 hours, and the maximum TTL is 30 days.
- **Saved sign-in binding**: When a device opens an invite, it generates an Ed25519 keypair and signs a host challenge using the `paseo-device-auth/1` transcript prefix. Once redeemed, the host stores that public key as a saved sign-in (`cred_...`) and invalidates the invite token.
- **Shareable links**: `paseo access invite` prints ready-to-use app, relay, and direct CLI links when relay or a direct address is configured.

## Permissions

The host authorizes every account and service principal with explicit semantic permissions rather than protocol names. Permissions are additive allows: if an account lacks the required permission, the host denies the operation.

| Permission          | Scope of authority                                                         |
| ------------------- | -------------------------------------------------------------------------- |
| `daemon.read`       | Daemon status, diagnostics, configuration, provider and plugin information |
| `daemon.manage`     | Restart, updates, configuration edits, providers, skills, plugin changes   |
| `tunnel.manage`     | Relay, Hub, connected hosts, service tunnels, and public endpoints         |
| `access.manage`     | Invites, accounts, saved sign-ins, grants, and revocation                  |
| `workspace.read`    | Projects, workspaces, agents, timelines, files, diffs, and terminal output |
| `workspace.write`   | Prompts, agent control, files, terminals, git operations, and scripts      |
| `workspace.manage`  | Create, rename, archive, and remove projects and workspaces                |
| `automation.manage` | Schedules, heartbeats, and loops                                           |
| `hub.execute`       | Agent lifecycle, workspace titling, observation, and recovery for Hub      |

Agents and terminals share `workspace.write` because both execute arbitrary code inside the workspace. When callers route requests across [connected hosts](/docs/server/connected-hosts), the destination host intersects the caller's permissions with the host link's permission ceiling so routed calls never widen authority.

### Role presets

When creating an invite with `paseo access invite --role <role>`, the CLI expands one of two role presets into explicit permissions:

| Preset         | Included permissions                                                                                       | Excluded permissions                              |
| -------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `owner`        | All 9 permissions                                                                                          | None                                              |
| `collaborator` | `daemon.read`, `workspace.read`, `workspace.write`, `workspace.manage`, `automation.manage`, `hub.execute` | `daemon.manage`, `access.manage`, `tunnel.manage` |

Presets expand at creation time and are not stored as dynamic roles, so future permission additions never silently widen an existing account.

Plugin RPCs and subscriptions default to `daemon.manage` (Owner-only). Collaborators still see installed plugin UI through `daemon.read`, but RPC and subscription calls fail unless the plugin declares a permission they hold (see [Plugin RPC permissions](/docs/reference/plugins#add-plugin-specific-backend-behavior)).

External [MCP](/docs/mcp) server Bearer tokens are managed separately and use presets (`read`, `orchestrate`, `full`) tailored to MCP tools.

## Signing out and removing access {#revoking-access}

List all accounts (`acc_...`), signed-in devices (`cred_...`), and pending invites (`inv_...`):

```bash
paseo access ls
```

Sign out an individual device, revoke a pending invite, or remove an account by its ID:

```bash
paseo access revoke cred_...
paseo access revoke inv_...
paseo access revoke acc_...
```

Removing an account (`acc_...`) cascades automatically:

1. Marks the account as removed.
2. Removes every saved sign-in (`cred_...`) belonging to that account.
3. Invalidates every pending invite (`inv_...`) targeting that account.
4. Disconnects all active live sessions for that account immediately.

The built-in `owner` account cannot be removed.

Signing a device out removes its saved sign-in. It does not block the device. The next time it connects, it is treated like a device that never signed in. On a host with a host password, it is asked for the password, and an app that saved it signs in again by itself. On a host without one, it needs a new invite where access control or invite-only relay requires one, and connects as Owner on routes where no sign-in is required. To keep it out, the host has to ask it for something it does not have: change the host password if the device knows it, or turn access control on if the host has no password.

The app also removes its own saved sign-in when you remove a host while connected to it, or when an invite signs the app in again on a saved host. If that was your only Owner device, sign back in with the host password or create a new invite from the host machine.
