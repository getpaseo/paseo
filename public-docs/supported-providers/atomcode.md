---
title: AtomCode
description: Install AtomCode and run it in Paseo.
nav: AtomCode
order: 33
category: Providers
---

# AtomCode

Paseo runs AtomCode through its Agent Client Protocol server (`atomcode acp`) on your installed `atomcode` CLI. It uses your local CLI, configuration, and existing sign-in.

## Getting started

AtomCode is built into Paseo and enabled by default.

1. Install AtomCode on your daemon host, using any of its official channels:

   ```bash
   curl -fsSL https://raw.atomgit.com/atomgit_atomcode/atomcode/raw/main/scripts/install.sh | sh
   ```

   ```bash
   npm install -g @atomgit.com/atomcode
   ```

   ```bash
   brew install --cask atomcode
   ```

2. Run `atomcode` in a terminal and sign in.
3. In Paseo, choose **AtomCode** when you start an agent.

If `atomcode` is outside your daemon PATH, use a [command override](/docs/custom-providers#custom-binary) and keep `acp` in the arguments.

## Modes

**Build** is the default mode.

| Mode        | Effect                                                               |
| ----------- | -------------------------------------------------------------------- |
| Build       | Standard mode. AtomCode asks before running a tool.                  |
| AcceptEdits | File edits inside the working directory are approved without asking. |
| Auto        | Tools run without approval prompts.                                  |
| Plan        | Read-only planning. AtomCode does not edit files.                    |

## Updating

AtomCode updates in place with `atomcode upgrade`. Paseo runs the same command from the provider's install section, and the new version applies to agents you start afterwards.
