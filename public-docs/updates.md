---
title: Updates
description: How Paseo releases work, the difference between Stable and Nightly, and how to switch between them.
nav: Updates
order: 5
category: Getting started
---

# Updates

Paseo ships on two tracks: **Stable** and **Nightly**.

Stable is the default. A new Nightly is built on days when `main` changes, so you can try those changes before they reach Stable.

## Version numbers

Paseo follows [Semantic Versioning](https://semver.org).

A stable release looks like this:

```
v0.21.3
```

A Nightly carries the next stable patch, its build date in UTC and a build number for that day:

```
0.21.4-nightly.20261214.1
```

A Nightly sorts after the Stable it follows (`0.21.3`) and before the next one (`0.21.4`).

## Stable

Stable is the default. Stable desktop releases roll out gradually over **18 hours**: a small group of installs gets the release first, then everyone else over the following hours. If something unexpected slips through, it doesn't hit everyone at once.

After the desktop app updates, it waits **24 hours** before it takes the next regular release, so frequent releases don't mean frequent restarts. Urgent fixes skip the wait. Clicking **Check** in the app skips both the rollout and the wait and installs immediately.

Stable releases are what most users should run.

## Nightly

A new Nightly is published each night when `main` has changed. Things may break. Choose Stable if you rely on Paseo for everyday work.

| Platform | How to get Nightly                                                                                                                                                                                        |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Desktop  | Open **Settings → About**, select **Nightly** under **Release channel**, and confirm.                                                                                                                     |
| CLI      | Run `npm install -g @getpaseo/cli@nightly`. Plain `npm install -g @getpaseo/cli` stays on Stable.                                                                                                         |
| Android  | Download the Nightly APK from the [download page](https://paseo.sh/download?channel=nightly). It installs side-by-side as **Paseo Nightly** (`sh.paseo.nightly`) alongside Stable **Paseo** (`sh.paseo`). |
| iOS      | Join the [Paseo Beta TestFlight group](https://testflight.apple.com/join/Y5HpSQjJ). TestFlight builds replace App Store Paseo in place.                                                                   |

You can also download the newest Nightly for each platform from the [download page](https://paseo.sh/download?channel=nightly).

In TestFlight, iOS Nightlies appear under version `0.999.0` with a daily build number (such as `2026121501`). Open **Settings → About** in the app or check **What to Test** in TestFlight to see the exact Nightly version.

Choosing Nightly changes where updates come from, not how they install. Your **Automatic updates** setting still applies:

| Setting | What happens when a Nightly is published                                 |
| ------- | ------------------------------------------------------------------------ |
| Auto    | The app downloads it in the background and installs it when you restart. |
| Notify  | The app tells you it is available and downloads it only when you choose. |
| Off     | Nothing happens until you click **Check**.                               |

Nightlies skip the staged rollout and the 24-hour wait that Stable uses. With **Auto**, you can get a new build on any day `main` changes.

When you update the daemon from the app, a Nightly CLI stays on `nightly` and a Stable CLI stays on `latest`.

### Going back to Stable

On desktop, select **Stable** under **Release channel**. No more Nightlies arrive. Updates never install an older version, so the Nightly you have stays installed until a newer Stable ships. To get Stable right away, install it from the [download page](https://paseo.sh/download).

For the CLI, run `npm install -g @getpaseo/cli@latest`. npm installs Stable even when it is older than your Nightly.

On Android, **Paseo Nightly** installs separately from Stable **Paseo**, so you can keep using Stable or uninstall Paseo Nightly at any time.

On iOS, install **Paseo** from the App Store to replace the TestFlight build with Stable right away.

### Coming from Beta

Nightly replaces the Beta channel for desktop, the CLI, and iOS.

- **Desktop:** a Beta setting now reads as Stable. Select **Nightly** to keep getting early builds.
- **CLI:** the `beta` tag on npm no longer moves. Reinstall with `@latest` or `@nightly`.
- **iOS:** the existing **Paseo Beta** TestFlight group now receives Nightly builds automatically alongside Stable releases. You do not need a new invite link.

## App stores

Desktop releases and the CLI are usually available first. App Store and Play Store releases can lag behind because they go through review.

The App Store and Play Store listings carry stable builds only. The [Paseo Beta TestFlight group](https://testflight.apple.com/join/Y5HpSQjJ) receives both Nightly builds and stable releases.

## What to do if something breaks

Report it with **Settings → About → Report an issue**, or **Help → Create GitHub issue** in the sidebar. The report is filled in with the version you are running, including the Nightly build.

To stop getting Nightlies, [go back to Stable](#going-back-to-stable).
