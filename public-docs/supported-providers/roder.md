---
title: Roder
description: Install and add Roder for Paseo.
nav: Roder
order: 33
category: Providers
---

# Roder

Paseo runs Roder through the Agent Client Protocol (`roder acp`) over stdio on your installed `roder` CLI. It requires [Roder 0.3.25](https://github.com/RoderAI/roder/releases/tag/roder/v0.3.25) or newer and uses your existing Roder credentials and durable thread store.

## Getting started

Add Roder from Settings in Paseo before you start an agent.

1. [Install Roder](https://github.com/RoderAI/roder#quick-start) on your daemon host.
2. Authenticate with a model provider, such as running `roder auth login codex`, or follow the [model providers guide](https://github.com/RoderAI/roder/blob/master/docs/model-providers.md).
3. In Paseo, open **Settings → Host → Providers**, select **+ Provider**, find **Roder**, and select **Add**.

If `roder` is outside your daemon PATH, use a [command override](/docs/custom-providers#custom-binary) and keep `acp` in the arguments.

## Models, permissions, and limits

- The model list comes from the providers registered in Roder, and your selection persists per thread.
- Permission modes are `default`, `accept_all` (approves built-in coding tools while injected MCP calls still ask), and `bypass` (runs without an ACP permission request).
- Roder supports text and image prompts (PNG, JPEG, WebP, and GIF, depending on the selected model), streamed output, cancellation, stdio and streamable HTTP MCP servers (so Paseo tools can stay enabled), `session/list`, and restoring saved sessions across restarts. Keep Roder's data directory and the session working directory available to restore a session, and resupply matching MCP tool definitions.
- Paseo's system prompt is stored as persistent thread developer instructions alongside workspace `AGENTS.md`. Changing the system prompt requires a new session.
- Unsupported features include SSE MCP, MCP resources and prompts, session deletion, extra workspace roots, audio prompts, embedded resource content, and other Paseo metadata (`persist`, `providerOptions`, and `toolPolicy`).

See [Roder's ACP guide](https://github.com/RoderAI/roder/blob/master/docs/roder-acp.md) for protocol details.
