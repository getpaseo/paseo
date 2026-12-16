---
title: MCP 参考
description: Agent 用来管理 Agent、工作区、脚本、终端和定时任务的 Paseo 工具参考。
nav: MCP 参考
---

# MCP 参考 {#mcp-reference}

[启用 Paseo 工具](/docs/orchestration#get-started)，让 Agent 获得这套工具目录。用自然语言说明想要的结果，或者使用下面的工具接口。

## 配置 {#configuration}

| 设置                                 | 默认值  | 用途                                        |
| ------------------------------------ | ------- | ------------------------------------------- |
| `daemon.tools.enabled`               | `true`  | 让 Paseo 启动的 Agent 可以使用它的工具。    |
| `daemon.tools.groups.orchestration`  | `true`  | 主机、工作区、Agent、Provider、脚本和终端。 |
| `daemon.tools.groups.schedules`      | `true`  | 计划任务和心跳。                            |
| `daemon.tools.groups.changeRequests` | `true`  | 监控 Pull Request 和 Merge Request。        |
| `daemon.tools.groups.browser`        | `false` | [浏览器自动化](/docs/browser)。             |

在应用中，打开 **设置 → 主机 → 工具与提示词**。开启 **启用工具**，然后展开它来开关各个工具组。插件提供的工具同样受 **启用工具** 控制。

根据 Provider 的不同，Paseo 通过其原生工具接口或 MCP 提供工具，能力是相同的。修改工具设置后，请启动新的 Agent 或重新加载已有的 Agent。

对于 Claude，Paseo 通过 Claude Agent SDK 在进程内提供内置工具，因此旧版 Claude Code 无需额外配置即可使用。由 Paseo 注入的外部 HTTP 或 stdio MCP 服务器（例如自定义或插件 MCP 服务器）要求 Claude Code `2.1.326` 或更高版本；在旧版二进制文件上，Paseo 会在会话中发出警告并跳过这些外部服务器，同时继续保留 Paseo 内置工具以及 Claude Code 自身的 `.mcp.json`。

如果没有 `daemon.tools`，Paseo 会读取旧的 `daemon.mcp.injectIntoAgents` 和 `daemon.browserTools.enabled` 设置。

## 按 Provider 限制 Paseo 工具 {#limit-paseo-tools-by-provider}

当不同的 Agent 配置应获得不同的 Paseo 工具时，请使用 Provider 策略。保持 `daemon.tools.enabled` 开启，然后在你启动所用的确切 Provider ID 上添加 `paseoTools`：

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

编辑 `~/.paseo/config.json` 后运行 `paseo reload`，然后启动新的 Agent 或重新加载已有的 Agent。正在运行的会话保留它启动时得到的工具目录。

省略 `paseoTools` 会启用完整的工具目录。把 `enabled` 设为 `false` 会移除整个目录，在 `disabledTools` 中列出确切的工具 ID 则只移除所选的工具。自定义配置不会从 `extends` 继承这一策略；请为每个自定义 Provider ID 分别配置。

Agent 可以用自己的 `paseoTools` 收窄其 Provider 的策略，它在创建 Agent 时设置，例如由插件的 [`agent.create.before`](/docs/plugins/hooks#agentcreatebefore) hook 设置。字段相同。任一策略都可以移除整个目录，两者的 `disabledTools` 会合并，所以 Agent 永远不会得到其 Provider 已移除的工具。Paseo 自己的辅助 Agent（撰写提交信息、拉取请求文本和工作区名称）运行时会移除整个目录。

浏览器工具仍然需要开启 `browser` 工具组并连接一个浏览器主机。仅用于语音的 `speak` 工具不受此策略控制。

这项设置限制的是呈现给 Agent 的工具目录。对于可以通过 shell 访问主机的 Agent，它不是安全边界。

## 连接其他 MCP 客户端 {#connect-other-mcp-clients}

MCP 服务器通过 HTTP 为 Paseo 之外的客户端提供相同的顶层工具，例如 Claude Code、Codex、Cursor 或脚本。它默认关闭。

1. 在应用中打开 **设置 → 主机 → MCP 服务器**，开启 **启用 MCP 服务器**。
2. 选择 **连接应用**，然后选择客户端。设置指南会显示 MCP URL 以及命令或配置项。开启 **要求令牌** 时，它会创建令牌并自动填入。

服务器挂载在 daemon 的 HTTP 地址 `/mcp` 上（默认为 `http://127.0.0.1:6767/mcp`）。在 daemon 端口上，`/mcp/agents` 作为 `/mcp` 的别名提供相同的认证与工具，以兼容已有客户端配置。使用 **隧道** 添加公网 HTTPS 地址；如果你自己的反向代理转发到 daemon，请设置 **公共 URL**。如果反向代理转发自身的 `Host` 请求头，请在 `config.json` 的 `daemon.hostnames` 中添加该主机名。隧道仅暴露 MCP 服务器，并且需要开启 **要求令牌** 或 **允许应用登录**。

客户端只能看到其访问权限允许的工具：

| 访问权限 | 新增                                 |
| -------- | ------------------------------------ |
| 只读     | 主机、工作区和 Agent。               |
| 编排     | 启动 Agent 并向其发送提示词。        |
| 完全     | 创建和归档工作区，以及管理定时任务。 |

工具与提示词中的 **启用工具** 不会改变此列表。只供 Paseo 自身 Agent 使用的工具，例如 heartbeat、语音和浏览器工具，永远不会出现。

### 令牌 {#tokens}

**要求令牌** 默认开启。每个客户端发送在 Paseo 中创建的令牌 `Authorization: Bearer <token>`，并获得该令牌的访问权限。Paseo 只显示一次令牌，并只保存其哈希。**撤销** 会在下一次请求时终止该令牌的访问。

Claude Code：

```bash
claude mcp add --transport http paseo http://127.0.0.1:6767/mcp --header 'Authorization: Bearer <token>'
```

Codex 从环境变量读取令牌，因此令牌不会写入 `config.toml`：

```bash
export PASEO_MCP_TOKEN='<token>'
codex mcp add paseo --url http://127.0.0.1:6767/mcp --bearer-token-env-var PASEO_MCP_TOKEN
```

也请在 shell 配置文件中设置 `PASEO_MCP_TOKEN`。缺少该变量时，Codex 只会报告 `MCP server unavailable … initialization failed`。

### 登录 {#sign-in}

对于无法发送你粘贴的令牌的应用，例如 Claude、ChatGPT、Poke 和 Grok，请开启 **允许应用登录**。它可以与 **要求令牌** 同时开启，也可以单独开启。

1. 在应用中添加 MCP URL。应用会在浏览器中打开 Paseo 登录页面，页面上显示一个代码。
2. Paseo 会在连接到该主机的每台设备上请你批准这次登录。确认显示的代码相同，选择访问权限，然后选择 **批准**。
3. 浏览器返回应用，应用即可使用 Paseo 工具。

设置会列出每个已登录的应用，标记为 **已登录**，并显示其浏览器返回的地址。**撤销** 会终止它的访问。如果你关闭了提示，这次登录会在 **等待批准** 下保留 3 分钟，选择 **查看** 可以再次打开。

身边没有 Paseo 应用？在设置中选择 **创建批准码**。在登录页面上选择 **Enter an approval code** 并输入该代码。一个批准码只能批准一次登录，10 分钟后过期。

在云端运行的应用通过互联网访问 Paseo，因此需要 HTTPS 地址。它们的设置指南使用 **公共 URL**；未设置公共 URL 时使用隧道 URL。隧道重启后地址会变化，用旧地址保存的应用需要重新连接。

**要求令牌** 和 **允许应用登录** 都关闭时，任何能访问 MCP URL 的客户端，无论是否带令牌，都获得 **默认访问权限**。令牌既不会扩大也不会缩小该权限。**默认访问权限** 初始为无，不暴露任何工具。两者都关闭时无法使用隧道。

## 心智模型 {#mental-model}

工作区决定工作在哪里进行；Agent 的父子关系决定工作归谁所有。

- 不带 `workspaceId` 调用 `create_agent` 的 Agent，会在它自己的工作区中得到一个子 Agent。
- 传入 `workspaceId` 会把子 Agent 放到另一个工作区，但不会让它脱离父 Agent。
- 没有工作区的顶层 MCP 调用方会得到一个新的本地工作区。
- 需要 worktree 隔离、特定分支或 Pull Request 检出时，请先创建工作区。

MCP 不提供解除 Agent 父子关系的工具。解除关系是用户在应用或 CLI 中手动执行的操作。

## 工具 {#tools}

### Agent {#agents}

| 工具                       | 功能                                                                                                                                                                                                                                                                                                                                                |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create_agent`             | 创建 Agent，可用 `workspaceId` 把它放到已有的工作区。用 `initialPrompt` 开始工作；不等待完成就返回。传入 `detached: true` 可创建无父子关系的独立 Agent；`subscribe` 控制持久生命周期订阅（附属子 Agent 默认 `true`，独立 Agent 默认 `false`）。`background: true` 会把它从标签页、默认列表、你的子 Agent 列表和通知中隐藏；省略时继承你自己的设置。 |
| `send_agent_prompt`        | 用 `agentId` 和 `prompt` 发送提示词；不等待完成就返回，且不改变现有订阅（返回 `subscribed: true \| false`）。由 Agent 发送时，除非 `activeTurnBehavior` 是 `steer` 或 `interrupt`，提示词会等到正在进行的轮次结束。                                                                                                                                 |
| `subscribe_agent`          | 创建对另一个 Agent 的持久订阅，在其完全空闲（无后台任务或 PR 监听）、出错、需要输入或在活跃状态下关闭时接收通知。                                                                                                                                                                                                                                   |
| `unsubscribe_agent`        | 取消对另一个 Agent 的持久订阅（幂等）。                                                                                                                                                                                                                                                                                                             |
| `list_agent_subscriptions` | 列出当前 Agent 活跃的持久订阅。                                                                                                                                                                                                                                                                                                                     |
| `get_agent_status`         | 返回 Agent 的最新快照。                                                                                                                                                                                                                                                                                                                             |
| `list_agents`              | 以紧凑行形式跨主机列出 Agent（受 `limit` 限制，默认 `20`，最大 `100`，返回 `totalCount` 和 `hasMore`）。支持按 `query`、`workspaceId`、`cwd`、`statuses`、`labels`、`includeArchived` 或 `includeBackground: true` 过滤。省略 `cwd` 时搜索整台主机，且已移除 `sinceHours`。                                                                         |
| `cancel_agent`             | 中止 Agent 当前的运行，但保留该 Agent。                                                                                                                                                                                                                                                                                                             |
| `archive_agent`            | 软删除 Agent，并把它从活动列表中移除。                                                                                                                                                                                                                                                                                                              |
| `kill_agent`               | 永久终止 Agent 会话。                                                                                                                                                                                                                                                                                                                               |
| `update_agent`             | 更新 Agent 的名称、标签或运行时设置，例如模式、模型、思考选项和功能。                                                                                                                                                                                                                                                                               |
| `get_agent_activity`       | 以整理后的摘要返回 Agent 最近的时间线条目。                                                                                                                                                                                                                                                                                                         |
| `set_agent_mode`           | 切换 Agent 的会话模式。                                                                                                                                                                                                                                                                                                                             |

由 Paseo Agent 创建的附属子 Agent 默认开启持久订阅（`subscribe: true`），会在其完全空闲、出错、需要权限或在活跃时关闭时发送通知；可传 `subscribe: false` 或调用 `unsubscribe_agent` 取消订阅，或调用 `subscribe_agent` 订阅其他 Agent。外部 MCP 客户端使用 `get_agent_status` 和 `get_agent_activity` 查看结果。

### 工作区 {#workspaces}

| 工具                | 功能                                                                                                                                                                                                                                                                      |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create_workspace`  | 创建本地工作区或使用 worktree 隔离的工作区，可选附带初始 `metadata`。worktree 可以从某个分支分出、检出一个分支或一个 PR。`background: true` 会把它从默认列表和侧边栏中隐藏，同时保留历史记录和按 ID 访问。省略时继承调用方 Agent 工作区的设置；没有调用方时默认为 false。 |
| `list_workspaces`   | 以紧凑行形式列出活动工作区，不包含内联 `metadata`（受 `limit` 限制，默认 `20`，最大 `100`，返回 `totalCount` 和 `hasMore`）。支持按 `query`、`projectId`、`cwd` 或 `includeBackground: true` 过滤。                                                                       |
| `inspect_workspace` | 返回单个工作区的完整详情，包括 `metadata`、分支、标签、状态和时间戳。在本地主机上省略 `workspaceId` 可查看当前工作区。                                                                                                                                                    |
| `update_workspace`  | 更新当前或指定工作区的 `title`（传 `null` 清除）和/或结构化 `metadata`（顶层键替换，传 `null` 删除该键）。                                                                                                                                                                |
| `rename_workspace`  | 修改当前或指定工作区在界面上显示的名称。                                                                                                                                                                                                                                  |
| `archive_workspace` | 归档工作区及其拥有的会话。                                                                                                                                                                                                                                                |

对于 worktree 隔离，`create_workspace` 接受与应用中相同的常用选择：从某个基础分支分出、检出一个已有分支，或检出一个 Pull Request。worktree 仍然是工作区生命周期的实现细节。

工作区的 `metadata` 在字符串键下存储任意 JSON 值，并在 daemon 重启后保留。常见键包括 `issues`（issue URL 或引用数组）以及 `body`、`summary` 或 `notes`，也可以添加工作流所需的任意自定义键。在 `update_workspace` 中将某个键设为 `null` 即可移除它。

### 工作区脚本 {#workspace-scripts}

这些工具管理在工作区的 `paseo.json` 中配置的脚本。每个工具都需要显式的 `workspaceId`；启动和停止还需要已配置的 `scriptName`。

| 工具                     | 功能                                                                  |
| ------------------------ | --------------------------------------------------------------------- |
| `list_workspace_scripts` | 列出已配置的脚本及其生命周期、终端、端口、代理 URL 和健康状态元数据。 |
| `start_workspace_script` | 通过 Paseo 的托管启动器启动已配置的脚本。                             |
| `stop_workspace_script`  | 通过受监管的终端停止正在运行的脚本。                                  |

`paseo.json` 的配置见 [Git worktree](/docs/worktrees#scripts-and-services)。

### 终端 {#terminals}

| 工具                 | 功能                                       |
| -------------------- | ------------------------------------------ |
| `list_terminals`     | 列出某个工作目录或所有工作目录的终端会话。 |
| `create_terminal`    | 为某个工作目录创建终端会话。               |
| `kill_terminal`      | 结束终端会话。                             |
| `capture_terminal`   | 捕获终端会话的纯文本输出。                 |
| `send_terminal_keys` | 向终端会话发送文本或特殊按键标记。         |

### 定时任务与 heartbeat {#schedules-and-heartbeats}

两者使用相同的 cron 引擎，但接口有意设计得不同。

| 工具                | 功能                                                      |
| ------------------- | --------------------------------------------------------- |
| `create_schedule`   | 创建一个 cron 定时任务，每次运行都启动一个新的 Agent。    |
| `list_schedules`    | 列出 daemon 管理的新建 Agent 定时任务。                   |
| `inspect_schedule`  | 查看定时任务及其运行历史。                                |
| `pause_schedule`    | 暂停一个活动的定时任务。                                  |
| `resume_schedule`   | 恢复一个已暂停的定时任务。                                |
| `update_schedule`   | 修改定时任务的 cron、提示词、Agent 设置、限制或其他设置。 |
| `schedule_logs`     | 返回定时任务最近的运行及输出。                            |
| `run_schedule_once` | 启动一次新建 Agent 的定时任务运行，不改变它的 cron。      |
| `delete_schedule`   | 永久删除一个新建 Agent 的定时任务。                       |
| `create_heartbeat`  | 向当前 Agent 发送一段由 cron 驱动的周期性提示词。         |
| `delete_heartbeat`  | 删除当前 Agent 的某个 heartbeat。                         |

MCP heartbeat 是临时的：只能创建或删除。要修改一个 heartbeat，请删除它并创建一个替代的。暂停、恢复、更新、查看、日志和单次运行只适用于新建 Agent 的定时任务。

默认情况下，新建 Agent 的定时任务每次运行结束时都会归档其工作区。向 `create_schedule` 或 `update_schedule` 传入 `archiveOnFinish: false`，即可[让之后的运行工作区保持活跃](/docs/schedules#keep-run-workspaces)；它对应应用中的 **Archive on finish** 选项。

### Agent 配置 {#agent-profiles}

| 工具            | 功能                                                                          |
| --------------- | ----------------------------------------------------------------------------- |
| `list_profiles` | 返回主机上保存的 Agent 配置，包括它们的说明和启动设置。没有配置时返回空列表。 |

委派之前，请阅读每个配置的 `notes`，选择用户指定的配置或适合该任务的配置。设置方法和说明示例见 [Agent 配置](/docs/agent-profiles)。

`create_agent` 没有配置参数，并且需要 `provider/model` 组合。如果配置中没有模型，请先对其 Provider 调用 `list_models`，为任务选择一个可用的模型再启动。把所选配置的值应用到启动请求中：

| 配置字段                    | `create_agent` 字段                                            |
| --------------------------- | -------------------------------------------------------------- |
| `provider` 和可选的 `model` | `provider`，格式为 `provider/model`，使用保存的或发现的模型 ID |
| `modeId`                    | `settings.modeId`                                              |
| `thinkingOptionId`          | `settings.thinkingOptionId`                                    |
| `systemPrompt`              | `settings.systemPrompt`                                        |
| `options`                   | `settings.features`                                            |
| `notes`                     | 供编排者选择时参考；任务放在 `initialPrompt` 中                |

省略不存在的可选设置。如果没有合适的配置，请用 Provider 发现来选择可用的设置。

### Provider {#providers}

| 工具               | 功能                                        |
| ------------------ | ------------------------------------------- |
| `list_providers`   | 列出已配置的 Agent Provider、可用性和模式。 |
| `list_models`      | 列出某个 Agent Provider 的模型。            |
| `inspect_provider` | 查看精简的 Provider 能力和草稿功能设置。    |

### 权限 {#permissions}

| 工具                       | 功能                                |
| -------------------------- | ----------------------------------- |
| `list_pending_permissions` | 返回所有 Agent 中待处理的权限请求。 |
| `respond_to_permission`    | 批准或拒绝一个待处理的权限请求。    |

### 浏览器 {#browser}

浏览器自动化需要主动开启，它会添加用于打开标签页、读取页面、点击、输入和截图的工具。见[浏览器工具参考](/docs/browser-tools)。

### 语音 {#voice}

| 工具    | 功能                                                           |
| ------- | -------------------------------------------------------------- |
| `speak` | 通过 daemon 管理的语音输出朗读文本。仅在启用语音的会话中可用。 |
