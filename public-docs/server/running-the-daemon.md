---
title: Running the daemon
description: Start, stop, reload, and supervise the Paseo daemon on a workstation or server.
nav: Running the daemon
order: 60
category: Server
---

# Running the daemon

The Paseo daemon runs on the machine where your repositories and coding agents live. Clients connect to it from Paseo Desktop, the mobile app, the browser UI, or the CLI.

On a personal computer, start the daemon in managed background mode so `config.json` controls its settings. On a server, VM, or container managed by systemd or [Docker](/docs/server/docker), run it in the foreground so the supervisor owns the process lifecycle and environment variables.

## Background mode and foreground mode

Paseo provides two launch commands that differ in process ownership and how environment variables apply.

| Mode       | Command                        | Process model                  | Daemon `PASEO_*` env overrides             |
| ---------- | ------------------------------ | ------------------------------ | ------------------------------------------ |
| Background | `paseo daemon start` (`start`) | Managed background supervisor  | Stripped so `config.json` is authoritative |
| Foreground | `paseo daemon run`             | Attached to calling supervisor | Applied as deployment overrides            |

### Managed background mode

Use `paseo daemon start` (or the shorthand `paseo start`) on workstations and long-lived hosts where Paseo manages its own background process:

```bash
paseo daemon start
```

Background mode strips inherited `PASEO_*` daemon setting overrides from the launch environment so `config.json` stays the single source of truth. Update [daemon configuration](/docs/configuration) with `paseo daemon config set` or by editing `$PASEO_HOME/config.json`.

### Foreground deployment mode

Use `paseo daemon run` when systemd, Docker, or another process supervisor owns the daemon:

```bash
PASEO_LISTEN=0.0.0.0:6767 \
PASEO_PASSWORD=change-me \
PASEO_WEB_UI_ENABLED=true \
paseo daemon run
```

Foreground mode keeps deployment environment variables active for the supervisor lifetime, including `PASEO_LISTEN`, `PORT`, `PASEO_PASSWORD`, `PASEO_RELAY_ENABLED`, `PASEO_WEB_UI_ENABLED`, `PASEO_HOSTNAMES`, and `PASEO_TRUSTED_PROXIES`. Worker restarts retain those launch overrides. To change an override, update the supervisor environment and restart the service.

## Managing the daemon lifecycle

Use the [`paseo daemon`](/docs/reference/cli#paseo-daemon) commands to inspect, stop, restart, and reload a daemon.

### Check status

Inspect the running daemon, its PID, listen address, and provider status:

```bash
paseo daemon status
```

To inspect a remote daemon over SSH or TCP, pass `--host` before the subcommand:

```bash
paseo --host ssh://user@server daemon status
```

### Stop the daemon

Stop the running daemon gracefully:

```bash
paseo daemon stop
```

Available flags:

- `--keep-terminals`: Leave workspace terminals running so the next daemon started for the same home reattaches to them.
- `--force`: Force-kill a local daemon process if graceful shutdown fails. Requires a local home and cannot be combined with `--keep-terminals`.
- `--timeout <seconds>`: Graceful exit deadline (default: `15`).

### Restart the daemon

Restart the daemon worker while retaining its supervisor process and launch environment:

```bash
paseo daemon restart
```

Running terminals survive a restart by default. Pass `--kill-terminals` to close every terminal during the restart:

```bash
paseo daemon restart --kill-terminals
```

### Reload configuration without restarting

Apply changes from `config.json` without restarting the daemon or dropping agent sessions:

```bash
paseo daemon reload
```

The daemon applies live changes for runtime-safe settings such as `daemon.auth.password`, `daemon.tools`, and `agents.metadataGeneration`. Active connections stay open for most live changes; setting or replacing `daemon.auth.password` disconnects other remote sessions, while removing the password leaves existing sessions connected. The configuration reference lists all [reloadable vs restart-required settings](/docs/reference/configuration#reloadable-settings).

If a changed key requires a restart (such as `daemon.listen`) or is locked by a launch environment override from `paseo daemon run`, the command reports the affected paths and prints the restart command.

## Running under systemd

On Linux servers, run Paseo under systemd with `paseo daemon run` so systemd handles restarts and logging:

```ini
[Unit]
Description=Paseo Daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=dev
WorkingDirectory=/home/dev
Environment=PASEO_HOME=/home/dev/.paseo
Environment=PASEO_LISTEN=127.0.0.1:6767
ExecStart=/usr/local/bin/paseo daemon run
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
```

Enable and start the service:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now paseo
```

Keep `PASEO_LISTEN` on `127.0.0.1:6767` unless you need direct network access. If you bind beyond localhost, protect the daemon with a [daemon password](/docs/server/access-and-permissions#daemon-password) or device-based [access & permissions](/docs/server/access-and-permissions), and configure [remote access](/docs/server/remote-access) over SSH, Tailscale, or the Paseo relay.

## State directory and logs

By default, the daemon stores all state in `~/.paseo`. Override this directory with `PASEO_HOME` or `--home <path>` to run separate isolated daemons on the same machine.

| Path                  | Purpose                                                                      |
| --------------------- | ---------------------------------------------------------------------------- |
| `config.json`         | Persistent daemon configuration                                              |
| `paseo.db`            | SQLite database for workspaces, agent state, access accounts, and MCP tokens |
| `daemon.log`          | Daemon runtime log file                                                      |
| `daemon-keypair.json` | Persistent X25519 keypair for relay encryption (mode `0600`)                 |
| `hosts.json`          | Saved connected host registrations and credentials (mode `0600`)             |
| `worktrees/`          | Paseo-managed git worktrees                                                  |

Treat `$PASEO_HOME` as sensitive local state and keep private key and credential files out of backups and support bundles.

There is no `paseo daemon logs` command. Read `$PASEO_HOME/daemon.log` directly:

```bash
tail -f ~/.paseo/daemon.log
```
