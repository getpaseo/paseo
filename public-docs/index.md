---
title: What is Paseo
description: An open source agentic development environment for running coding agents across parallel workspaces from desktop, mobile, web, and CLI.
nav: What is Paseo
order: 1
---

# What is Paseo

Paseo is an open source agentic development environment that runs coding agents directly on your own machines.

Your code, credentials, and agent runtimes stay on your laptop or servers while desktop, mobile, web, and CLI clients connect from anywhere. Pick a desktop, mobile, server, or container setup in [Installation](/docs/installation).

## What Paseo does

**Parallel workspaces and git worktrees.** Give independent tasks their own [workspaces](/docs/workspaces) and isolated [git worktrees](/docs/worktrees) so multiple agents edit code at the same time without file conflicts. Compare competing approaches side by side, automate per-worktree setup and dev-server ports, and clean up resources automatically on archive.

**Your own coding agents and credentials.** Paseo wraps the coding agents you already install and sign in to, such as Claude Code, Codex, and OpenCode, alongside dozens of other native and ACP [providers](/docs/providers). Sessions keep your existing subscriptions, API keys, configuration, skills, and MCP servers, and you can dictate prompts locally or through the cloud with [voice](/docs/voice).

**One workspace from prompt to test.** Keep agent sessions, a file editor, diffs, pull request context, terminals, and the built-in [desktop browser](/docs/browser) together in split panes. Run your app, inspect the live page, comment on diffs, and ask an agent for changes without switching tools.

**Built for automation and extension.** Automate workspaces and sessions from any shell with the [CLI](/docs/cli), delegate work across providers with [orchestration](/docs/orchestration), or run recurring jobs with [schedules](/docs/schedules). Connect outside tools through the built-in [MCP server](/docs/mcp), script custom workflows with the [TypeScript SDK](/docs/sdk), extend the app and server with [plugins](/docs/plugins), or trigger runs from GitHub, Linear, Slack, and Discord with [Paseo Hub](/docs/hub).

**Open source and private by default.** Paseo is licensed under Apache-2.0, collects no telemetry, includes no tracking, and requires no Paseo account. Every connection model and trust boundary is documented in the [security overview](/docs/security).

## Client and server

Paseo uses a client-server architecture.

The **server** (the Paseo daemon) runs wherever your code lives, such as your laptop, a remote dev box, or a [Docker](/docs/server/docker) host. It owns your workspaces, agent sessions, terminals, and workspace scripts, so running work continues after you close a client or switch devices.

**Paseo Desktop** bundles both the local server and the desktop client into a single plug-and-play app, starting and managing the daemon automatically so you do not need to run a server yourself.

Any **client** can connect to one or more servers at the same time:

- **Desktop app**: runs its bundled local server and connects to remote servers as well.
- **Mobile app**: native iOS and Android client for continuing work from a phone or tablet.
- **Web app**: runs in a browser, either hosted or served from your server as a [self-hosted web UI](/docs/server/web-ui).
- **[CLI](/docs/cli)** (`paseo`): controls servers, workspaces, and agent sessions from any shell or script.

Clients connect locally on the same machine, directly over TCP, [SSH, or Tailscale](/docs/server/remote-access), or through the opt-in [end-to-end encrypted relay](/docs/security/relay-encryption).

## Core concepts

Four concepts organize work and extensions across Paseo:

- **Project**: a registered directory or git repository on a server.
- **Workspace**: one working directory inside a project, backed by either the project directory or a git worktree.
- **Agent session**: one conversation with a coding agent inside a workspace, sharing that workspace's directory with its terminals, files, diffs, and browser tabs.
- **Plugin**: an extension installed on the server that adds providers, lifecycle hooks, tools, themes, or UI surfaces across desktop, web, and mobile clients.

Several agent sessions can run side by side in the same workspace, such as one implementing a change while another reviews the diff. [Workspaces](/docs/workspaces) walks through isolation modes and parallel tasks, and [Plugin quickstart](/docs/plugins) covers building and installing plugins.
