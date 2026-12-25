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

The card appears when Paseo finds a Mistral Vibe account sign-in or API key. It shows only the items that Mistral returns for your account.

Paseo reads Vibe's existing credentials and never modifies or refreshes them. It follows Vibe's own auth precedence (`VIBE_AUTH_MECHANISM`, `MISTRAL_API_KEY`, and `$VIBE_HOME/auth_mechanism.json`):

- **Account sign-in (`vibe --setup`, OIDC)**: reads the `ai.mistral.vibe.oidc` entry from macOS Keychain or Linux Secret Service (via `secret-tool`), and `$VIBE_HOME/oidc_tokens.json` (used on headless Linux, macOS over SSH, or with `VIBE_TOKEN_STORE=file`). If the OIDC ID token has expired, run `vibe` or start a Mistral Vibe agent to refresh it.
- **API key**: checks `MISTRAL_API_KEY` in the daemon environment, `$VIBE_HOME/.env` (`~/.vibe/.env` by default), then the `ai.mistral.vibe` entry in macOS Keychain or Linux Secret Service (via `secret-tool`).

On Windows, `vibe --setup` keeps its encryption key and API key in Windows Credential Manager, which Paseo does not read. To see the Usage card on Windows, sign in with `VIBE_TOKEN_STORE=file`, or switch to an API key (`MISTRAL_API_KEY` in the daemon environment or `$VIBE_HOME/.env`; if you already signed in via OIDC, also set `VIBE_AUTH_MECHANISM=api_key`).

Custom Mistral Vibe profiles that set `VIBE_HOME`, `VIBE_TOKEN_STORE`, or `VIBE_CLI_OIDC_*` appear as separate accounts in Usage. For API keys, Usage reads the daemon environment rather than a `MISTRAL_API_KEY` under `agents.providers.mistral-vibe.env`.

## If you added Vibe from the ACP catalog

You do not need to change anything. Paseo uses the built-in provider for your existing `mistral-vibe` entry and keeps your custom `command` and `env`. It does not rewrite `config.json`. Your existing sessions still resume.

## Troubleshooting

In Paseo, open **Settings → Host → Providers → Mistral Vibe**. If Vibe is not available, select the status line under its name to see why, such as an outdated install, a missing sign-in or a configuration error. Choose **Diagnostic report** from the ⋮ menu to see the command that Paseo runs and where the daemon found it.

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
