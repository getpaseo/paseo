---
title: Codex
description: Run Codex in Paseo using the official Codex CLI and your existing OpenAI account.
nav: Codex
order: 123
category: Features
---

# Codex

Paseo runs Codex through the official `codex` CLI and its app-server interface. It uses your local installation and existing OpenAI sign-in.

## Getting started

Codex is built into Paseo and enabled by default.

1. Install the [Codex CLI](https://developers.openai.com/codex/cli) on your daemon host:

   ```bash
   npm install -g @openai/codex
   ```

2. Sign in with ChatGPT for subscription access:

   ```bash
   codex login
   ```

3. In Paseo, choose **Codex** when you start an agent.

To bill through an OpenAI Platform API key instead, run `printenv OPENAI_API_KEY | codex login --with-api-key` on macOS or Linux. On Windows PowerShell, run `$env:OPENAI_API_KEY | codex login --with-api-key`. See [Codex authentication](https://learn.chatgpt.com/docs/auth) for more sign-in details.

If `codex` is outside your daemon PATH, use a [command override](/docs/providers/custom#custom-binary).

## Multiple Codex accounts

Run separate Codex accounts (such as multiple ChatGPT plans or an OpenAI Platform API key) side by side from **Settings → your host → Providers**.

1. Select **Add provider**, choose **Duplicate one of your providers**, pick **Codex**, enter a **Name**, and select **Create**. You can also open the action menu on **Codex** and select **Duplicate**.
2. On the new provider's page, set **Config folder** to **Managed** or a separate **Custom** folder so this account keeps its own login:
   - **Managed** creates an isolated folder at `$PASEO_HOME/providers/<id>/` with its own login and configuration. Paseo sets `cli_auth_credentials_store = "file"` in that folder's `config.toml` unless you already configured a credential store, so the login stays inside that folder's `auth.json`. Paseo deletes this folder if you remove the provider.
   - **Custom** points at an existing folder path you manage yourself. Paseo keeps custom folders when you remove the provider.
   - **Default** shares your main `~/.codex` folder and CLI login. Signing in with **Default** replaces the login used by your main **Codex** provider and terminal.
3. With **Config folder** set to **Managed**, turn on **Share instructions and skills** if you want the account to reuse `AGENTS.md`, `skills`, and `rules` from your main `~/.codex` setup without sharing logins or session state.
4. Choose a **Credential source** (**CLI login** or **API key**), set a **Base URL** if you use an OpenAI-compatible endpoint, and select **Save**.
5. If you chose **CLI login**, copy and run the command under **Sign in from a terminal** on the daemon host. When **Config folder** is **Managed** or **Custom**, Paseo pre-fills `CODEX_HOME` for `codex login` so the login applies only to that account. When **Config folder** is **Default**, the command runs plain `codex login` against your main `~/.codex` login.

API keys entered in Settings are saved in `$PASEO_HOME/paseo.db`, not in `config.json`. Accounts signed into different CLI logins track usage separately in Paseo.

For environment variables, renaming, removal, or `config.json` profiles, see [Multiple profiles](/docs/providers/custom#multiple-profiles).

## Does Codex cost extra in Paseo?

No. Paseo does not add a charge for Codex. Sign in with ChatGPT to use the access included in your ChatGPT plan. Or sign in with an API key to bill through your OpenAI Platform account.

Your plan's normal Codex limits and OpenAI's standard API pricing still apply.

## Codex is missing in Paseo

The ChatGPT desktop app and the Codex CLI are separate installs. Installing the desktop app does not add the `codex` command for Paseo.

Make sure that `codex` is on your `PATH`:

```bash
# macOS or Linux
which -a codex

# Windows
where.exe codex
```

If the command is not found:

1. Install the [Codex CLI](https://developers.openai.com/codex/cli).
2. Sign in with `codex login` or an API key.
3. If the Paseo daemon was already running when you installed the CLI, restart Paseo.
4. In Paseo, open **Settings → Host → Providers → Codex** and select **Refresh**.

Codex becomes available once Paseo can find and start the `codex` command.

## Use Codex in the Paseo terminal

Codex also works inside the Paseo terminal. Open a terminal in your workspace and run `codex` for the standard CLI experience.

You can use the terminal from Paseo's desktop, web, or mobile app. You keep access to your workspace, git changes, and other Paseo tools.

## See also

- [Providers](/docs/providers), for other agents you can run alongside Codex.
- [Custom providers](/docs/providers/custom), for custom binaries, third-party endpoints, or multiple Codex provider entries.
- [Paseo vs Codex app](/alternatives/codex-app), for a feature comparison.
