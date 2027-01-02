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

The daemon applies live changes for runtime-safe settings such as `daemon.auth.password`, `daemon.tools`, and `agents.metadataGeneration`. Active connections stay open for most live changes; setting, replacing, or removing `daemon.auth.password` disconnects other remote sessions, except devices with a saved sign-in. The configuration reference lists all [reloadable vs restart-required settings](/docs/reference/configuration#reloadable-settings).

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

| Path                          | Purpose                                                                                                                                            |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `config.json`                 | Persistent daemon configuration                                                                                                                    |
| `paseo.db`                    | SQLite database for workspaces, agents, timelines, access accounts, device credentials, saved connected hosts, MCP tokens, and saved keys          |
| `server-id`                   | Stable daemon identifier (`srv_...`) used by paired clients and relay routing                                                                      |
| `daemon-keypair.json`         | Persistent X25519 keypair for relay encryption (mode `0600`)                                                                                       |
| `daemon-signing-keypair.json` | Persistent Ed25519 keypair that identifies the daemon to other Paseo hosts (mode `0600`)                                                           |
| `hosts.json`                  | Connected hosts and credentials saved before version 0.24. The daemon copies them into `paseo.db` once and leaves the file unchanged (mode `0600`) |
| `hub-relationship.json`       | Paseo Hub enrollment and credentials, if connected to Hub (mode `0600`)                                                                            |
| `providers/`                  | Managed provider folders such as isolated Claude Code or Codex config directories (mode `0700`)                                                    |
| `projects/`                   | Registered project definitions and workspace labels                                                                                                |
| `schedules/`                  | Saved daemon schedules                                                                                                                             |
| `plugin-settings/`            | Plugin settings files                                                                                                                              |
| `plugin-data/`                | Plugin state and data directories                                                                                                                  |
| `worktrees/`                  | Paseo-managed git worktrees                                                                                                                        |
| `daemon.log`                  | Daemon runtime log file                                                                                                                            |

User content that clients read back, such as `uploads/`, `plans/`, and managed projectless `workspaces/`, also lives under `$PASEO_HOME`.

Treat `$PASEO_HOME` as sensitive local state and keep private key and credential files out of backups and support bundles.

There is no `paseo daemon logs` command. Read `$PASEO_HOME/daemon.log` directly:

```bash
tail -f ~/.paseo/daemon.log
```

## Moving the daemon to a new machine

Copy `$PASEO_HOME` (default `~/.paseo`) from the old machine to move your daemon configuration, agent history, paired devices, and managed provider folders to a new machine such as a Mac Mini or home server.

### What transfers and what needs setup

- **Transfers with `$PASEO_HOME`:** `config.json`, `paseo.db` (workspaces, agent timelines, access accounts, saved device sign-ins, connected hosts, MCP tokens, and provider secrets saved in Settings), `projects/`, `schedules/`, `plugin-settings/`, `plugin-data/`, `uploads/`, `plans/`, `workspaces/`, `hosts.json` (if present), and `providers/`.
- **Daemon identity (`server-id`, `daemon-keypair.json`, `daemon-signing-keypair.json`, `hub-relationship.json`):** Copying these files keeps the same host identity so relay-paired devices and Paseo Hub reconnect without re-pairing. Do not run both machines with the same identity at the same time, because each new relay connection replaces the previous one. To keep both machines active as separate hosts, delete `server-id`, `daemon-keypair.json`, `daemon-signing-keypair.json`, and `hub-relationship.json` on the new machine before starting it, disable or remove any copied schedules under `schedules/` you do not want running twice, and pair devices to it as a new host.
- **Repository paths and git worktrees:** `projects/projects.json`, `paseo.db`, and `worktrees/` (or a custom `worktrees.root`) record absolute local paths. Linked worktrees point both ways between `<repo>/.git/worktrees/<name>` and the worktree checkout path, so a fresh `git clone` or a changed username or `$PASEO_HOME` path breaks existing links. To keep existing worktrees working, keep the exact same source repository paths (copying their `.git` directories) and the same worktree root path (`$PASEO_HOME/worktrees/` or `worktrees.root`). If you clone fresh or change paths, commit and push every branch, back up any stashes, detached commits, or uncommitted and untracked files, skip `worktrees/` during the copy, and recreate worktrees on the new machine.
- **Provider CLIs, sessions, and credentials outside `$PASEO_HOME`:** Install your coding agent CLIs and `gh` on the new machine. Credentials and session stores outside `$PASEO_HOME` do not transfer, including `~/.claude`, `~/.codex`, SSH keys, `gh` authentication, and macOS Keychain logins. Copying `paseo.db` preserves your readable Paseo chat history, while resuming an existing Claude or Codex chat also requires its CLI session files from `~/.claude`, `~/.codex`, or your custom config folder (managed folders under `$PASEO_HOME/providers/` transfer with `$PASEO_HOME`). On macOS, Claude Code OAuth logins live in the Keychain (including logins for managed Claude folders) and require signing in again. If your home directory path changed, replace any broken **Share instructions and skills** symlinks inside `$PASEO_HOME/providers/<id>/` so they point to your new `~/.claude` or `~/.codex` path. Managed Codex folders store their login in `auth.json` inside `~/.paseo/providers/<id>/` by default, and API keys saved in Paseo Settings live in `paseo.db`.
- **Direct network connections:** Relay-paired devices follow the migrated `server-id` automatically. Update any clients that connect directly over TCP, SSH, or Tailscale to point at the new machine.
- **Transient files to skip:** Do not copy `paseo.pid`, `run/`, `cache/`, `runtime/`, `terminal-worker/`, or `daemon.log`.

### Migration steps

Stop the old daemon before copying `$PASEO_HOME`. `paseo.db` runs in SQLite WAL mode, so stopping the daemon checkpoints pending writes cleanly and prevents corruption. If your daemon uses a non-default `--home` or `PASEO_HOME`, pass that same home path to every CLI command below.

1. If you plan to clone fresh on the new machine or use different paths, commit and push every branch and back up any stashes, detached commits, or uncommitted and untracked files from `$PASEO_HOME/worktrees/` (or your `worktrees.root`), and verify that work on the new machine before retiring the old one.
2. Stop Paseo on the old machine (`paseo daemon stop`, or stop any service supervisor). If you run Paseo Desktop, turn off **Keep daemon running after quit** in **Settings** before quitting, and confirm the daemon has stopped (for example, `paseo.pid` is gone or no Paseo daemon process is running) before copying.
3. Install Paseo (desktop app or `@getpaseo/cli`) and your coding agent CLIs on the new machine. To preserve existing worktrees, copy the full repositories (including `.git`) to the same absolute paths and keep the same `$PASEO_HOME` or `worktrees.root` path. Otherwise, clone your repositories fresh.
4. Copy `$PASEO_HOME` to the new machine over a private channel such as `rsync` over SSH, preserving file permissions (`0600` on key and credential files) and skipping `paseo.pid`, `run/`, `cache/`, `runtime/`, `terminal-worker/`, and `daemon.log`. Also skip `worktrees/` unless you copied the full source repositories (including `.git`) and kept both repository and worktree paths unchanged.
5. Start Paseo on the new machine: launch Paseo Desktop and confirm the host in **Settings**, run `paseo daemon start` and verify with `paseo daemon status`, or recreate your supervisor unit and `PASEO_*` launch overrides if you run `paseo daemon run`.
6. Leave the old daemon stopped so the two machines do not share one relay identity.
7. Re-authenticate any CLI whose credentials live outside `$PASEO_HOME` (such as `claude auth login`, `gh auth login`, or managed Claude Code instances using **Sign in from a terminal** in **Settings → your host → Providers**), add your projects again if your paths changed, and update direct TCP, SSH, or Tailscale host addresses on your clients.
