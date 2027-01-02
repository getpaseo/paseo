---
title: Installation
description: Install Paseo on desktop, mobile, headless servers, or Docker, and manage Stable and Nightly release channels.
nav: Installation
order: 2
---

# Installation

Choose the Paseo installation that matches how you run your development environment. Most users start with the desktop app, which bundles a local daemon. Headless servers and containers run the CLI or Docker image instead.

## Desktop app

Download the desktop app for macOS, Windows, or Linux from [paseo.sh/download](https://paseo.sh/download) or the [GitHub releases page](https://github.com/getpaseo/paseo/releases).

The desktop app bundles its own Paseo daemon and starts it automatically, so no separate daemon install is required. On first launch, a brief startup screen appears while the daemon initializes.

To connect a phone or another device to your desktop daemon, open **Settings → your host → Pair Device**, or configure direct TCP, SSH, Tailscale, or relay connections under [remote access](/docs/server/remote-access).

### Native desktop preview (GPUI)

Paseo also publishes an experimental native desktop app built with GPUI instead of Electron. Download it from the **Native Desktop (Experimental)** section at [paseo.sh/download#native](https://paseo.sh/download#native).

- **macOS:** Apple Silicon `.dmg` (requires macOS 15 or newer).
- **Linux:** x64 `.tar.gz` (requires Vulkan).

Native GPUI builds follow the Nightly schedule and update manually. Keep your existing Paseo desktop app or daemon running, because the native GPUI app connects to it instead of bundling a daemon.

## Mobile app

Install the native iOS or Android app from [paseo.sh/download](https://paseo.sh/download). Stable builds are distributed through the Apple App Store, Google Play, [F-Droid](https://f-droid.org/packages/sh.paseo/), and GitHub release APKs.

Because App Store, Google Play, and F-Droid builds go through store review or independent source builds, mobile releases can arrive after desktop and CLI releases.

F-Droid builds and signs its APK from source with F-Droid's own signing key. Uninstall any existing Google Play or GitHub APK install before switching to F-Droid, or vice versa, because Android does not update across different signing keys. Uninstalling removes Paseo's local host connections and saved sign-ins, so have a pairing link or your daemon credentials ready before switching.

The mobile app connects to any running Paseo daemon, whether on your laptop, a dev box, or a server. Pair it through **Settings → your host → Pair Device**, or enter your daemon address manually over Tailscale or another private network.

## Server and CLI

Use the npm package on headless machines, remote dev boxes, or any setup where you want the daemon and CLI without the desktop UI:

```bash
npm install -g @getpaseo/cli
paseo
```

Running `paseo` starts the daemon locally and asks whether to enable the end-to-end encrypted relay and print a pairing QR code. For background services and lifecycle commands, use [running the daemon](/docs/server/running-the-daemon). You can also expose the daemon over [remote access](/docs/server/remote-access) or serve the [self-hosted web UI](/docs/server/web-ui) directly from the daemon.

## Docker

Run the official container image on servers, dev boxes, NAS devices, or homelab hosts:

```bash
docker run -d --name paseo \
  -p 6767:6767 \
  -e PASEO_PASSWORD=change-me \
  -v "$PWD/paseo-home:/home/paseo" \
  -v "$PWD:/workspace" \
  ghcr.io/getpaseo/paseo:latest
```

Open `http://localhost:6767` in your browser.

The image runs the daemon and serves the bundled web UI. Because it does not bundle coding agent CLIs, extend the image with the agents you use following the Compose, reverse proxy, and agent examples in the [Docker guide](/docs/server/docker).

## Prerequisites

Paseo manages coding agents that you install yourself and does not ship an agent. Before starting sessions, install and authenticate at least one supported CLI from [Providers](/docs/providers) on the daemon host.

Install and authenticate the [GitHub CLI](https://cli.github.com/) (`gh`) on the daemon host if you want pull-request worktrees and GitHub-aware orchestration features.

## Updates and release channels

Paseo ships on two release channels: **Stable** (the default) and **Nightly**. Both follow [Semantic Versioning](https://semver.org). A Stable version looks like `v0.21.3`. A Nightly version uses the next stable patch number, the UTC build date, and a daily build counter, such as `0.21.4-nightly.20261214.1`.

Stable desktop releases roll out gradually over 18 hours so regressions do not reach every install at once. After updating, the desktop app waits 24 hours before taking the next regular release so frequent releases do not cause frequent restarts. Urgent fixes skip the wait, and clicking **Check** in **Settings → About** skips both the staged rollout and the wait to install immediately.

Nightly builds are published on days when `main` changes. Nightly builds skip both the staged rollout and the 24-hour wait, and things may break. Choose Stable if you rely on Paseo for everyday work.

| Platform | How to get Nightly                                                                                                                                                                                                                                                                                                      |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Desktop  | Open **Settings → About**, select **Nightly** under **Release channel**, and confirm.                                                                                                                                                                                                                                   |
| CLI      | Run `npm install -g @getpaseo/cli@nightly`. Plain `npm install -g @getpaseo/cli` stays on Stable.                                                                                                                                                                                                                       |
| Android  | Download the Nightly APK from [paseo.sh/download?channel=nightly](https://paseo.sh/download?channel=nightly). It installs side-by-side as **Paseo Nightly** (`sh.paseo.nightly`) alongside Stable **Paseo** (`sh.paseo`).                                                                                               |
| iOS      | Join the [Paseo Beta TestFlight group](https://testflight.apple.com/join/Y5HpSQjJ). TestFlight builds replace App Store Paseo in place and appear under version `0.999.0` with a daily build number (such as `2026121501`). Check **Settings → About** or **What to Test** in TestFlight for the exact Nightly version. |

The App Store, Google Play, and F-Droid carry Stable builds only. The TestFlight group receives both Nightly builds and Stable releases.

Your **Automatic updates** setting applies on both channels:

| Setting | What happens when a new build is published                                                      |
| ------- | ----------------------------------------------------------------------------------------------- |
| Auto    | The desktop app downloads the update in the background and installs it when you restart.        |
| Notify  | The desktop app notifies you that an update is available and downloads it only when you choose. |
| Off     | Nothing happens until you click **Check**.                                                      |

When you update a remote daemon from the app, a Nightly CLI updates from the `nightly` tag and a Stable CLI updates from `latest`.

If a build breaks, report it through **Settings → About → Report an issue** or **Help → Create GitHub issue** in the sidebar. Paseo fills in your running version, including the Nightly build identifier.

### Going back to Stable

- **Desktop:** Select **Stable** under **Release channel** in **Settings → About**. No more Nightly builds arrive. Automatic updates never downgrade, so the installed Nightly stays in place until a newer Stable ships. To switch immediately, install Stable from [paseo.sh/download](https://paseo.sh/download).
- **CLI:** Run `npm install -g @getpaseo/cli@latest`. npm installs Stable even when it is older than your Nightly build.
- **Android:** Keep using Stable **Paseo** or uninstall **Paseo Nightly** at any time, because the two apps install separately.
- **iOS:** Reinstall **Paseo** from the App Store to replace the TestFlight build with Stable immediately.
