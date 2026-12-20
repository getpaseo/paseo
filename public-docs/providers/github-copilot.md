---
title: GitHub Copilot
description: Install the GitHub Copilot CLI and run it in Paseo.
nav: GitHub Copilot
order: 125
category: Features
---

# GitHub Copilot

Paseo runs GitHub Copilot through the official Agent Client Protocol (`copilot --acp`) on your installed `copilot` CLI. It uses your local CLI and existing GitHub sign-in.

## Getting started

GitHub Copilot is built into Paseo and enabled by default.

1. Install the [GitHub Copilot CLI](https://github.com/features/copilot/cli/) on your daemon host.
2. Run `copilot` in a terminal and sign in to GitHub.
3. In Paseo, choose **Copilot** when you start an agent.

If `copilot` is outside your daemon PATH, use a [command override](/docs/providers/custom#custom-binary) and keep `--acp` in the arguments.

## Usage reports

When host usage reporting is enabled, Paseo can read the Copilot CLI login from the macOS Keychain,
GitHub CLI login, or a supported GitHub token environment variable to show account quotas. Refresh
reports with `paseo usage ls --refresh`; this reports account quota, not per-session token history.

## Modes

**Agent** is the default mode.

| Mode      | Effect                                                             |
| --------- | ------------------------------------------------------------------ |
| Agent     | The default mode for conversational work.                          |
| Plan      | Copilot creates and runs multi-step plans.                         |
| Allow All | Copilot approves every tool, path, and URL request without asking. |
