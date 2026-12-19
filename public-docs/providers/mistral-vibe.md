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

   On macOS or Linux, run one of these commands:

   ```bash
   curl -LsSf https://mistral.ai/vibe/install.sh | bash
   uv tool install mistral-vibe
   brew install mistral-vibe
   ```

   On Windows, install [uv](https://docs.astral.sh/uv/), then run:

   ```powershell
   uv tool install --python 3.14 mistral-vibe
   ```

2. Run `vibe --setup` in a terminal and sign in.
3. In Paseo, choose **Mistral Vibe** when you start an agent.

Paseo looks for `vibe-acp` on the daemon `PATH`, then in `~/.local/bin` (`%USERPROFILE%\.local\bin` on Windows). On macOS and Linux, it also checks `$XDG_BIN_HOME`. If `vibe-acp` is somewhere else, use a [command override](/docs/providers/custom#custom-binary).

Vibe versions older than 3.2.5 can change your global Vibe configuration when you switch models. Paseo marks these versions as unavailable.

## Sign-in and custom providers

You can give Vibe its credentials in any of these ways:

- Run `vibe --setup`.
- Set `MISTRAL_API_KEY` in the daemon environment or in `~/.vibe/.env`.
- Configure another model provider, such as OpenRouter, in `~/.vibe/config.toml`. See the [Vibe configuration guide](https://docs.mistral.ai/vibe/code/cli/configuration).

If you set `VIBE_HOME`, Vibe reads `.env` and `config.toml` from that directory instead of `~/.vibe`.

## Modes

Paseo shows the approval modes that Vibe offers. **Accept Edits** is Vibe's default.

| Mode          | Effect                                                                            |
| ------------- | --------------------------------------------------------------------------------- |
| Ask           | Vibe asks for approval before it runs a tool.                                     |
| Accept Edits  | Vibe approves file edits automatically.                                           |
| Smart Approve | Vibe classifies each tool call, runs the safe ones and asks about the risky ones. |
| Auto Approve  | Vibe approves every tool call. Paseo treats this as an unattended mode.           |

Vibe is still rolling out **Smart Approve**. If the mode is missing, add this line to `config.toml`, then refresh the provider in Paseo:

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
- Vibe receives the MCP servers configured for the agent. It supports stdio and HTTP servers, but not SSE servers.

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

Paseo does not read the system keyring on Linux or Windows. If your key is only in the keyring, set `MISTRAL_API_KEY` in one of the first two places.

Usage reads the daemon environment, not the `env` settings under `agents.providers.mistral-vibe`.

## If you added Vibe from the ACP catalog

You do not need to change anything. Paseo uses the built-in provider for your existing `mistral-vibe` entry and keeps your custom `command` and `env`. It does not rewrite `config.json`. Your existing sessions still resume.

## Troubleshooting

In Paseo, open **Settings → Providers → Mistral Vibe**. The provider status reports a missing or outdated install, a missing sign-in and configuration errors.

If an agent says that Mistral Vibe is not signed in, run `vibe --setup` on the daemon host. Then refresh the provider.

To upgrade Vibe, use the command that matches your install:

```bash
uv tool upgrade mistral-vibe
brew upgrade mistral-vibe
curl -LsSf https://mistral.ai/vibe/install.sh | bash
```

If you change models in `config.toml`, open **Settings → Providers → Mistral Vibe** and select **Refresh**.
