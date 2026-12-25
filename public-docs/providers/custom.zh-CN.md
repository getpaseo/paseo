---
title: 自定义 Provider
description: 在 ~/.paseo/config.json 中配置自定义 Provider、替代端点、多个配置、自定义二进制和 ACP Agent。
nav: 自定义 Provider
---

# 自定义 Provider {#custom-providers}

在 [`~/.paseo/config.json`](/docs/reference/configuration#configjson) 的 `agents.providers` 下配置自定义 Provider、二进制文件覆盖和未列入目录的 ACP Agent。内置 [Provider](/docs/providers) 之外的定制都在这里完成。你可以：

- **扩展**内置 Provider，让它指向不同的 API，例如 Z.AI、阿里云通义千问、代理或自托管端点。
- **添加多个 Provider 配置**：针对同一个底层 Provider 创建多个条目，使用不同的凭据或精选的模型列表。
- **覆盖二进制文件**：运行 nightly 构建、包装脚本或 Docker 镜像，而不是已安装的 CLI。
- **添加 ACP Agent**：注册 Gemini CLI、Qwen Code，或任何通过 stdio 使用 Agent Client Protocol 的 Agent。
- **禁用**你不使用的 Provider。

编辑 `~/.paseo/config.json` 后运行 `paseo reload`。Provider 的修改会应用到之后的启动，无需重启 daemon。

Provider ID 必须是小写字母、数字和连字符（`/^[a-z][a-z0-9-]*$/`）。新的自定义 Provider 需要 `extends`（一个内置 Provider ID 或 `"acp"`）和 `label`。要覆盖内置的 Provider 插件，请使用它的 Provider ID 并省略 `extends`。对于 [Muse Code](/docs/providers/muse-code)，在 `agents.providers.muse` 下设置命令或环境变量覆盖。

如果你需要自定义会话逻辑、厂商转换器或自定义时间线渲染器，而不仅仅是配置覆盖，请构建 [Provider 插件](/docs/plugins/providers)。

## Provider 选项 {#provider-options}

在 `agents.providers.<id>.options` 中设置默认的 Provider 选项：

```json
{
  "agents": {
    "providers": {
      "pi": { "options": { "rpcTimeoutMs": 90000 } }
    }
  }
}
```

用 SDK 的 `config.options`（协议字段为 `providerOptions`）为单个 Agent 覆盖默认值。Provider 会校验并应用合并后的记录。两层配置、深度合并规则、持久化行为以及各 Provider 的示例见 [Provider 选项](/docs/reference/sdk#provider-options)。

## 扩展内置 Provider {#extending-a-built-in-provider}

把现有 Provider 指向自定义的 API 端点或密钥：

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

## Z.AI（GLM）编程套餐 {#zai-glm-coding-plan}

Z.AI 通过兼容 Anthropic 的端点提供 GLM 模型。把 `ANTHROPIC_BASE_URL` 指向 Z.AI 的 API，并用 `ANTHROPIC_AUTH_TOKEN` 传入密钥。第三方端点不支持 Anthropic 的服务端工具，因此请禁用 `WebSearch`。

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

## 阿里云（通义千问）编程套餐 {#alibaba-cloud-qwen-coding-plan}

阿里云的编程套餐通过兼容 Anthropic 的 API，把 Claude Code 路由到通义千问模型。订阅密钥以 `sk-sp-` 开头，必须在新加坡区域创建。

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

## 多个配置 {#multiple-profiles}

针对同一个内置 Provider，你可以按需创建任意数量的条目。每个条目都会作为单独的 Provider 选项出现在应用中，拥有各自的凭据和模型列表。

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

## 自定义二进制文件 {#custom-binary}

`command` 是一个数组，第一个元素是二进制文件路径，其余元素是参数。它会替换该 Provider 的默认启动命令。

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

## ACP Provider {#acp-providers}

将 `extends` 设为 `"acp"` 并提供 `command`，即可添加任何通过 stdio 使用 [ACP](https://agentclientprotocol.com) 的 Agent。Paseo 启动该进程、发送 `initialize` JSON-RPC 请求，并读取 Agent 在运行时报告的能力、模式和模型。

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

## 添加模型或重新命名模型 {#adding-or-relabeling-models}

`models` 会完全替换模型列表。`additionalModels` 会与运行时发现的模型（适用于 ACP Provider）或 `models` 合并。使用 `additionalModels` 可以添加额外条目，或重新命名已发现的模型，而不必重新声明整个列表。如果条目的 `id` 与已发现的模型相同，则会就地更新该条目。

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

修改模型的 `id` 时，请把旧 ID 写进 `aliases`。用旧 ID 保存的 Agent 会在应用中继续显示该模型的名称和思考选项。这些 Agent 仍会向 Provider 发送旧 ID，因此端点必须接受旧 ID。

```json
{ "id": "new-gateway/fast-model", "aliases": ["old-gateway/fast-model"], "label": "Fast" }
```

## 禁用 Provider {#disabling-a-provider}

将 `enabled` 设为 `false`，即可在应用中隐藏某个内置 Provider：

```json
{
  "agents": {
    "providers": {
      "copilot": { "enabled": false }
    }
  }
}
```

## 完整参考 {#full-reference}

- 完整的字段参考（`extends`、`label`、`command`、`env`、`options`、`models`、`additionalModels`、`disallowedTools`、`paseoTools`、`enabled`、`order`）、模型和思考选项的 schema，以及每种套餐更深入的示例，请参见 GitHub 上的 [docs/custom-providers.md](https://github.com/getpaseo/paseo/blob/main/docs/custom-providers.md)。
- `paseoTools` 配置请参见[按 Provider 限制 Paseo 工具](/docs/mcp#limit-paseo-tools-by-provider)。
- 顶层 daemon 配置与重载行为请参见 [`config.json` 参考](/docs/reference/configuration#configjson)。
- 要将 Provider 集成打包为可安装的插件，请参见 [Provider 插件](/docs/plugins/providers)。
