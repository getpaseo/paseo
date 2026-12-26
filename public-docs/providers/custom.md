---
title: Custom providers
description: Configure custom providers, alternative endpoints, multiple provider profiles, custom binaries, and ACP agents in ~/.paseo/config.json.
nav: Custom providers
order: 132
category: Features
---

# Custom providers

Configure custom providers, binary overrides, and unlisted ACP agents under `agents.providers` in [`~/.paseo/config.json`](/docs/reference/configuration#configjson). Anything beyond the built-in [providers](/docs/providers) lives there. You can:

- **Extend** a built-in provider to point at a different API, such as Z.AI, Alibaba Cloud Qwen, a proxy, or a self-hosted endpoint.
- **Add multiple provider profiles**: create separate entries against the same underlying provider with different credentials or curated model lists.
- **Override the binary**: run a nightly build, a wrapper script, or a Docker image instead of the installed CLI.
- **Add ACP agents**: register Gemini CLI, Qwen Code, or any agent that speaks the Agent Client Protocol over stdio.
- **Disable** a provider that you do not use.

After editing `~/.paseo/config.json`, run `paseo reload`. Provider changes apply to future launches without restarting the daemon.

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
