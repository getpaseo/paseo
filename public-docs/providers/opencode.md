---
title: OpenCode
description: Install OpenCode and run it in Paseo.
nav: OpenCode
order: 130
category: Features
---

# OpenCode

Paseo runs OpenCode through your installed `opencode` CLI. It uses your existing credentials and configuration.

## Getting started

OpenCode is built into Paseo and enabled by default.

1. Install [OpenCode](https://opencode.ai/) on your daemon host:

   ```bash
   npm install -g opencode-ai
   ```

2. Connect OpenCode to a model provider, and make sure that `opencode` runs in a terminal.
3. In Paseo, choose **OpenCode** when you start an agent.

If you use OpenCode v2, install version 2.0.10 or later. Paseo rejects older v2 versions.

If `opencode` is outside your daemon PATH, use a [command override](/docs/providers/custom#custom-binary).

## Modes

Paseo shows OpenCode agents as modes.

| Mode  | Effect                                          |
| ----- | ----------------------------------------------- |
| Build | Allows edits and tool execution.                |
| Plan  | Read-only planning. OpenCode avoids file edits. |

Custom agents you define in OpenCode appear in the same list: OpenCode v1 includes non-hidden `primary` and `all` agents, and OpenCode v2 includes non-hidden agents whose `mode` is not `subagent`. To pair a global custom mode with role instructions and permissions in an agent profile, see [Pair custom modes with role instructions and permissions](/docs/agent-profiles#pair-custom-modes-with-role-instructions-and-permissions).

## See also

- [OpenCode with an existing v2 server](https://github.com/getpaseo/paseo/blob/main/docs/custom-providers.md#opencode-with-an-existing-v2-server) on GitHub, to make Paseo use an OpenCode server that is already running.
- [Provider options](/docs/reference/sdk#opencode), to set OpenCode permission rules for agents created from the SDK.
