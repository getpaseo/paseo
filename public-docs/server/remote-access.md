---
title: Remote access
description: Connect a Paseo client to your daemon through SSH, the Paseo relay, or Tailscale.
nav: Remote access
order: 62
category: Server
---

# Remote access

Paseo clients connect to the daemon running on your computer or server. Paseo Desktop and the CLI can tunnel through SSH, while mobile, desktop, and web clients can connect through the Paseo relay or directly over Tailscale.

For daemon-to-daemon links that run agents across machines, use [Connected hosts](/docs/server/connected-hosts). For event-driven agents triggered by GitHub, Slack, or Discord, use [Hub](/docs/hub).

| Transport                   | Best for                           | Open ports required | End-to-end encryption                                         |
| --------------------------- | ---------------------------------- | ------------------- | ------------------------------------------------------------- |
| [SSH](#ssh)                 | Desktop and CLI to Linux/macOS box | SSH port only       | SSH transport                                                 |
| [Paseo relay](#paseo-relay) | Phone and desktop from anywhere    | None (outbound)     | [End-to-end encrypted relay](/docs/security/relay-encryption) |
| [Tailscale](#tailscale)     | Direct LAN or tailnet access       | Tailnet only        | WireGuard via Tailscale                                       |

## SSH

SSH transport connects to an existing daemon through your local OpenSSH client. It does not install, start, or configure Paseo on the remote host.

Before connecting:

1. Start the Paseo daemon on the remote host.
2. Confirm `ssh user@host` succeeds with an SSH key or agent. Paseo runs non-interactive SSH and follows your OpenSSH configuration.

Pass an `ssh://` URI to `--host` in the CLI:

```bash
paseo --host ssh://user@host ls -a
```

Paseo expects the remote daemon at `127.0.0.1:6767`. The port in the SSH URL is the SSH server port:

```bash
paseo --host ssh://user@host:2222 ls -a
```

Set a non-default remote daemon port with `daemonPort`:

```bash
paseo --host 'ssh://user@host?daemonPort=7777' ls -a
```

Place `--host` before the subcommand. `paseo daemon status` inspects the local home, so run `paseo --host ssh://user@host daemon status` to inspect a remote daemon. Commands such as `paseo --host ssh://user@host run --cwd /path/on/remote ...` require a working directory that exists on the remote host.

In Paseo Desktop, open **Settings → Add host → Remote SSH** and enter the same `ssh://` destination, including `:port` or `?daemonPort=` when they differ from the defaults.

If the remote daemon has a password, enter it in **Daemon password**. Paseo saves it with the host profile and sends it on each connection, matching direct TCP connections. SSH authentication remains key-based, and Paseo never prompts for an SSH password.

## Paseo relay

The Paseo relay lets your phone and desktop reach a daemon behind NAT or a firewall without VPN configuration or port forwarding. The daemon opens an outbound connection through the [end-to-end encrypted relay](/docs/security/relay-encryption), so the relay cannot read or alter traffic.

Relay is disabled on new installations until you enable it.

### Enable relay from Paseo Desktop

1. Open **Settings → your host → Devices → Relay**.
2. Select **Enable relay**.
3. Scan the QR code with Paseo on your phone, or copy the pairing link and paste it into the phone app.

### Enable relay from the CLI

Enable relay and print the pairing QR code and link:

```bash
paseo daemon pair --relay
```

Once relay is enabled, run `paseo daemon pair` at any time to print the QR code and pairing link again. Scan the QR code with Paseo on your phone, or select **Paste pairing link** in the phone app.

Treat the pairing link and QR code like a secret. To require additional authentication beyond possession of the pairing link, configure a [daemon password](/docs/server/access-and-permissions#daemon-password) or enable [access control](/docs/server/access-and-permissions#access-control).

## Tailscale

Install [Tailscale](https://tailscale.com/download) on the daemon machine and your phone, and sign in to the same tailnet on both devices.

1. On a device already connected to the host, open **Settings → your host → Devices**.
2. Turn on **Tailscale** and copy the address.
3. In Paseo on your phone, open **Settings → Add host → Direct connection**.
4. Enter the IP address in **Host** and the port number in **Port**. Leave **Use SSL** off, then select **Connect**.

If the host is already paired through the relay, Paseo adds the direct Tailscale connection to the same host profile.

> **iOS file downloads require HTTPS.** Direct Tailscale connections with **Use SSL** off use plain `http://`, and iOS blocks those file downloads with App Transport Security error `NSURLErrorDomain Code=-1022` (Android allows cleartext HTTP). To download files on iOS or open Paseo in a browser over HTTPS on your tailnet, keep the daemon on `127.0.0.1:6767` behind [Tailscale Serve](/docs/server/web-ui#tunnels) and connect to your `*.ts.net` hostname on port `443` with **Use SSL** on. Remove any plain HTTP direct connection from that host profile; otherwise Paseo picks whichever network connection has lower latency and may keep using `http://`.

To expose Paseo over HTTPS on a public domain or through another reverse proxy, configure the [self-hosted web UI](/docs/server/web-ui).

## Troubleshooting

- **SSH authentication failed**: Run `ssh user@host` in a terminal and fix the key, SSH agent, host key, or `~/.ssh/config` entry there. Paseo does not prompt for SSH passwords.
- **SSH connects, but Paseo is refused**: Run `paseo daemon status` on the remote host. SSH transport does not start the daemon automatically.
- **SSH connects, but Paseo reports "Password required"**: The remote daemon requires a password. Remove the SSH connection from the host and add it again with the password in **Daemon password**.
- **Connection timed out**: Confirm Tailscale is connected on both devices and that you entered the daemon machine's Tailscale IP address.
- **Connection refused**: Run `paseo daemon status` on the host and confirm the daemon is listening on the expected IP address and port.
- **Configuration change has no effect**: Run `paseo daemon reload`. If the command reports that a changed setting requires a restart (such as `daemon.listen`), run `paseo daemon restart`.
