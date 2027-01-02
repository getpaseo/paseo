---
title: Custom providers
description: Configure custom providers, alternative endpoints, multiple provider accounts, custom binaries, and ACP agents in Settings or ~/.paseo/config.json.
nav: Custom providers
order: 133
category: Features
---

# Custom providers

Add extra accounts, ACP agents, and custom commands from **Settings → your host → Providers**, or configure overrides under `agents.providers` in [`~/.paseo/config.json`](/docs/reference/configuration#configjson). Anything beyond the built-in [providers](/docs/providers) lives there. You can:

- **Add multiple accounts or profiles**: duplicate a built-in provider in Settings with its own config folder and credentials, or define separate entries in `config.json`.
- **Extend** a built-in provider to point at a different API, such as Z.AI, Alibaba Cloud Qwen, a proxy, or a self-hosted endpoint.
- **Override the binary**: run a nightly build, a wrapper script, or a Docker image instead of the installed CLI.
- **Add ACP agents**: install from the registry or add a custom command in Settings, or register any stdio Agent Client Protocol agent in `config.json`.
- **Disable** a provider that you do not use.

Changes saved in **Settings → your host → Providers** apply to future launches without restarting the daemon. After editing `~/.paseo/config.json` by hand, run `paseo reload`.

Provider IDs must be lowercase alphanumeric with hyphens (`/^[a-z][a-z0-9-]*$/`). A new custom provider requires `extends` (a built-in provider ID or `"acp"`) and a `label`. To override a bundled provider plugin, use its provider ID and omit `extends`. For [Muse Code](/docs/providers/muse-code), set command or environment overrides under `agents.providers.muse`.

If you need custom session logic, vendor transformers, or a custom timeline renderer rather than configuration overrides, build a [provider plugin](/docs/plugins/providers).

## Provider options

Set default provider options under `agents.providers.<id>.options`:

```json
{
  "agents": {
    "providers": {
      "pi": { "options": { "rpcTimeoutMs": 90000 } }
    }
  }
}
```

Override defaults for a single agent with SDK `config.options` (wire field `providerOptions`). The provider validates and applies the resulting record. See [Provider options](/docs/reference/sdk#provider-options) for the two layers, deep-merge rules, persistence behavior, and provider-specific examples.

## Extending a built-in provider

Point an existing provider at a custom base URL or API key:

```json
{
  "agents": {
    "providers": {
      "my-claude": {
        "extends": "claude",
        "label": "My Claude",
        "env": {
          "ANTHROPIC_API_KEY": "sk-ant-...",
          "ANTHROPIC_BASE_URL": "https://my-proxy.example.com/v1"
        }
      }
    }
  }
}
```

## Z.AI (GLM) coding plan

Z.AI exposes GLM models through an Anthropic-compatible endpoint. Point `ANTHROPIC_BASE_URL` at the Z.AI API and pass your key in `ANTHROPIC_AUTH_TOKEN`. Third-party endpoints do not support Anthropic's server-side tools, so disable `WebSearch`.

```json
{
  "agents": {
    "providers": {
      "zai": {
        "extends": "claude",
        "label": "ZAI",
        "env": {
          "ANTHROPIC_AUTH_TOKEN": "<your-zai-api-key>",
          "ANTHROPIC_BASE_URL": "https://api.z.ai/api/anthropic",
          "API_TIMEOUT_MS": "3000000"
        },
        "disallowedTools": ["WebSearch"],
        "models": [
          { "id": "glm-5-turbo", "label": "GLM 5 Turbo", "isDefault": true },
          { "id": "glm-5.1", "label": "GLM 5.1" }
        ]
      }
    }
  }
}
```

## Alibaba Cloud (Qwen) coding plan

Alibaba Cloud's coding plan routes Claude Code to Qwen models through an Anthropic-compatible API. Subscription keys start with `sk-sp-` and must be created in the Singapore region.

```json
{
  "agents": {
    "providers": {
      "qwen": {
        "extends": "claude",
        "label": "Qwen (Alibaba)",
        "env": {
          "ANTHROPIC_AUTH_TOKEN": "sk-sp-<coding-plan-key>",
          "ANTHROPIC_BASE_URL": "https://coding-intl.dashscope.aliyuncs.com/apps/anthropic"
        },
        "disallowedTools": ["WebSearch"],
        "models": [
          { "id": "qwen3.5-plus", "label": "Qwen 3.5 Plus", "isDefault": true },
          { "id": "qwen3-coder-next", "label": "Qwen 3 Coder Next" }
        ]
      }
    }
  }
}
```

## Multiple profiles

Create as many entries as you need against the same built-in provider. Each entry appears as a separate provider option in the app with its own credentials and model list.

### Add an account in Settings

For most setups, add and manage extra accounts directly in **Settings → your host → Providers**:

1. Select **Add provider**, choose **Duplicate one of your providers**, pick a **Provider**, enter a **Name**, and select **Create**. You can also open a built-in or plugin provider's action menu and select **Duplicate** (ACP command providers do not offer **Duplicate**).
2. Paseo writes the new entry to `config.json` and opens its page.
3. Configure the provider's settings and select **Save** to apply them.

For **Claude** and **Codex** instances, the provider page includes dedicated multi-account controls:

- **Config folder:** Choose **Managed** (creates an isolated folder at `$PASEO_HOME/providers/<id>/` that Paseo deletes when you remove the provider) or a distinct **Custom** folder (uses a folder path you manage yourself and keeps it when you remove the provider) whenever you want a separate CLI login. **Default** shares your main `~/.claude` or `~/.codex` folder and login.
- **Share instructions and skills:** Available when **Config folder** is **Managed**. Links your main instructions, skills, and rules into the managed folder without sharing logins or session state.
- **Credential source** and **Base URL:** Choose **CLI login**, **API key**, or (for Claude) **OAuth token**, and optionally set a custom endpoint. API keys and OAuth tokens saved in Settings live in `$PASEO_HOME/paseo.db`, not in `config.json`.
- **Sign in from a terminal:** When **Credential source** is **CLI login**, Paseo shows the sign-in command to run on the daemon host. With **Managed** or **Custom**, the command sets the directory environment variables so the login applies only to that account. With **Default**, it runs the plain CLI login command and replaces your main CLI login.

You can also add environment variables under **Advanced**, and rename, disable, or remove the provider from its action menu. Removing a provider deletes its `config.json` entry, its saved secrets in `paseo.db`, and any managed folder under `$PASEO_HOME/providers/<id>/` (and for macOS managed Claude instances, its Keychain login item).

See [Multiple Claude accounts](/docs/providers/claude-code#multiple-claude-accounts) and [Multiple Codex accounts](/docs/providers/codex#multiple-codex-accounts) for provider-specific details.

### Configure multiple profiles in config.json

You can also declare multiple entries by hand in `~/.paseo/config.json`:

```json
{
  "agents": {
    "providers": {
      "claude-work": {
        "extends": "claude",
        "label": "Claude (Work)",
        "env": { "ANTHROPIC_API_KEY": "sk-ant-work-..." }
      },
      "claude-personal": {
        "extends": "claude",
        "label": "Claude (Personal)",
        "env": { "ANTHROPIC_API_KEY": "sk-ant-personal-..." }
      }
    }
  }
}
```

## Custom binary

`command` is an array where the first element is the binary path and the remaining elements are arguments. It replaces the default launch command for that provider.

```json
{
  "agents": {
    "providers": {
      "claude": {
        "command": ["/opt/claude-nightly/claude"]
      }
    }
  }
}
```

## ACP providers

Add any agent that speaks [ACP](https://agentclientprotocol.com) over stdio by setting `extends` to `"acp"` and providing `command`. Paseo spawns the process, sends an `initialize` JSON-RPC request, and reads the capabilities, modes, and models that the agent reports at runtime.

```json
{
  "agents": {
    "providers": {
      "gemini": {
        "extends": "acp",
        "label": "Google Gemini",
        "command": ["gemini", "--acp"]
      }
    }
  }
}
```

## Adding or relabeling models

`models` replaces the model list entirely. `additionalModels` merges with runtime-discovered models (for ACP providers) or with `models`. Use `additionalModels` to add an extra entry or relabel a discovered model without redeclaring the full list. An entry whose `id` matches a discovered model updates that entry in place.

```json
{
  "agents": {
    "providers": {
      "gemini": {
        "extends": "acp",
        "label": "Google Gemini",
        "command": ["gemini", "--acp"],
        "additionalModels": [
          { "id": "experimental-model", "label": "Experimental", "isDefault": true },
          { "id": "gemini-2.5-pro", "label": "Gemini 2.5 Pro (preferred)" }
        ]
      }
    }
  }
}
```

When you change a model's `id`, list the old ID in `aliases`. Agents saved under the old ID keep the model's label and thinking options in the app. They still send the old ID to the provider, so the endpoint has to accept it.

```json
{ "id": "new-gateway/fast-model", "aliases": ["old-gateway/fast-model"], "label": "Fast" }
```

## Disabling a provider

Set `enabled` to `false` to hide a built-in provider from the app:

```json
{
  "agents": {
    "providers": {
      "copilot": { "enabled": false }
    }
  }
}
```

## Full reference

- See [docs/custom-providers.md](https://github.com/getpaseo/paseo/blob/main/docs/custom-providers.md) on GitHub for the complete field reference (`extends`, `label`, `command`, `env`, `options`, `models`, `additionalModels`, `disallowedTools`, `paseoTools`, `enabled`, `order`), model and thinking-option schemas, and deeper examples for each plan.
- See [Limit Paseo tools by provider](/docs/mcp#limit-paseo-tools-by-provider) for `paseoTools` configuration.
- See [`config.json` reference](/docs/reference/configuration#configjson) for top-level daemon configuration and reload behavior.
- See [Provider plugins](/docs/plugins/providers) to package a provider integration as an installable plugin.
