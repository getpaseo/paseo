---
title: Related projects
description: Community-built plugins, integrations, and hosting setups for Paseo.
nav: Related projects
order: 91
category: Community
---

# Related projects

Community-built plugins, editor integrations, and hosting setups that extend Paseo.

## Plugins

Browse reviewed community plugins in the [plugin registry](/plugins). To build and publish your own, see [Plugins](/docs/plugins).

Plugins run unsandboxed with full local access. Review a plugin's listing and source code before installing it.

| Plugin | What it does |
| --- | --- |
| [SideDeck](https://github.com/littilesix/paseo-side-deck) | Turns Markdown-superset `.panel` files into live, session-aware control decks in the Explorer sidebar: buttons, native model and session pickers, embedded chat, metrics, shell actions and presets. |

## Tools and integrations

| Project                                                                                      | What it does                                                                                                                         |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| [Paseo for VS Code](https://marketplace.visualstudio.com/items?itemName=hinnes.paseo-vscode) | Opens the matching Paseo project or worktree in VS Code and adds agent chat, file mentions, and editor links.                        |
| [VS Code Web plugin](https://github.com/itsjustanks/paseo-plugin-vscode-web)                 | Opens a live Paseo worktree in `vscode.dev` through a VS Code tunnel, including workspaces on headless hosts.                        |
| [Paseo Icon](https://github.com/gpambrozio/paseo-menubar)                                    | Shows workspace status across Paseo hosts in the macOS menu bar and opens a workspace with one click.                                |
| [Paseo Cross-Daemon Comms](https://github.com/xpufx/paseo-cross-daemon-comms)                | Lets agents communicate with agents on another Paseo daemon through an MCP server.                                                   |
| [Paseo Antigravity ACP](https://github.com/tiezbro/paseo-agy-acp)                            | Connects Google Antigravity CLI to Paseo through ACP, with Paseo-specific context, permissions, and concurrency handling.            |
| [Desvio](https://github.com/cleiter/desvio)                                                  | Rebuilds a personal fork from a set of branches, using an agent to resolve new conflicts and Git rerere to replay known resolutions. |

## Hosting and infrastructure

| Project                                                                     | What it does                                                                                                                                                             |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [Paseo Self-hosted](https://github.com/blockfeed/paseo-selfhosted)          | Packages the Paseo web UI and a local daemon as a Docker deployment.                                                                                                     |
| [Devbox Fleet](https://github.com/omrihaviv/devbox-fleet)                   | Provisions and maintains per-developer GCP devboxes with Paseo, coding agents, and Tailscale access.                                                                     |
| [Paseo Vercel Sandbox](https://github.com/vercel-labs/paseo-vercel-sandbox) | Creates persistent Vercel Sandboxes running a Paseo daemon with Codex, Claude Code, OpenCode, or Pi through Vercel AI Gateway. Pair each sandbox as a remote Paseo host. |
