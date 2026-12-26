---
title: Access & permissions
description: Control who can reach your Paseo daemon with access control, daemon passwords, Ed25519 device invitations, and semantic permissions.
nav: Access & permissions
order: 65
category: Server
---

# Access & permissions

Access control decides who can connect to your daemon. When it is on, a client needs a paired device key, a single-use invitation, or the daemon password. Use a password for a single-owner network or Docker deployment, and invitations when you share a daemon with teammates or want to revoke devices one at a time.

Access policy, accounts, device credentials, and pending invitations are stored in `$PASEO_HOME/paseo.db`. Local trust boundaries, `$PASEO_HOME` secret protection, and DNS rebinding checks are covered in the [Security overview](/docs/security).

## Daemon password

Set a shared password as a way to sign in as the owner. The app saves it and sends it on each connection, so the daemon keeps no saved sign-in for a device that gets in this way. Some devices may still have one, which a password change does not remove: those on an older Nightly app that does not keep the password, and those with their own device key that got in with the password while the daemon ran an earlier Nightly or set the daemon's first password over the network. A device that has the current password can sign in again after you revoke it, so to keep it out, change the password too. While one is set, network connections need to authenticate, including localhost TCP, browser sessions, explicit CLI `--host` connections, reverse proxies, and relay clients. The password is separate from [access control](#access-control): setting, changing, or removing it leaves access control and the relay invitation requirement as they are.

To set one:

```bash
paseo daemon set-password
```

On WebSocket connections, a daemon password is one of three accepted credentials alongside a valid pairing invitation or a known, non-revoked paired device. Device credentials and invitations still authenticate WebSocket sessions without the password even when a password is configured. On ordinary HTTP bearer endpoints from network clients, the daemon password is required because device credentials apply only to WebSocket sessions.

To remove the password:

```bash
paseo daemon set-password --remove
```

Removing the password disconnects every client that has no saved sign-in, including phones and computers that got in with the password. What they need to come back depends on [access control](#access-control). If it is on, they need an invitation. If it is off, they connect directly with nothing, so anyone who can reach the daemon that way can connect; over the relay they need an invitation once that is required. `set-password --remove` says who can connect once the password is gone. To keep a phone or another computer connected either way, connect it with [a pairing invitation](#pairing-invitations) before you remove the password. That gives the device a saved sign-in.

If an invitation will be needed afterwards, a client that signs in with the password alone and has no device key cannot remove the password: the daemon refuses. One that has a device key gets its own saved sign-in as it removes the password, and stays connected. If that key is already signed in to another account, the daemon refuses too.

In foreground deployments (`paseo daemon run` or Docker), you can also set `PASEO_PASSWORD` in the environment. When `PASEO_PASSWORD` controls the password, `paseo daemon set-password` refuses edits until you update or unset the environment variable and restart.

### Password behavior and limits

- **Storage**: Stored as a bcrypt hash (cost 12) under `daemon.auth.password` in `$PASEO_HOME/config.json`. Maximum length is 72 UTF-8 bytes.
- **Live updates**: Setting, replacing, or removing the password with `paseo daemon set-password`, or reloading `config.json` with `paseo daemon reload`, applies immediately and disconnects other active remote sessions, except devices with a saved sign-in.
- **Rate limiting**: The daemon allows 3 failed attempts without delay, then applies exponential backoff from 500 ms up to 5 seconds, with a cap of 2 concurrent verifications and 16 queued attempts.
- **Local owner IPC bypass**: Local CLI commands and Paseo Desktop connect over the daemon's user-private IPC socket (`ownerEndpoint`, mode `0600` on Unix or a random user-scoped named pipe on Windows) and authenticate as owner without entering the daemon password.
- **Separate from access control**: Turning access control on or off never sets or removes the password. An earlier Nightly turned access control on when you set a password; a daemon that ran it keeps access control on until you turn it off.
- **Transport confidentiality**: Relay clients transmit the password inside the [end-to-end encrypted relay channel](/docs/security/relay-encryption), so the relay never sees it. Direct HTTP and WebSocket connections do not encrypt traffic on their own, so terminate TLS at a reverse proxy or VPN on untrusted networks.
- **Exempt paths**: `GET /api/health`, CORS `OPTIONS` preflights, and static [self-hosted web UI](/docs/server/web-ui) assets load without the password so health checks and the login screen work. All API and WebSocket agent endpoints require authentication.

## Access control

Turn access control on or off in the app under **Settings → Devices → Access control**, or with the [`paseo access`](/docs/reference/cli#paseo-access) commands. Check the current state:

```bash
paseo access status
```

| Command                              | Effect                                                                                                                      |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `paseo access enable`                | Every network and relay client needs a paired device, an invitation, or the daemon password.                                |
| `paseo access disable`               | Direct network clients connect without pairing. Relay clients still need an invitation once that is required.               |
| `paseo access require-relay-invites` | Relay clients need a paired device or an invitation. Direct and Tailscale connections stay as they are. You cannot undo it. |

`enable` also requires invitations over the relay, so a later `disable` opens direct connections only.

While a daemon password is set, every network client still needs it or a saved sign-in, whatever these commands say, and the password also gets a client in where the table asks for an invitation. A client that signs in with the password is the owner, so it can turn access control on and off.

Turning either requirement on disconnects open sessions that do not meet it. If the daemon is stopped, `paseo access` reads and updates `paseo.db` directly, and the change applies on the next start.

## Pairing invitations

With access control on, issue a single-use invitation to enroll a teammate or another one of your own devices.

Invite a new account (defaults to the `collaborator` preset and a 24-hour expiration):

```bash
paseo access invite --account "Alex" --role collaborator --expires 2h
```

Grant full owner authority to a new account:

```bash
paseo access invite --account "Ops" --role owner --expires 1h
```

Add another device to an existing account without creating a separate account (keeps the account's existing permissions):

```bash
paseo access invite --add-device acc_... --expires 30m
```

### How invitation redemption works

- **Single-use token**: Each invitation generates a `paseo_inv_...` token displayed once. The daemon persists only its SHA-256 hash.
- **Expiration**: Default TTL is 24 hours, and the maximum TTL is 30 days.
- **Device key binding**: When a client redeems the invitation, it generates an Ed25519 keypair and signs a daemon challenge using the `paseo-device-auth/1` transcript prefix. Once redeemed, the daemon binds that public key as a durable device credential (`cred_...`) and invalidates the invitation token.
- **Shareable links**: `paseo access invite` prints ready-to-use app, relay, and direct CLI links when relay or a direct address is configured.

## Permissions

The daemon authorizes every account and service principal with explicit semantic permissions rather than protocol names. Permissions are additive allows: if a principal lacks the required permission, the daemon denies the operation.

| Permission          | Scope of authority                                                         |
| ------------------- | -------------------------------------------------------------------------- |
| `daemon.read`       | Daemon status, diagnostics, configuration, provider and plugin information |
| `daemon.manage`     | Restart, updates, configuration edits, providers, skills, plugin changes   |
| `tunnel.manage`     | Relay, Hub, connected hosts, service tunnels, and public endpoints         |
| `access.manage`     | Pairing invitations, accounts, device credentials, grants, and revocation  |
| `workspace.read`    | Projects, workspaces, agents, timelines, files, diffs, and terminal output |
| `workspace.write`   | Prompts, agent control, files, terminals, git operations, and scripts      |
| `workspace.manage`  | Create, rename, archive, and remove projects and workspaces                |
| `automation.manage` | Schedules, heartbeats, and loops                                           |
| `hub.execute`       | Agent lifecycle, workspace titling, observation, and recovery for Hub      |

Agents and terminals share `workspace.write` because both execute arbitrary code inside the workspace. When callers route requests across [connected hosts](/docs/server/connected-hosts), the destination daemon intersects the caller's permissions with the host link's credential ceiling so routed calls never widen authority.

### Role presets

When creating an invitation with `paseo access invite --role <role>`, the CLI expands one of two daemon access presets into explicit permissions:

| Preset         | Included permissions                                                                                       | Excluded permissions                              |
| -------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `owner`        | All 9 permissions                                                                                          | None                                              |
| `collaborator` | `daemon.read`, `workspace.read`, `workspace.write`, `workspace.manage`, `automation.manage`, `hub.execute` | `daemon.manage`, `access.manage`, `tunnel.manage` |

Presets expand at creation time and are not stored as dynamic roles, so future permission additions never silently widen an existing account.

External [MCP](/docs/mcp) server Bearer tokens are managed separately and use presets (`read`, `orchestrate`, `full`) tailored to MCP clients.

## Revoking access

List all accounts (`acc_...`), paired devices (`cred_...`), and pending invitations (`inv_...`):

```bash
paseo access ls
```

Revoke any account, individual device, or unused invitation by its ID:

```bash
paseo access revoke cred_...
paseo access revoke inv_...
paseo access revoke acc_...
```

Revoking an account (`acc_...`) cascades automatically:

1. Marks the account as revoked.
2. Revokes every device credential (`cred_...`) belonging to that account.
3. Invalidates every pending invitation (`inv_...`) targeting that account.
4. Evicts all active live sessions for that account immediately.

The built-in `owner` account cannot be revoked.

Revoking removes a device's saved sign-in. It does not block the device. The next time it connects, it is treated like a device that never signed in. On a host with a password, it is asked for the password, and an app that saved it signs in again by itself. On a host without one, it needs a new invitation where access control asks for one, and gets in as Owner where nothing is asked. To keep it out, the host has to ask it for something it does not have: change the host password if the device knows it, or turn access control on if the host has no password.

The app also revokes its own device credential when you remove a host while connected to it, or when an invitation or the daemon password signs the app in again on a saved host. If that was your only owner device, sign back in with the daemon password or issue yourself a new invitation from the daemon's machine.
