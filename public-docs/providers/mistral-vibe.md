---
title: Mistral Vibe
description: Run Mistral Vibe in Paseo with your installed vibe-acp command over ACP.
nav: Mistral Vibe
order: 127
category: Features
---

# Mistral Vibe

Paseo runs Mistral Vibe over the Agent Client Protocol through `vibe-acp`. The `mistral-vibe` package installs this command next to `vibe`. Paseo uses your existing Vibe sign-in and configuration.

## Getting started

Mistral Vibe is built into Paseo and enabled by default. You do not need a plugin or extra configuration.

1. Install [Mistral Vibe](https://docs.mistral.ai/mistral-vibe/introduction/install) 3.2.5 or later on your daemon host.

   Use one of these methods.

   Install script, on macOS or Linux:

   ```bash
   curl -LsSf https://mistral.ai/vibe/install.sh | bash
   ```

   [uv](https://docs.astral.sh/uv/), on macOS, Linux or Windows:

   ```bash
   uv tool install --python 3.14 mistral-vibe
   ```

   Homebrew, on macOS or Linux:

   ```bash
   brew install mistral-vibe
   ```

2. Run `vibe --setup` in a terminal and sign in.
3. In Paseo, choose **Mistral Vibe** when you start an agent.

Paseo looks for `vibe-acp` on the daemon `PATH`. On macOS and Linux, it then checks `$XDG_BIN_HOME` and `~/.local/bin`, in that order. On Windows, it then checks `%USERPROFILE%\.local\bin`. If `vibe-acp` is somewhere else, use a [command override](/docs/providers/custom#custom-binary).

Vibe versions older than 3.2.5 can change your global Vibe configuration when you switch models. Paseo marks these versions as unavailable.

## Sign-in and custom providers

You can give Vibe its credentials in any of these ways:

- Run `vibe --setup`.
- Set `MISTRAL_API_KEY` in the daemon environment or in `~/.vibe/.env`.
- Configure another model provider, such as OpenRouter, in `~/.vibe/config.toml`. See the [Vibe configuration guide](https://docs.mistral.ai/vibe/code/cli/configuration).

If you set `VIBE_HOME`, Vibe reads `.env` and `config.toml` from that directory instead of `~/.vibe`.

## Modes

Paseo shows the approval modes that Vibe offers. **Accept Edits** is Vibe's default.

| Mode          | Effect                                                                                       |
| ------------- | -------------------------------------------------------------------------------------------- |
| Ask           | Vibe asks before it edits files or runs most commands. It reads and searches without asking. |
| Accept Edits  | Vibe approves file edits automatically.                                                      |
| Smart Approve | Vibe classifies each tool call, runs the safe ones and asks about the risky ones.            |
| Auto Approve  | Vibe approves every tool call. Paseo treats this as an unattended mode.                      |

Vibe is still rolling out **Smart Approve**. If the mode is missing, you can turn it on in `~/.vibe/config.toml`. This setting also makes Smart Approve the default mode for every Vibe session, including `vibe` in a terminal.

Add this line at the top of the file, above the first `[section]` table. If the file already has `default_approval_policy`, change its value instead. Then refresh the provider in Paseo.

```toml
default_approval_policy = "smart-approve"
```

Vibe hides **Auto Approve** when `enable_auto_approve` is `false`. Your organization can also disable modes.

## Sessions and tools

- Paseo can import Vibe sessions and resume them.
- Models and their thinking levels come from your Vibe configuration.
- Vibe's questions appear in Paseo as question prompts.
- Vibe slash commands and skills appear in the slash-command menu.
- Vibe accepts image attachments.
- Vibe receives the MCP servers configured for the agent. It supports stdio and HTTP servers. If you configure an SSE server, the Mistral Vibe agent fails to start.

## Usage

The **Mistral Vibe** card in **Usage** shows your monthly allowances:

- **Monthly** is your Vibe allowance.
- **API · Monthly** is your API allowance.
- **Extra usage** and **API extra usage** show whether pay-as-you-go is enabled for each allowance.

The card appears when Paseo finds a Mistral API key. It shows only the items that Mistral returns for your account.

Paseo reads your Mistral API key and never changes it. It checks these places in order:

1. `MISTRAL_API_KEY` in the daemon environment.
2. `$VIBE_HOME/.env`, which is `~/.vibe/.env` by default.
3. The macOS Keychain.

On Linux and Windows, `vibe --setup` saves your API key to the system keyring. It uses `$VIBE_HOME/.env` only if the keyring fails. Paseo does not read the Linux or Windows keyring. To see the Usage card there, set `MISTRAL_API_KEY` in the daemon environment or add it to `$VIBE_HOME/.env`.

Usage reads the daemon environment, not the `env` settings under `agents.providers.mistral-vibe`.

## If you added Vibe from the ACP catalog

You do not need to change anything. Paseo uses the built-in provider for your existing `mistral-vibe` entry and keeps your custom `command` and `env`. It does not rewrite `config.json`. Your existing sessions still resume.

## Troubleshooting

In Paseo, open **Settings → Host → Providers → Mistral Vibe**. If Vibe is not available, the page shows why, such as an outdated install, a missing sign-in or a configuration error. Select **Diagnostic report** to see the command that Paseo runs and where the daemon found it.

If an agent says that Mistral Vibe is not signed in, run `vibe --setup` on the daemon host. Then refresh the provider.

To upgrade Vibe, use the command that matches your install.

Install script:

```bash
curl -LsSf https://mistral.ai/vibe/install.sh | bash
```

uv:

```bash
uv tool upgrade mistral-vibe
```

Homebrew:

```bash
brew upgrade mistral-vibe
```

If you change models in `config.toml`, open **Settings → Host → Providers → Mistral Vibe** and select **Refresh**.
