---
title: Security overview
description: Trust boundaries, local secret protection, DNS rebinding checks, desktop sandboxing, and credential isolation in Paseo.
nav: Security overview
order: 80
category: Security & Privacy
---

# Security overview

Paseo is a local-first client-server system. The daemon runs on your machine, manages your coding agents locally, and never requires an account or sends telemetry. Your code stays on your computer or server.

Remote sessions are protected by [relay encryption](/docs/security/relay-encryption), and client admission is governed by [access & permissions](/docs/server/access-and-permissions).

## Trust boundary

By default, the daemon listens on `127.0.0.1:6767` and runs as your OS user. Without authentication configured, any local process that can reach that socket can control the daemon. If you expose the daemon beyond localhost (such as binding `0.0.0.0`, publishing a Docker port, or adding a reverse proxy), configure a [daemon password](/docs/server/access-and-permissions#daemon-password) or [access control](/docs/server/access-and-permissions#access-control) and terminate TLS in front of direct connections.

Local CLI commands and Paseo Desktop reach the local daemon over a separate user-private IPC socket (`ownerEndpoint`): a mode `0600` Unix socket inside a `0700` user-owned runtime directory, or a random 128-bit Windows named pipe restricted to the current user, `Administrators`, and `SYSTEM`. Processes that can reach `ownerEndpoint` authenticate as owner without the daemon password. Keep `$PASEO_HOME` private and never forward this socket.

### Direct connections {#direct-connections}

When the relay is disabled, clients connect directly over localhost, a LAN, Tailscale or another VPN, SSH tunneling, or a TLS reverse proxy. Direct HTTP and WebSocket connections do not add a relay encryption layer, so terminate TLS or use an encrypted tunnel on untrusted networks and configure authentication before exposing the daemon beyond localhost. See [Remote access](/docs/server/remote-access) for setup steps for direct, Tailscale, SSH, and reverse-proxy connections.

### Daemon state protection

Connected clients act with the daemon user's filesystem access for regular files outside `$PASEO_HOME`. Inside `$PASEO_HOME`, the daemon file API enforces two tiers of protection after resolving `..` segments and symlinks (including symlinks from a workspace pointing into `$PASEO_HOME`):

- **Blocked for every client, including owners**: Reads, writes, directory listings, file watches, downloads, and path suggestions are always refused for `terminal-worker/`, `local-credential*`, `daemon-keypair.json*`, `client-keypair.json*`, `hub-relationship*`, `hub-credentials.json*`, and `hosts.json*` (including atomic temp files).
- **Scoped principals**: Clients without both `daemon.manage` and `access.manage` can access only six user-content folders inside `$PASEO_HOME`: `worktrees/` (or `worktrees.root` when placed inside `$PASEO_HOME`), `uploads/`, `paseo-attachments/`, `desktop-attachments/`, `plans/`, and `workspaces/`. Owners can still read non-secret daemon files such as `config.json` and `daemon.log`.

This guard applies to client file API requests. Coding agents and terminals execute directly as the daemon OS user and can read `$PASEO_HOME` unless isolated in a separate OS user, container, or VM.

### External change requests and HTML previews

- **Cross-repository change requests**: When Paseo checks out a pull request or merge request from a different repository, it skips `paseo.json` setup commands, automatic terminals, named scripts, and teardown until you explicitly run setup for that workspace.
- **Sandboxed HTML previews**: Rendering an `.html` file in the file pane loads it with an opaque origin and a strict Content Security Policy that blocks network requests, cookies, storage sharing, popups, and top-level navigation. Because browsers cannot block a sandboxed document from navigating itself, inspect untrusted HTML files in **Source** view, which executes nothing.

## DNS rebinding protection

CORS controls which browser origins can read responses, but it does not stop a malicious site from pointing its domain name at `127.0.0.1` (DNS rebinding).

The daemon validates the `Host` header on every HTTP request and every WebSocket upgrade against an allowlist (`daemon.hostnames` in `config.json`, or `PASEO_HOSTNAMES` in foreground deployments).

- **Default (`[]`)**: Accepts `localhost`, `*.localhost`, and any literal IPv4 or IPv6 address.
- **Custom domains**: Add exact hostnames or dot-prefixed entries such as `[".example.com"]` to allow `example.com` and any subdomain alongside the defaults.
- **Unrestricted (`true`)**: Disables the allowlist entirely (not recommended).

Requests with unrecognized `Host` headers receive HTTP `403` (`403 Host not allowed`) and WebSocket upgrade rejections with status `403`.

## Linux desktop sandbox

On Linux, the desktop wrapper script (`launcher.sh`) checks Chromium sandbox availability at every launch in this order:

1. **User namespaces**: Keeps the Chromium sandbox enabled when unprivileged user namespaces work.
2. **SUID sandbox helper**: Falls back to a root-owned SUID `chrome-sandbox` binary when configured by the `.deb` or `.rpm` installer.
3. **`--no-sandbox` fallback**: Launches with Chromium sandboxing disabled when neither mechanism is available (common on AppImage and extracted tar archives).

Install the `.deb` or `.rpm` package if your environment requires Chromium process isolation. Passing `--no-sandbox` disables sandboxing explicitly. Check the active sandbox mode and reason under **Settings → About → App diagnostic** or inspect the desktop log using the [troubleshooting guide](/docs/troubleshooting).

## Agent credentials

Paseo wraps local agent [providers](/docs/providers) such as Claude Code, Codex, and OpenCode in the daemon user's context, but it does not manage their authentication.

- Paseo never extracts, stores, or transmits provider API keys or OAuth tokens.
- Each provider reads its own credentials (for example `~/.claude/`, `~/.codex/`, or provider environment variables).
- Launched agents inherit the OS user's permissions and can read any files or environment variables available to that user. Use a dedicated OS user, Docker container, or VM when you need a stricter filesystem boundary.
- For git forges, Paseo talks only to known cloud forges or self-hosted endpoints that the forge CLI is already authenticated against.

## Mobile push notifications

Mobile push notifications go directly from your daemon to Expo (`exp.host`), which forwards them through Apple APNs or Google FCM. They do not travel over the end-to-end encrypted [relay](/docs/security/relay-encryption).

By default, these push payloads include short previews such as permission tool details, terminal names and paths, plugin notification text, and, when enabled, assistant message snippets. Desktop and web notifications stay local over the end-to-end encrypted WebSocket, and F-Droid builds exclude push services.

To keep preview text and paths off push servers for **every device**, run `paseo daemon config set daemon.notifications.forceHidePreviews true` on the host. This also covers older apps. Set it to `false` to restore each device’s preference.

To hide previews on **one device**, enable **Settings → Notifications → Hide notification previews** in the mobile app. The app warns you if a connected daemon is too old to honor this setting.

Both options remove previews and paths before the daemon sends a push. Expo still receives the device token, a generic alert, and routing identifiers, including `pluginId` and the target `open` identifier for plugin notifications.

## Docker and Hub

### Docker isolation boundary

The official [Docker](/docs/server/docker) image runs the daemon and launched agents as the non-root `paseo` user (uid/gid `1000:1000`). The container is the isolation boundary: agents can access every repository mounted into `/workspace` and every credential or configuration file inside `/home/paseo`, so configure authentication and TLS before exposing container ports beyond localhost.

### Hub credential boundary

Paseo Hub separates CLI login from daemon enrollment into two independent identities under `$PASEO_HOME`:

- **CLI login (`hub-credentials.json`)**: Organization-scoped bearer credential created by `paseo hub login [origin]` and locked to that exact origin over HTTPS (cleartext HTTP is allowed only on loopback).
- **Daemon enrollment (`hub-relationship.json`)**: Independent long-lived relationship credential obtained by exchanging a short-lived enrollment token during `paseo hub connect [origin]`.

Logging out of the CLI does not silently remove daemon enrollment unless you explicitly pass `--disconnect-daemon`. Enrolling a daemon does not grant execution authority automatically: `hub.execute` is opt-in and can be revoked from the machine at any time with `paseo hub permissions revoke hub.execute`. GitHub, Slack, and Discord integration tokens remain on Hub and are never copied to the daemon. [Hub security](/docs/hub/security) covers untrusted trigger input, allowlists, and provider-native sandbox controls.

## Reporting vulnerabilities

If you discover a security vulnerability in Paseo, report it privately by emailing `hello@moboudra.com`. Do not open a public GitHub issue.
