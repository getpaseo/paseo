---
title: Connectivity
description: Connect a Paseo client to your daemon through SSH, the relay, or Tailscale.
nav: Connectivity
order: 4
category: Getting started
---

# Connectivity

Your Paseo app connects to the daemon running on your computer or server. Paseo Desktop, the CLI and the Android app can tunnel through SSH. Mobile clients can also connect through the Paseo relay or directly with Tailscale.

This is client-to-daemon transport. If you are looking for the service that starts agents from GitHub, Slack, and Discord events, that is [Hub](/docs/hub).

- [SSH](#ssh)
- [Paseo relay](#paseo-relay)
- [Tailscale](#tailscale)

## SSH

SSH transport connects to an existing daemon. It does not install, start, or configure Paseo on the remote host. Paseo Desktop and the CLI use your local OpenSSH client; the Android app is its own SSH client, set up as described in [From the Android app](#from-the-android-app).

Before connecting:

1. Start the Paseo daemon on the remote host.
2. Confirm `ssh user@host` works with a key or SSH agent. Paseo uses non-interactive SSH and follows your OpenSSH config.

The CLI accepts an SSH URI as its host:

```bash
paseo --host ssh://user@host ls -a
```

The daemon is expected at `127.0.0.1:6767` on the remote host. The port in the SSH URL is the SSH server port:

```bash
paseo --host ssh://user@host:2222 ls -a
```

Set a different remote daemon port with `daemonPort`:

```bash
paseo --host 'ssh://user@host?daemonPort=7777' ls -a
```

Log in with one key and no other with `identityFile`, a path on the machine that runs `ssh`, absolute or under `~/`. Paseo passes `-o IdentitiesOnly=yes -i <file>`, so keys from your agent and SSH config are not offered. That keeps a key restricted to the daemon's port, such as the `authorized_keys` line under [From the Android app](#from-the-android-app), from meeting your ordinary logins:

```bash
paseo --host 'ssh://user@host?identityFile=~/.ssh/paseo_ed25519' ls -a
```

Saving such a host on a daemon needs a daemon that supports key files; an older one asks you to update it.

Put `--host` before the command. `paseo daemon status` observes the default local home; use `paseo --host ssh://user@host daemon status` to query a remote daemon. `paseo --host ssh://user@host run --cwd /path/on/remote ...` requires a working directory that exists on the remote host.

In Paseo Desktop, open **Settings → Add host → Remote SSH** and enter the same `ssh://` destination, including `:port`, `?daemonPort=` or `identityFile=` when you need them.

If the remote daemon has a password, enter it in **Daemon password**; it is stored with the host and sent on every connection, the same as a direct connection's password. SSH login itself stays key-based — Paseo never prompts for an SSH password.

### From the Android app

The Android app logs in with a key it creates for the device, and asks you to check a host's key the first time it connects to it.

1. Start the Paseo daemon on the remote host.
2. In Paseo, open **Settings → Add host → Remote SSH**.
3. Copy **This device's key** and add it to `~/.ssh/authorized_keys` for the SSH user on the host.
4. Enter the destination with its user name, as in `ssh://user@host`. The app has no OpenSSH config to supply one.
5. When the app shows the host key fingerprint, compare it with the host's own, such as the output of `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the host, then choose **Trust and connect**.

A tool that can already reach the host can replace these steps with a QR code or link. Scanning it, or pasting it under **Add host → Paste pairing link**, asks once and connects. The link is `https://app.paseo.sh/#ssh=` followed by the URL-encoded form of:

```text
ssh://user@host[:port]?daemonPort=<port>&hostKey=<host key>&password=<daemon password>&key=ssh-ed25519:<seed>
```

- `hostKey` is required: the host's public key as `type base64`, such as the first two fields of `/etc/ssh/ssh_host_ed25519_key.pub`. The app trusts it without asking.
- `password` is the daemon password, and optional.
- `key` is optional: a login key for this host only, an Ed25519 private key given as the base64url of its 32-byte seed (a JWK's `d`). Add its public key to `authorized_keys` limited to the daemon's port, so the key can do nothing else:

  ```text
  restrict,port-forwarding,permitopen="127.0.0.1:6767",command="/bin/false" ssh-ed25519 AAAA… paseo-phone
  ```

- URL-encode each value: host keys contain `+` and `/`.

A link with a password or key is a credential for the daemon. Show it on screen; don't save or send it.

The app logs in with the device key, or a link's login key. It does not ask for SSH passwords or one-time passwords, and has no SSH agent or jump hosts. The SSH server must allow TCP forwarding (`AllowTcpForwarding`, on by default). If a host's key changes, the app refuses to connect until you add the host again and replace the trusted key. The iOS app does not offer Remote SSH yet.

## Paseo relay

The relay works without Tailscale, port forwarding, or network configuration. Traffic is [end-to-end encrypted](/docs/security).

Relay is disabled until you enable it.

### Enable relay from Paseo Desktop

1. Open **Settings → your host → Devices → Relay**.
2. Select **Enable relay**.
3. Scan the QR code with Paseo on your phone, or copy the pairing link and paste it into the phone app.

### Enable relay from the CLI

Run:

```bash
paseo daemon pair
```

Confirm when prompted. Paseo prints a QR code and pairing link. Scan the QR code with Paseo on your phone, or choose **Paste pairing link** in the phone app.

## Tailscale

Install [Tailscale](https://tailscale.com/download) on the daemon machine and your phone. Sign in to the same tailnet on both devices.

1. On a device already connected to the host, open **Settings → your host → Devices**. You can also use the phone step during setup.
2. Turn on **Tailscale** and copy the address.
3. In Paseo on your phone, open **Settings → Add host → Direct connection**.
4. Enter the IP in **Host** and the number after it in **Port**. Leave **Use SSL** off, then select **Connect**.

If the host was already paired through the relay, Paseo adds the direct connection to the same host.

## Troubleshooting

- **SSH authentication failed:** Run `ssh user@host` in a terminal and fix the key, agent, host key, or `~/.ssh/config` entry there. Paseo does not prompt for SSH passwords.
- **SSH connects but Paseo is refused:** Run `paseo daemon status` on the remote host. SSH transport does not start the daemon.
- **SSH connects but Paseo reports "Password required":** The remote daemon is password-protected. Remove the SSH connection from the host and add it again, this time entering the daemon password in **Daemon password**.
- **Connection timed out:** Check that Tailscale is connected on both devices and that you used the daemon machine's Tailscale IP.
- **Connection refused:** Run `paseo daemon status` and confirm the daemon is running on the configured IP and port.
- **Config change has no effect:** Run `paseo reload`. Restart if the command reports a change to the main listen address.
