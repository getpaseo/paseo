---
title: Claude Code
description: Run Claude Code in Paseo using your existing Claude plan.
nav: Claude Code
order: 122
category: Features
---

# Claude Code

Paseo runs Claude Code through the official `claude` CLI and the Claude Agent SDK. It uses your local installation and existing Claude account.

## Getting started

Claude Code is built into Paseo and enabled by default.

1. Install the [Claude Code CLI](https://code.claude.com/docs/en/setup#install-claude-code) on your daemon host.
2. Run `claude` in a terminal and sign in.
3. In Paseo, choose **Claude** when you start an agent.

If `claude` is outside your daemon PATH, use a [command override](/docs/providers/custom#custom-binary).

If your Claude login expires, sign in again in the Claude Code CLI and start a new session in Paseo. Running sessions keep the authentication they started with, so signing in again does not update an active session.

## Multiple Claude accounts

Run separate Claude accounts (such as work and personal subscriptions, or a separate API key) side by side from **Settings → your host → Providers**.

1. Select **Add provider**, choose **Duplicate one of your providers**, pick **Claude**, enter a **Name**, and select **Create**. You can also open the action menu on **Claude** and select **Duplicate**.
2. On the new provider's page, set **Config folder** to **Managed** or a separate **Custom** folder so this account keeps its own login:
   - **Managed** creates an isolated folder at `$PASEO_HOME/providers/<id>/` with its own login and configuration. Paseo deletes this folder and its macOS Keychain login item if you remove the provider.
   - **Custom** points at an existing folder path you manage yourself. Paseo keeps custom folders when you remove the provider.
   - **Default** shares your main `~/.claude` folder and CLI login. Signing in with **Default** replaces the login used by your main **Claude** provider and terminal.
3. With **Config folder** set to **Managed**, turn on **Share instructions and skills** if you want the account to reuse `CLAUDE.md`, `skills`, `commands`, `agents`, and `rules` from your main `~/.claude` setup without sharing logins or session state.
4. Choose a **Credential source** (**CLI login**, **API key**, or **OAuth token**), set a **Base URL** if you use an Anthropic-compatible endpoint, and select **Save**.
5. If you chose **CLI login**, copy and run the command under **Sign in from a terminal** on the daemon host. When **Config folder** is **Managed** or **Custom**, Paseo pre-fills `CLAUDE_CONFIG_DIR` and `CLAUDE_SECURESTORAGE_CONFIG_DIR` for `claude auth login` so the login applies only to that account. When **Config folder** is **Default**, the command runs plain `claude auth login` against your main `~/.claude` login.

API keys and OAuth tokens entered in Settings are saved in `$PASEO_HOME/paseo.db`, not in `config.json`. Accounts signed into different CLI logins track usage separately in Paseo.

For environment variables, renaming, removal, or `config.json` profiles, see [Multiple profiles](/docs/providers/custom#multiple-profiles).

## Does Claude Code cost extra in Paseo?

No. Claude Code usage in Paseo counts against your normal Claude plan limits. It does not require a separate pool of Agent SDK credits.

You still need a Claude plan that includes Claude Code, and your plan's normal usage limits apply.

## Artifacts

Paseo enables Claude Code's native Artifact tool by default for reading, creating,
and updating Claude artifacts. Availability still depends on your Claude Code
version and account.

To opt out, set `CLAUDE_CODE_ARTIFACT` to `"0"` in your Claude provider environment:

```json
{
  "agents": {
    "providers": {
      "claude": {
        "env": {
          "CLAUDE_CODE_ARTIFACT": "0"
        }
      }
    }
  }
}
```

Explicit values in the daemon environment or provider configuration take precedence
over the default. Start a new session or reload an existing one to apply changes.

## Use Claude Code in the Paseo terminal

Claude Code also works inside the Paseo terminal. Open a terminal in your workspace and run `claude` for the standard CLI experience.

You can use the terminal from Paseo's desktop, web, or mobile app. You keep access to your workspace, git changes, and other Paseo tools.

## See also

- [Providers](/docs/providers), for other agents you can run alongside Claude Code.
- [Custom providers](/docs/providers/custom), for custom binaries, third-party endpoints, or multiple Claude provider entries.
- [Paseo vs Claude Desktop](/alternatives/claude-desktop), for a feature comparison.
