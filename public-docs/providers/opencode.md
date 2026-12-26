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

OpenCode v1 lists visible agents with mode `primary` or `all`. OpenCode v2 lists all visible agents except those with mode `subagent`.

## Add a global coordinator

For OpenCode v1, create `~/.config/opencode/agents/coordinator.md` as the user who runs the Paseo daemon.

```markdown
---
description: Coordinate reviews and summarize findings
mode: primary
permission:
  edit: deny
  task: deny
  bash: ask
---

Summarize findings and delegate edits instead of modifying files directly.
```

Run `opencode debug agent coordinator` outside your project. Check that the mode is `primary`, edits and native subagents are disabled, and `bash` asks for approval for every command. Review the arguments before approving. Even `git diff` can write a file with `--output`.

Follow the [profile instructions](/docs/agent-profiles#use-a-custom-mode) to keep shell approval enabled for both direct launches and delegation.

## See also

- [OpenCode with an existing v2 server](https://github.com/getpaseo/paseo/blob/main/docs/custom-providers.md#opencode-with-an-existing-v2-server) on GitHub, to make Paseo use an OpenCode server that is already running.
- [Provider options](/docs/reference/sdk#opencode), to set OpenCode permission rules for agents created from the SDK.
