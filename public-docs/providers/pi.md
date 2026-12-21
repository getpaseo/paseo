---
title: Pi
description: Install Pi and run it in Paseo.
nav: Pi
order: 131
category: Features
---

# Pi

Paseo runs Pi through your installed `pi` CLI. It uses your existing credentials and settings.

## Getting started

Pi is built into Paseo and enabled by default.

1. Install [Pi](https://pi.dev) on your daemon host.
2. Connect Pi to a model provider, and make sure that `pi` runs in a terminal.
3. In Paseo, choose **Pi** when you start an agent.

Pi appears in Paseo when the daemon can launch `pi`. If `pi` is outside your daemon PATH, use a [command override](/docs/providers/custom#custom-binary).

## Pi distributions and updates

Three programs can run as `pi`, and Paseo works out which one it is launching:

| Distribution                           | How Paseo tells                                  | Releases it checks                       | Update runs             |
| -------------------------------------- | ------------------------------------------------ | ---------------------------------------- | ----------------------- |
| [Pi](https://pi.dev)                   | Anything that is not one of the two below        | pi.dev                                   | `pi update --self`      |
| [pi-rust](https://pi-rust.com/)        | A native executable that names `PI_RUST_VERSION` | GitHub releases of `yannelli/pi-rust`    | `pi update --self`      |
| [Pi-Bolt](https://pi-bolt.opensec.in/) | `--version` starts with `Pi-Bolt`                | GitHub releases of `opensec-git/Pi-Bolt` | `pi-bolt update --self` |

Where a package manager owns the install, Paseo runs that manager instead:

| Installed with              | Update runs                         |
| --------------------------- | ----------------------------------- |
| Homebrew (any distribution) | `brew upgrade <formula>`            |
| Pi-Bolt through npm or Bun  | `npm install -g` / `bun add -g`     |
| Pi-Bolt through Scoop       | `scoop update pi-bolt`              |
| Pi-Bolt through mise        | `mise upgrade --bump`               |
| pi-rust through Cargo       | `cargo install` from the Git branch |

For Homebrew, Paseo checks the formula's version, which can lag the release. The others are checked against the release, so an update can run before the package manager has it. A Cargo install compiles from source. Any other install method, such as a downloaded upstream binary, is left to the harness's own updater, which fails and prints what to do when it cannot replace itself.

To use a distribution that is not first on your PATH, such as Pi-Bolt, set a [command override](/docs/custom-providers#custom-binary).

**Update** in the provider's settings runs the updater once. **Update automatically**, off by default, makes the host check every six hours and run it when a newer release appears. It tries each release once. Turn the setting off and on to try again.

## Modes and sessions

- Pi has no permission modes, so Paseo shows no mode selector for a Pi agent.
- Paseo can import sessions that you started in a terminal. It reads them from `~/.pi/agent/sessions`, or from the session directory that you configured in Pi.

## Timeouts

Paseo waits 60 seconds for Pi to answer a control request, such as a request for the model list. If Pi needs longer on your host, raise `rpcTimeoutMs` in [Provider options](/docs/providers/custom#provider-options).

## See also

- [Oh My Pi](/docs/providers/omp), a separate provider with its own permission modes.
- [Pi-compatible forks](https://github.com/getpaseo/paseo/blob/main/docs/custom-providers.md#omp-profiles-and-pi-compatible-forks) on GitHub, for a provider that keeps Pi's RPC mode under another command.
