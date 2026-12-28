---
title: MCP 服务器
description: 配置内置 Paseo Agent 工具、Provider 工具策略，以及支持 Bearer 令牌、OAuth 2.1 和隔离隧道的外部 HTTP MCP 服务器。
nav: MCP 服务器
---

# MCP 服务器 {#mcp-server}

Paseo 通过两个入口提供自动化能力：面向 Paseo 内部 Agent 的内置 Paseo 工具，以及面向外部客户端的可选 HTTP MCP 服务器。在 [MCP 工具参考](/docs/reference/mcp)中可查阅每个工具的名称、作用域、参数和权限要求。

## 内置 Paseo 工具 {#built-in-paseo-tools}

由 Paseo 启动的 Agent 默认自动获得内置 Paseo 工具目录（`daemon.tools.enabled: true`）。该目录包含分布在四个工具组中的 71 个内置工具，以及已安装插件注册的工具。

| 设置                                 | 默认值  | 包含的工具                                                                                                        |
| ------------------------------------ | ------- | ----------------------------------------------------------------------------------------------------------------- |
| `daemon.tools.enabled`               | `true`  | Paseo 启动的 Agent 中内置 Paseo 工具和插件工具的总开关。                                                          |
| `daemon.tools.groups.orchestration`  | `true`  | 主机、Provider、配置、[工作区](/docs/reference/mcp#workspaces)、[Agent](/docs/reference/mcp#agents)、脚本和终端。 |
| `daemon.tools.groups.schedules`      | `true`  | [定时任务与 heartbeat](/docs/reference/mcp#schedules-and-heartbeats)。                                            |
| `daemon.tools.groups.changeRequests` | `true`  | Pull Request 和 Merge Request 监听。                                                                              |
| `daemon.tools.groups.browser`        | `false` | [浏览器工具](/docs/reference/mcp#browser-tools)（需开启[浏览器自动化](/docs/browser)）。                          |

你可以在 **设置 → 主机 → 工具与提示词** 中的 **启用工具** 下管理这些开关，或在 [`config.json`](/docs/reference/configuration#configjson) 的 `daemon.tools` 下配置。如果未配置 `daemon.tools`，Paseo 会回退读取旧的 `daemon.mcp.injectIntoAgents` 和 `daemon.browserTools.enabled` 设置。修改工具设置后，请启动新的 Agent 或重新加载已有 Agent。

对于 Claude、Pi、OpenCode 和 Oh My Pi，Paseo 在进程内以原生方式提供内置工具。其他 Provider 通过 daemon 的内部 HTTP 端点（`/_internal/mcp/agents`）连接，并使用每个 Agent 独立的 256 位能力令牌进行身份验证。由于 Claude 通过 Claude Agent SDK 在进程内接收内置工具，旧版 Claude Code 二进制文件无需额外配置即可使用内置工具。由 Paseo 注入的外部 HTTP 或 stdio MCP 服务器（例如自定义或插件 MCP 服务器）要求 Claude Code `2.1.326` 或更高版本；在旧版二进制文件上，Paseo 会在会话中发出警告并跳过这些外部服务器，同时保持内置工具和 `.mcp.json` 正常可用。

工作区决定工作在哪里执行，父子关系决定工作归谁所有：

- Agent 不带 `workspaceId` 调用 `create_agent` 时，会在自身所在的工作区中启动一个子 Agent。
- 传入 `workspaceId` 会把子 Agent 放到指定工作区，同时保留它与父 Agent 的归属关系。
- 外部 MCP 调用方省略 `workspaceId` 时，会创建一个新的本地工作区。

## 按 Provider 限制 Paseo 工具 {#limit-paseo-tools-by-provider}

当不同的 Provider 配置需要获得不同的内置工具子集时，使用 `agents.providers.<id>.paseoTools`。保持 `daemon.tools.enabled` 为 `true`，然后在你启动所用的确切 Provider ID 上配置 `paseoTools`：

```json
{
  "$schema": "https://paseo.sh/schemas/paseo.config.v1.json",
  "version": 1,
  "daemon": {
    "tools": {
      "enabled": true
    }
  },
  "agents": {
    "providers": {
      "codex-lead": {
        "extends": "codex",
        "label": "Codex Lead"
      },
      "codex-worker": {
        "extends": "codex",
        "label": "Codex Worker",
        "paseoTools": {
          "disabledTools": ["create_agent", "send_agent_prompt", "kill_agent"]
        }
      },
      "codex-isolated": {
        "extends": "codex",
        "label": "Codex Isolated",
        "paseoTools": {
          "enabled": false
        }
      }
    }
  }
}
```

编辑 [`config.json`](/docs/reference/configuration#configjson) 后运行 `paseo reload`，然后启动新的 Agent 或重新加载已有 Agent。正在运行的会话保留其启动时收到的工具目录。

- 省略 `paseoTools` 会公开全部已启用的工具目录。
- 设置 `enabled: false` 会为该 Provider ID 移除内置 Paseo 工具。
- 在 `disabledTools` 中列出确切的工具 ID 只会隐藏这些工具。
- 自定义 Provider 定义不会通过 `extends` 继承 `paseoTools`。请为每个自定义 Provider ID 单独配置。
- Agent 可以用自己的 `paseoTools` 收窄其 Provider 的策略，在创建时设置，例如由插件的 [`agent.create.before`](/docs/reference/plugins#agentcreatebefore) 钩子设置。任一策略都可以移除整个目录，两者的 `disabledTools` 会合并，所以 Agent 永远不会得到其 Provider 隐藏的工具。
- 浏览器工具仍然需要开启 `daemon.tools.groups.browser: true` 并连接一个浏览器主机。仅用于语音的 `speak` 工具不受此策略控制。

这项设置仅限制呈现给 Agent 的工具目录。对于可以通过 shell 访问主机的 Agent，它不是安全边界。

## 外部 MCP 服务器 {#external-mcp-server}

外部 MCP 服务器通过无状态 JSON-RPC HTTP 公开 Paseo 的顶层工具，让 Paseo 之外的客户端（例如 Claude、ChatGPT、Claude Code、Codex、Cursor 或自定义脚本）能够读取状态并编排 Agent。它默认关闭（`daemon.mcpServer.enabled: false`）。

启用后，服务器在 daemon 的 HTTP 地址上挂载 `POST /mcp`（默认为 `http://127.0.0.1:6767/mcp`；在 daemon 端口上，`/mcp/agents` 作为 `/mcp` 的别名兼容旧客户端配置）。非 `POST` 请求返回 `405`。即使关闭了身份验证，携带浏览器 `Origin` 请求头的 `/mcp` 请求也会返回 `403`，防止网页调用该端点。

外部服务器最多公开 40 个顶层工具，并严格按调用方权限过滤。它不受 `daemon.tools.enabled` 影响，且永远不会公开仅限 Agent 使用的工具（例如 `browser_*`、heartbeat、持久 Agent 订阅、`speak` 和插件工具）。

CLI 不提供 `paseo mcp` 命令。请在 **设置 → 主机 → MCP 服务器** 中配置外部服务器，或编辑 [`config.json`](/docs/reference/configuration#configjson) 中的 `daemon.mcpServer` 并运行 `paseo reload`。

### 隔离临时隧道与自定义 URL {#isolated-ephemeral-tunnel-and-custom-url}

**设置 → 主机 → MCP 服务器** 的 **URL** 下显示的所有有效地址都会同时生效：

- **本机与网络地址**：直接监听在 daemon 的 `daemon.listen` 地址上。
- **隧道**：选择 **添加隧道** 并选择隧道提供方，即可为云端客户端公开 HTTPS URL。启用隧道前必须开启 **Bearer 令牌** 或 **OAuth**。Paseo 会在 `127.0.0.1:0`（系统分配的临时端口）上启动一个独立的本地回环 HTTP 服务器，仅公开 `/mcp` 和 OAuth 路由。其他所有路径都返回 `404`，因此 Web UI、`/ws`、`/api/*` 和 `/_internal/*` 永远不会通过隧道暴露。临时隧道重启后会更换地址，云端客户端需要重新连接。
- **自定义 URL**：通过自有反向代理转发时，配置 `daemon.mcpServer.publicUrl`（必须使用 `https`，回环地址允许 `http`）。请将代理主机名添加到 `config.json` 的 `daemon.hostnames` 中，以便通过 DNS 重绑定校验。

### 身份验证 {#authentication}

`daemon.mcpServer.auth` 提供两个独立的身份验证开关：

- **Bearer 令牌**（`daemon.mcpServer.auth.bearerTokens`，默认 `true`）：客户端发送 `Authorization: Bearer <token>`。令牌格式为 `pmcp_...`，仅在创建时显示一次，并在 `$PASEO_HOME/paseo.db` 中仅以 SHA-256 哈希保存。撤销令牌会在下一次请求时立即终止访问。
- **支持 PKCE（`S256`）的 OAuth 2.1**（`daemon.mcpServer.auth.oauth`，默认 `false`）：在 `/.well-known/oauth-protected-resource` 和 `/.well-known/oauth-authorization-server` 提供发现元数据，并在 `POST /oauth/register` 提供无状态 RFC 7591 动态客户端注册。客户端打开 `/oauth/authorize` 后，浏览器会显示一个 6 位验证码（`ddd-ddd`，有效期 3 分钟），主机所有者可在任意已连接的 Paseo 客户端的 **等待批准** 中核对并批准。也可以从 **OAuth → 创建批准码** 生成一次性 10 位批准码（`XXXXX-XXXXX`，有效期 10 分钟），直接在浏览器登录页输入。令牌交换后签发不过期的 Bearer 令牌（不使用刷新令牌；撤销该登录即可终止访问）。
- **默认访问权限**（`daemon.mcpServer.auth.defaultPermissions`）：仅在 `bearerTokens` 和 `oauth` 都为 `false` 时生效，初始为空（不公开任何工具）。在此模式下，客户端发送的令牌会被忽略，且两者都关闭时无法运行隧道。

只要开启了 `bearerTokens` 或 `oauth` 中的任意一项，缺失、未知或已撤销的令牌都会返回 `401`，绝不会回退到 `defaultPermissions`。每台 daemon 最多同时保存 200 条凭证（Bearer 令牌与 OAuth 登录合计）。关闭某个开关时已保存的凭证会被保留，重新开启后可恢复生效。

### 访问权限预设 {#access-presets}

令牌、OAuth 批准记录和批准码在创建时都会展开为明确的 [daemon 权限](/docs/server/access-and-permissions)并保存，因此后续调整预设不会扩大既有凭证的权限。

| 预设 | 键名          | 授予的权限                                   | 公开工具数 |
| ---- | ------------- | -------------------------------------------- | ---------- |
| 只读 | `read`        | `daemon.read`、`workspace.read`              | 14         |
| 编排 | `orchestrate` | 追加 `workspace.write`                       | 27         |
| 完全 | `full`        | 追加 `workspace.manage`、`automation.manage` | 40         |

### 连接客户端 {#connect-a-client}

1. 打开 **设置 → 主机 → MCP 服务器**，开启 **启用 MCP 服务器**。
2. 选择 **连接客户端** 并选择你的应用。为本地应用开启 **Bearer 令牌** 时，指南会创建一个令牌并自动填入配置片段。

内置设置指南支持以下客户端：

- **云端客户端（OAuth，需要隧道或自定义 URL）**：Claude、ChatGPT、Poke 和 Grok Bot。
- **本地客户端（Bearer 令牌或 OAuth）**：Claude Code、Codex、Cursor、OpenClaw、Hermes Agent 和其他 MCP 客户端。

使用 Bearer 令牌连接 Claude Code：

```bash
claude mcp add --transport http paseo http://127.0.0.1:6767/mcp --header 'Authorization: Bearer <token>'
```

对于 Codex，请把令牌保存在环境变量中，避免写入 `config.toml`（同时将 `PASEO_MCP_TOKEN` 添加到你的 shell 配置文件中）：

```bash
export PASEO_MCP_TOKEN='<token>'
codex mcp add paseo --url http://127.0.0.1:6767/mcp --bearer-token-env-var PASEO_MCP_TOKEN
```
