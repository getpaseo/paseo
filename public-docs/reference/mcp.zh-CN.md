---
title: MCP 工具
description: 全部 71 个内置 Paseo MCP 工具的作用域、参数、默认值与浏览器错误码的完整参考。
nav: MCP 工具
order: 71
category: References
---

# MCP 工具

Paseo 全部 71 个内置工具的完整参考，分为两个作用域：

- **`both`（40 个工具）**：对 Paseo 内部运行的 Agent 以及外部 `/mcp` 客户端均可用（受客户端访问权限预设和 daemon 工具组配置限制）。
- **`agent`（31 个工具）**：仅对 Paseo 内部运行的 Agent 可用（订阅、heartbeat、变更请求监听、语音和浏览器自动化）。

关于配置、Provider 策略、Bearer Token 和 OAuth，请参阅 [MCP 服务器](/docs/mcp)；关于启用浏览器自动化，请参阅 [浏览器](/docs/browser)。

## 主机、Provider 与配置方案 {#hosts-providers-and-profiles}

:::entry[`list_hosts` — 发现本地与已连接主机 {#list_hosts}]
**作用域**：`both` · **分组**：`orchestration` · **权限**：`daemon.read`

返回当前主机及所有已注册目标主机及其 `serverId`，供跨主机工具使用（`create_workspace`、`list_workspaces`、`inspect_workspace`、`update_workspace`、`create_agent`、`send_agent_prompt`、`get_agent_status`、`get_agent_activity`、`list_agents`、`subscribe_agent` 和 `unsubscribe_agent`）。无参数。
:::

:::entry[`list_providers` — 列出已配置的 Agent Provider {#list_providers}]
**作用域**：`both` · **分组**：`orchestration` · **权限**：`daemon.read`

列出已配置的 Agent Provider、可用状态及支持的运行模式。无参数。
:::

:::entry[`list_models` — 列出 Provider 的可用模型 {#list_models}]
**作用域**：`both` · **分组**：`orchestration` · **权限**：`daemon.read`

列出指定 Provider 的可用模型与思考选项。

| 参数       | 类型     | 必填 | 说明                                                |
| ---------- | -------- | ---- | --------------------------------------------------- |
| `provider` | `string` | 是   | Provider ID（例如 `claude`、`codex`、`opencode`）。 |

:::

:::entry[`list_profiles` — 列出已保存的 Agent 配置方案 {#list_profiles}]
**作用域**：`both` · **分组**：`orchestration` · **权限**：`daemon.read`

返回主机已保存的 Agent 配置方案（`profiles`），包含备注与启动设置。当主机启用用量上报时，还会包含以 Report ID 为键的顶层 `usage` 映射，并在匹配的配置方案上附带 `usageReportIds`。

| 参数      | 类型      | 必填 | 说明                                                                                                                        |
| --------- | --------- | ---- | --------------------------------------------------------------------------------------------------------------------------- |
| `compact` | `boolean` | 否   | 仅返回 `id`、`name`、`provider`、`model`、`modeId`、`thinkingOptionId`、`notes` 与 `usageReportIds`，不含系统提示词与选项。 |

将选定配置方案的 `id` 作为 `profileId` 传给 `create_agent`。主机会应用该配置方案的 Provider、模型、模式、思考选项、系统提示词与选项。`notes` 是供编排 Agent 选择方案的指引。

:::

:::entry[`inspect_provider` — 检查 Provider 能力与草稿特性 {#inspect_provider}]
**作用域**：`both` · **分组**：`orchestration` · **权限**：`daemon.read`

返回指定 Provider 或 `provider/model` 的精简能力信息、运行模式及草稿特性控件。

| 参数       | 类型     | 必填         | 说明                                                                 |
| ---------- | -------- | ------------ | -------------------------------------------------------------------- |
| `provider` | `string` | 是           | Provider ID 或 `provider/model`（例如 `codex` 或 `codex/gpt-5.4`）。 |
| `cwd`      | `string` | 顶层调用必填 | 用于解析特性可用性的工作目录。在 Agent 作用域中默认为调用方 `cwd`。  |
| `settings` | `object` | 否           | 可选草稿设置：`{ modeId?, model?, thinkingOptionId?, features? }`。  |

:::

## 工作区 {#workspaces}

:::entry[`create_workspace` — 创建工作区 {#create_workspace}]
**作用域**：`both` · **分组**：`orchestration` · **权限**：`workspace.manage`

基于已有本地目录、新的 Paseo 托管 git worktree 或不归属项目的独立 Paseo 托管目录创建工作区。

| 参数           | 类型                                                 | 必填     | 说明                                                                                                                                           |
| -------------- | ---------------------------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `isolation`    | `"local" \| "worktree" \| "managed"`                 | 是       | 工作区底层隔离方式。                                                                                                                           |
| `path`         | `string`                                             | 条件必填 | 本地目录或源 git 仓库。在 Agent 作用域中默认调用方 `cwd`；顶层 `local`（以及未指定 `projectId` 的 `worktree`）必填。`managed` 模式下禁止传入。 |
| `projectId`    | `string`                                             | 否       | 归属的已有项目 ID。`managed` 模式下禁止传入。                                                                                                  |
| `title`        | `string`                                             | 否       | 用户可见的工作区标题。                                                                                                                         |
| `background`   | `boolean`                                            | 否       | 在默认列表和侧边栏中隐藏工作区。省略时继承调用方工作区可见性；无调用方时默认为 `false`。                                                       |
| `mode`         | `"branch-off" \| "checkout-branch" \| "checkout-pr"` | 否       | worktree 创建模式（需要 `isolation: "worktree"`）。默认 `"branch-off"`。                                                                       |
| `worktreeSlug` | `string`                                             | 否       | 托管 worktree 的路径 slug（需要 `isolation: "worktree"`）。                                                                                    |
| `branchName`   | `string`                                             | 否       | `mode: "branch-off"` 时的新分支名。                                                                                                            |
| `baseBranch`   | `string`                                             | 否       | `mode: "branch-off"` 的基础引用，默认仓库默认分支。裸分支名优先解析远端（`origin/<name>`）；传入 `refs/heads/<name>` 可基于本地提交创建。      |
| `branch`       | `string`                                             | 条件必填 | 已有分支名。`mode` 为 `"checkout-branch"` 时必填。                                                                                             |
| `prNumber`     | `integer`                                            | 条件必填 | 正整数 PR/MR 编号。`mode` 为 `"checkout-pr"` 时必填。                                                                                          |
| `forge`        | `string`                                             | 否       | `mode: "checkout-pr"` 的代码托管平台，默认继承源仓库。                                                                                         |
| `metadata`     | `Record<string, unknown>`                            | 否       | 初始可 JSON 序列化的元数据键（`null` 值会被省略）。                                                                                            |
| `serverId`     | `string`                                             | 否       | 来自 `list_hosts` 的目标主机 ID；省略表示当前主机。                                                                                            |

:::

:::entry[`list_workspaces` — 列出活跃工作区 {#list_workspaces}]
**作用域**：`both` · **分组**：`orchestration` · **权限**：`workspace.read`

以精简摘要列出活跃工作区（不含内联 `metadata`），返回 `{ workspaces, totalCount, hasMore }`。

| 参数                | 类型      | 必填 | 说明                                                       |
| ------------------- | --------- | ---- | ---------------------------------------------------------- |
| `query`             | `string`  | 否   | 按名称、标题、分支、项目、路径、ID、标签和元数据排序检索。 |
| `projectId`         | `string`  | 否   | 按精确项目 ID 筛选。                                       |
| `cwd`               | `string`  | 否   | 按精确路径或子目录路径筛选（支持展开 `~`）。               |
| `includeBackground` | `boolean` | 否   | 是否包含后台工作区。默认 `false`。                         |
| `limit`             | `integer` | 否   | 最大返回数量（`1..100`）。默认 `20`。                      |
| `serverId`          | `string`  | 否   | 来自 `list_hosts` 的目标主机 ID；省略表示当前主机。        |

:::

:::entry[`inspect_workspace` — 查看单个工作区详情 {#inspect_workspace}]
**作用域**：`both` · **分组**：`orchestration` · **权限**：`workspace.read`

返回单个活跃工作区的完整信息，包括 `metadata`、分支、标签、状态与时间戳。

| 参数          | 类型     | 必填         | 说明                                                               |
| ------------- | -------- | ------------ | ------------------------------------------------------------------ |
| `workspaceId` | `string` | 顶层调用必填 | 要查看的工作区 ID。在 Agent 作用域本地调用时省略可查看当前工作区。 |
| `serverId`    | `string` | 否           | 来自 `list_hosts` 的目标主机 ID；省略表示当前主机。                |

:::

:::entry[`update_workspace` — 更新工作区标题与元数据 {#update_workspace}]
**作用域**：`both` · **分组**：`orchestration` · **权限**：`workspace.manage`

更新工作区的 `title` 和/或结构化 `metadata`。`title` 与 `metadata` 至少提供其一。

| 参数          | 类型                      | 必填         | 说明                                                                                           |
| ------------- | ------------------------- | ------------ | ---------------------------------------------------------------------------------------------- |
| `workspaceId` | `string`                  | 顶层调用必填 | 要更新的工作区 ID。在 Agent 作用域省略时更新当前工作区。                                       |
| `title`       | `string \| null`          | 否           | 新标题，传入 `null` 清除标题并恢复推导名称。                                                   |
| `metadata`    | `Record<string, unknown>` | 否           | 顶层 JSON 补丁：键替换原值，`null` 删除该键。常用键包括 `issues`、`body`、`summary`、`notes`。 |
| `serverId`    | `string`                  | 否           | 来自 `list_hosts` 的目标主机 ID；省略表示当前主机。                                            |

:::

:::entry[`rename_workspace` — 重命名工作区 {#rename_workspace}]
**作用域**：`both` · **分组**：`orchestration` · **权限**：`workspace.manage`

设置工作区对用户可见的标题。

| 参数          | 类型     | 必填         | 说明                                                         |
| ------------- | -------- | ------------ | ------------------------------------------------------------ |
| `workspaceId` | `string` | 顶层调用必填 | 要重命名的工作区 ID。在 Agent 作用域省略时重命名当前工作区。 |
| `title`       | `string` | 是           | 非空的新工作区标题。                                         |

:::

:::entry[`archive_workspace` — 归档工作区 {#archive_workspace}]
**作用域**：`both` · **分组**：`orchestration` · **权限**：`workspace.manage`

归档工作区及其会话。若归档会中断工作或删除无法恢复的改动，且未传入 `force: true`，将返回 `blocked: true` 与 `warnings` 而不执行任何修改。

| 参数          | 类型      | 必填 | 说明                                           |
| ------------- | --------- | ---- | ---------------------------------------------- |
| `workspaceId` | `string`  | 是   | 要归档的工作区 ID。                            |
| `force`       | `boolean` | 否   | 即使安全检查存在警告也强制归档。默认 `false`。 |

:::

## Agent {#agents}

:::entry[`create_agent` — 创建并启动 Agent {#create_agent}]
**作用域**：`both` · **分组**：`orchestration` · **权限**：`workspace.write`

创建 Agent 并异步启动首轮任务（不等待完成即返回）。在 Agent 作用域中省略 `workspaceId` 会将其作为子 Agent 放入当前工作区；在顶层作用域省略 `workspaceId` 会新建一个本地工作区。

| 参数            | 类型                     | 必填                      | 说明                                                                                                                                                      |
| --------------- | ------------------------ | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `title`         | `string`                 | 是                        | 简短描述性标题（1–60 个字符）。                                                                                                                           |
| `provider`      | `string`                 | 未设置 `profileId` 时必填 | `provider/model` 对（例如 `codex/gpt-5.4`）。与 `profileId` 同用时可更换模型，但必须是该配置方案的 Provider。                                             |
| `profileId`     | `string`                 | 否                        | `list_profiles` 返回的配置方案 `id`。显式的 `settings` 会覆盖配置方案。若配置方案与 `provider` 都未指定模型则报错。不支持在其他主机上启动（`serverId`）。 |
| `initialPrompt` | `string`                 | 是                        | 创建后立即执行的首条任务提示词。                                                                                                                          |
| `workspaceId`   | `string`                 | 否                        | 已有工作区 ID。                                                                                                                                           |
| `labels`        | `Record<string, string>` | 否                        | 要设置在 Agent 上的标签。                                                                                                                                 |
| `settings`      | `object`                 | 否                        | 初始运行时设置：`{ modeId?, thinkingOptionId?, features?, systemPrompt? }`。                                                                              |
| `background`    | `boolean`                | 否                        | 在标签页、默认列表、子 Agent 轨道与通知中隐藏。省略时继承调用方可见性。                                                                                   |
| `detached`      | `boolean`                | 否                        | Agent 作用域：创建无父级关联、不随父级级联归档的独立 Agent。默认 `false`；设为 `true` 会将 `subscribe` 默认值翻转为 `false`。                             |
| `subscribe`     | `boolean`                | 否                        | Agent 作用域：创建持久生命周期订阅。附加子 Agent 默认 `true`，`detached: true` 或顶层作用域默认 `false`。                                                 |
| `serverId`      | `string`                 | 否                        | 来自 `list_hosts` 的目标主机 ID；省略表示当前主机。                                                                                                       |

:::

:::entry[`send_agent_prompt` — 向 Agent 发送提示词 {#send_agent_prompt}]
**作用域**：`both` · **分组**：`orchestration` · **权限**：`workspace.write`

向已有 Agent 发送提示词并立即返回，不修改现有订阅（返回 `subscribed: true | false`）。

| 参数                 | 类型                                | 必填 | 说明                                                                                                                                                                                                |
| -------------------- | ----------------------------------- | ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agentId`            | `string`                            | 是   | 完整 Agent UUID 或唯一 ID 前缀。                                                                                                                                                                    |
| `prompt`             | `string`                            | 是   | 要发送的提示词文本。                                                                                                                                                                                |
| `sessionMode`        | `string`                            | 否   | 执行该提示词前可选切换的运行模式 ID。                                                                                                                                                               |
| `activeTurnBehavior` | `"steer" \| "queue" \| "interrupt"` | 否   | 对方正在执行轮次时的投递行为。Agent 作用域默认 `"steer"`（若 Provider 不支持 steer 则回退 `"queue"`）；顶层作用域默认 `"interrupt"`（若 Provider 不支持 steer，`"steer"` 会回退为 `"interrupt"`）。 |
| `serverId`           | `string`                            | 否   | 来自 `list_hosts` 的目标主机 ID；省略表示当前主机。                                                                                                                                                 |

:::

:::entry[`subscribe_agent` — 订阅 Agent 生命周期更新 {#subscribe_agent}]
**作用域**：`agent` · **分组**：`orchestration` · **权限**：`workspace.read`

创建或保持对另一个 Agent 的持久订阅，在其稳定结束（空闲且无活跃后台工作或 PR 监听）、出错、需要输入或在活跃状态下关闭时收到通知。幂等；Agent 不能订阅自身。

| 参数       | 类型     | 必填 | 说明                                                |
| ---------- | -------- | ---- | --------------------------------------------------- |
| `agentId`  | `string` | 是   | 完整 Agent UUID 或唯一 ID 前缀。                    |
| `serverId` | `string` | 否   | 来自 `list_hosts` 的目标主机 ID；省略表示当前主机。 |

:::

:::entry[`unsubscribe_agent` — 取消 Agent 订阅 {#unsubscribe_agent}]
**作用域**：`agent` · **分组**：`orchestration` · **权限**：`workspace.read`

移除调用方对另一个 Agent 的持久订阅。幂等；即使未订阅或目标主机离线也会成功。

| 参数       | 类型     | 必填 | 说明                                                |
| ---------- | -------- | ---- | --------------------------------------------------- |
| `agentId`  | `string` | 是   | 完整 Agent UUID 或唯一 ID 前缀。                    |
| `serverId` | `string` | 否   | 来自 `list_hosts` 的目标主机 ID；省略表示当前主机。 |

:::

:::entry[`list_agent_subscriptions` — 列出活跃的 Agent 订阅 {#list_agent_subscriptions}]
**作用域**：`agent` · **分组**：`orchestration` · **权限**：`workspace.read`

列出调用方 Agent 在所有主机上拥有的全部活跃持久订阅。无参数。
:::

:::entry[`get_agent_status` — 获取 Agent 快照 {#get_agent_status}]
**作用域**：`both` · **分组**：`orchestration` · **权限**：`workspace.read`

返回 `{ status, snapshot }`，包含生命周期状态、能力、后台工作、`waitingOn` 与待处理权限。

| 参数       | 类型     | 必填 | 说明                                                |
| ---------- | -------- | ---- | --------------------------------------------------- |
| `agentId`  | `string` | 是   | 完整 Agent UUID 或唯一 ID 前缀。                    |
| `serverId` | `string` | 否   | 来自 `list_hosts` 的目标主机 ID；省略表示当前主机。 |

:::

:::entry[`get_agent_activity` — 获取整理后的 Agent 时间线摘要 {#get_agent_activity}]
**作用域**：`both` · **分组**：`orchestration` · **权限**：`workspace.read`

返回近期时间线条目的整理摘要（`{ agentId, updateCount, currentModeId, content }`）。

| 参数       | 类型     | 必填 | 说明                                                |
| ---------- | -------- | ---- | --------------------------------------------------- |
| `agentId`  | `string` | 是   | 完整 Agent UUID 或唯一 ID 前缀。                    |
| `limit`    | `number` | 否   | 可选最多返回的活动条数（最近优先）。                |
| `serverId` | `string` | 否   | 来自 `list_hosts` 的目标主机 ID；省略表示当前主机。 |

:::

:::entry[`list_agents` — 列出主机上的 Agent {#list_agents}]
**作用域**：`both` · **分组**：`orchestration` · **权限**：`workspace.read`

按关注优先级以精简行列出 Agent，返回 `{ agents, totalCount, hasMore }`。

| 参数                | 类型                                                                  | 必填 | 说明                                                                 |
| ------------------- | --------------------------------------------------------------------- | ---- | -------------------------------------------------------------------- |
| `query`             | `string`                                                              | 否   | 按标题、ID、路径、工作区名、分支、项目和 `provider/model` 排序检索。 |
| `workspaceId`       | `string`                                                              | 否   | 按精确工作区 ID 筛选。                                               |
| `cwd`               | `string`                                                              | 否   | 按精确路径或子目录路径筛选（支持展开 `~`）。                         |
| `statuses`          | `Array<"initializing" \| "idle" \| "running" \| "error" \| "closed">` | 否   | 按生命周期状态筛选。                                                 |
| `labels`            | `Record<string, string>`                                              | 否   | 按精确标签键值对筛选。                                               |
| `includeArchived`   | `boolean`                                                             | 否   | 是否包含已归档 Agent。默认 `false`。                                 |
| `includeBackground` | `boolean`                                                             | 否   | 是否包含后台 Agent 及后台工作区中的 Agent。默认 `false`。            |
| `limit`             | `integer`                                                             | 否   | 最大返回数量（`1..100`）。默认 `20`。                                |
| `serverId`          | `string`                                                              | 否   | 来自 `list_hosts` 的目标主机 ID；省略表示当前主机。                  |

:::

:::entry[`cancel_agent` — 中止 Agent 当前运行 {#cancel_agent}]
**作用域**：`both` · **分组**：`orchestration` · **权限**：`workspace.write`

中止 Agent 当前运行轮次，同时保留该会话以接收后续提示词。

| 参数      | 类型     | 必填 | 说明                             |
| --------- | -------- | ---- | -------------------------------- |
| `agentId` | `string` | 是   | 完整 Agent UUID 或唯一 ID 前缀。 |

:::

:::entry[`archive_agent` — 归档 Agent {#archive_agent}]
**作用域**：`both` · **分组**：`orchestration` · **权限**：`workspace.write`

软删除 Agent（若正在运行会先中断）并将其移出活跃列表。

| 参数      | 类型     | 必填 | 说明                             |
| --------- | -------- | ---- | -------------------------------- |
| `agentId` | `string` | 是   | 完整 Agent UUID 或唯一 ID 前缀。 |

:::

:::entry[`kill_agent` — 永久终止 Agent {#kill_agent}]
**作用域**：`both` · **分组**：`orchestration` · **权限**：`workspace.write`

永久终止 Agent 会话。

| 参数      | 类型     | 必填 | 说明                             |
| --------- | -------- | ---- | -------------------------------- |
| `agentId` | `string` | 是   | 完整 Agent UUID 或唯一 ID 前缀。 |

:::

:::entry[`update_agent` — 更新 Agent 元数据与运行时设置 {#update_agent}]
**作用域**：`both` · **分组**：`orchestration` · **权限**：`workspace.write`

更新 Agent 的显示名称、标签和/或运行时设置。若提供了运行时设置，会先恢复已持久化的 Agent。

| 参数       | 类型                     | 必填 | 说明                                                                                                                                                |
| ---------- | ------------------------ | ---- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agentId`  | `string`                 | 是   | 完整 Agent UUID 或唯一 ID 前缀。                                                                                                                    |
| `name`     | `string`                 | 否   | 更新后的显示名称。                                                                                                                                  |
| `labels`   | `Record<string, string>` | 否   | 要设置在 Agent 上的标签。                                                                                                                           |
| `settings` | `object`                 | 否   | 运行时设置：`{ modeId?, model?: string \| null, thinkingOptionId?: string \| null, features? }`。传入 `null` 可清除 `model` 或 `thinkingOptionId`。 |

:::

:::entry[`set_agent_mode` — 切换 Agent 会话模式 {#set_agent_mode}]
**作用域**：`both` · **分组**：`orchestration` · **权限**：`workspace.write`

切换 Agent 的运行模式（例如 `plan`、`bypassPermissions`、`read-only`、`auto`）。

| 参数      | 类型     | 必填 | 说明                             |
| --------- | -------- | ---- | -------------------------------- |
| `agentId` | `string` | 是   | 完整 Agent UUID 或唯一 ID 前缀。 |
| `modeId`  | `string` | 是   | 目标 Provider 模式 ID。          |

:::

## 权限 {#permissions}

:::entry[`list_pending_permissions` — 列出待处理权限请求 {#list_pending_permissions}]
**作用域**：`both` · **分组**：`orchestration` · **权限**：`workspace.read`

返回所有可见 Agent 的待处理工具权限请求（Agent 调用方仅限其后代 Agent）。无参数。
:::

:::entry[`respond_to_permission` — 批准或拒绝权限请求 {#respond_to_permission}]
**作用域**：`both` · **分组**：`orchestration` · **权限**：`workspace.write`

批准或拒绝待处理的权限请求。Agent 调用方仅能响应后代 Agent 的请求。

| 参数        | 类型     | 必填 | 说明                                                                                                                                                |
| ----------- | -------- | ---- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agentId`   | `string` | 是   | 完整 Agent UUID 或唯一 ID 前缀。                                                                                                                    |
| `requestId` | `string` | 是   | 待处理的权限请求 ID。                                                                                                                               |
| `response`  | `object` | 是   | `{ behavior: "allow", selectedActionId?, updatedInput?, updatedPermissions? }` 或 `{ behavior: "deny", selectedActionId?, message?, interrupt? }`。 |

:::

## 工作区脚本 {#workspace-scripts}

:::entry[`list_workspace_scripts` — 列出已配置的工作区脚本 {#list_workspace_scripts}]
**作用域**：`both` · **分组**：`orchestration` · **权限**：`workspace.read`

列出工作区 `paseo.json` 中声明的脚本与服务，包括生命周期、受管终端 ID、服务端口、活跃隧道和健康状态。

| 参数          | 类型     | 必填 | 说明                    |
| ------------- | -------- | ---- | ----------------------- |
| `workspaceId` | `string` | 是   | 要列出脚本的工作区 ID。 |

:::

:::entry[`start_workspace_script` — 启动工作区脚本 {#start_workspace_script}]
**作用域**：`both` · **分组**：`orchestration` · **权限**：`workspace.write`

通过 Paseo 受管启动器启动 `paseo.json` 中配置的脚本。

| 参数          | 类型     | 必填 | 说明                            |
| ------------- | -------- | ---- | ------------------------------- |
| `workspaceId` | `string` | 是   | 包含该脚本的工作区 ID。         |
| `scriptName`  | `string` | 是   | `paseo.json` 中配置的脚本名称。 |

:::

:::entry[`stop_workspace_script` — 停止工作区脚本 {#stop_workspace_script}]
**作用域**：`both` · **分组**：`orchestration` · **权限**：`workspace.write`

通过受管终端停止正在运行的工作区脚本。

| 参数          | 类型     | 必填 | 说明                            |
| ------------- | -------- | ---- | ------------------------------- |
| `workspaceId` | `string` | 是   | 包含该脚本的工作区 ID。         |
| `scriptName`  | `string` | 是   | `paseo.json` 中配置的脚本名称。 |

:::

## 终端 {#terminals}

:::entry[`list_terminals` — 列出终端会话 {#list_terminals}]
**作用域**：`both` · **分组**：`orchestration` · **权限**：`workspace.read`

列出单个工作目录或所有工作目录下的终端会话（`{ id, name, cwd }`）。

| 参数  | 类型      | 必填                             | 说明                                                  |
| ----- | --------- | -------------------------------- | ----------------------------------------------------- |
| `cwd` | `string`  | 顶层调用必填（`all: true` 除外） | 要筛选的工作目录。在 Agent 作用域默认为调用方 `cwd`。 |
| `all` | `boolean` | 否                               | 列出所有工作目录下的终端。                            |

:::

:::entry[`create_terminal` — 创建终端会话 {#create_terminal}]
**作用域**：`both` · **分组**：`orchestration` · **权限**：`workspace.write`

在指定工作目录创建 PTY 终端会话，返回 `{ id, name, cwd }`。

| 参数   | 类型     | 必填         | 说明                                              |
| ------ | -------- | ------------ | ------------------------------------------------- |
| `cwd`  | `string` | 顶层调用必填 | 终端工作目录。在 Agent 作用域默认为调用方 `cwd`。 |
| `name` | `string` | 否           | 可选终端显示名称。                                |

:::

:::entry[`kill_terminal` — 终止终端会话 {#kill_terminal}]
**作用域**：`both` · **分组**：`orchestration` · **权限**：`workspace.write`

终止指定的终端会话。

| 参数         | 类型     | 必填 | 说明              |
| ------------ | -------- | ---- | ----------------- |
| `terminalId` | `string` | 是   | 要终止的终端 ID。 |

:::

:::entry[`capture_terminal` — 抓取终端输出 {#capture_terminal}]
**作用域**：`both` · **分组**：`orchestration` · **权限**：`workspace.read`

抓取终端会话的输出行，返回 `{ terminalId, lines, totalLines }`。

| 参数         | 类型      | 必填 | 说明                                             |
| ------------ | --------- | ---- | ------------------------------------------------ |
| `terminalId` | `string`  | 是   | 要抓取的终端 ID。                                |
| `start`      | `number`  | 否   | 起始行索引；设置 `scrollback: true` 时会被覆盖。 |
| `end`        | `number`  | 否   | 结束行索引。                                     |
| `scrollback` | `boolean` | 否   | 从滚动缓冲区开头开始抓取（`start: 0`）。         |
| `stripAnsi`  | `boolean` | 否   | 是否移除 ANSI 转义序列。默认 `true`。            |

:::

:::entry[`send_terminal_keys` — 向终端发送按键或文本 {#send_terminal_keys}]
**作用域**：`both` · **分组**：`orchestration` · **权限**：`workspace.write`

发送文本或特殊按键标记（`Enter`、`Tab`、`Escape`、`Space`、`BSpace`、`Up`、`Down`、`Left`、`Right`、`Home`、`End`、`Insert`、`Delete`、`PageUp`、`PageDown`、`F1`–`F12`，可组合 `C-`、`M-`、`S-` 前缀）。

| 参数         | 类型      | 必填 | 说明                                                  |
| ------------ | --------- | ---- | ----------------------------------------------------- |
| `terminalId` | `string`  | 是   | 目标终端 ID。                                         |
| `keys`       | `string`  | 是   | 要发送的按键标记或文本。                              |
| `literal`    | `boolean` | 否   | 按字面发送 `keys`，不解析特殊按键标记。默认 `false`。 |

:::

## 定时任务与 Heartbeat {#schedules-and-heartbeats}

:::entry[`create_schedule` — 创建周期性新 Agent 定时任务 {#create_schedule}]
**作用域**：`both` · **分组**：`schedules` · **权限**：`automation.manage`

创建每次运行都启动新 Agent 的 cron 定时任务。默认在每次运行结束后归档其运行工作区；传入 `archiveOnFinish: false` 可[保留后续运行工作区](/docs/schedules#keep-run-workspaces)处于活跃状态（对应应用中的 **Archive on finish** 选项）。

| 参数              | 类型                    | 必填         | 说明                                                                                                                       |
| ----------------- | ----------------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `prompt`          | `string`                | 是           | 每次定时运行发送的提示词。                                                                                                 |
| `cron`            | `string`                | 是           | 五字段 cron 表达式。                                                                                                       |
| `timezone`        | `string`                | 否           | cron 周期的 IANA 时区（例如 `America/New_York`）。默认 `UTC`。                                                             |
| `name`            | `string`                | 否           | 可选定时任务名称。                                                                                                         |
| `provider`        | `string`                | 顶层调用必填 | Provider 或 `provider/model`（例如 `codex` 或 `codex/gpt-5.4`）。在 Agent 作用域默认继承调用方 Provider。                  |
| `cwd`             | `string`                | 否           | 工作目录。Agent 作用域默认调用方 `cwd`，顶层作用域默认 daemon `cwd`。                                                      |
| `isolation`       | `"local" \| "worktree"` | 否           | 定时运行的工作区隔离方式。                                                                                                 |
| `archiveOnFinish` | `boolean`               | 否           | 运行结束后是否归档该次运行的工作区与 Agent（**Archive on finish**）。默认 `true`；传入 `archiveOnFinish: false` 保持活跃。 |
| `maxRuns`         | `integer`               | 否           | 最大运行次数（正整数）。                                                                                                   |
| `expiresIn`       | `string`                | 否           | 相对过期时长：整数秒（例如 `"3600"`）或 `s`/`m`/`h` 组合（例如 `"30s"`、`"5m"`、`"2h30m"`）。                              |

:::

:::entry[`list_schedules` — 列出新 Agent 定时任务 {#list_schedules}]
**作用域**：`both` · **分组**：`schedules` · **权限**：`automation.manage`

列出 daemon 管理的所有新 Agent 定时任务。无参数。
:::

:::entry[`inspect_schedule` — 查看定时任务详情 {#inspect_schedule}]
**作用域**：`both` · **分组**：`schedules` · **权限**：`automation.manage`

返回新 Agent 定时任务的配置与完整运行历史。

| 参数 | 类型     | 必填 | 说明          |
| ---- | -------- | ---- | ------------- |
| `id` | `string` | 是   | 定时任务 ID。 |

:::

:::entry[`pause_schedule` — 暂停定时任务 {#pause_schedule}]
**作用域**：`both` · **分组**：`schedules` · **权限**：`automation.manage`

暂停一个活跃中的新 Agent 定时任务。

| 参数 | 类型     | 必填 | 说明          |
| ---- | -------- | ---- | ------------- |
| `id` | `string` | 是   | 定时任务 ID。 |

:::

:::entry[`resume_schedule` — 恢复定时任务 {#resume_schedule}]
**作用域**：`both` · **分组**：`schedules` · **权限**：`automation.manage`

恢复已暂停的新 Agent 定时任务。

| 参数 | 类型     | 必填 | 说明          |
| ---- | -------- | ---- | ------------- |
| `id` | `string` | 是   | 定时任务 ID。 |

:::

:::entry[`delete_schedule` — 删除定时任务 {#delete_schedule}]
**作用域**：`both` · **分组**：`schedules` · **权限**：`automation.manage`

永久删除新 Agent 定时任务。

| 参数 | 类型     | 必填 | 说明          |
| ---- | -------- | ---- | ------------- |
| `id` | `string` | 是   | 定时任务 ID。 |

:::

:::entry[`update_schedule` — 原地更新定时任务 {#update_schedule}]
**作用域**：`both` · **分组**：`schedules` · **权限**：`automation.manage`

更新已有新 Agent 定时任务的指定字段，未提供的字段保持不变。传入 `archiveOnFinish: false` 可保留后续运行工作区处于活跃状态。

| 参数              | 类型              | 必填 | 说明                                                                    |
| ----------------- | ----------------- | ---- | ----------------------------------------------------------------------- |
| `id`              | `string`          | 是   | 定时任务 ID。                                                           |
| `cron`            | `string`          | 否   | 新的五字段 cron 表达式。                                                |
| `timezone`        | `string`          | 否   | cron 周期的 IANA 时区（需同时提供 `cron`）。                            |
| `name`            | `string \| null`  | 否   | 新名称，传入 `null` 清除。                                              |
| `prompt`          | `string`          | 否   | 替换后的提示词文本。                                                    |
| `maxRuns`         | `integer \| null` | 否   | 新的正整数次数上限，传入 `null` 清除。                                  |
| `provider`        | `string`          | 否   | 新的 Provider 或 `provider/model`。                                     |
| `model`           | `string \| null`  | 否   | 新模型 ID，传入 `null` 清除。                                           |
| `mode`            | `string \| null`  | 否   | 新运行模式 ID，传入 `null` 清除。                                       |
| `cwd`             | `string`          | 否   | 新工作目录。                                                            |
| `archiveOnFinish` | `boolean`         | 否   | 后续运行结束后是否归档工作区与 Agent（**Archive on finish**）。         |
| `expiresIn`       | `string`          | 否   | 新的相对过期时长（整数秒或 `s`/`m`/`h` 单位）。与 `clearExpires` 互斥。 |
| `clearExpires`    | `boolean`         | 否   | 传入 `true` 清除定时任务过期时间。                                      |

:::

:::entry[`schedule_logs` — 获取定时任务运行历史 {#schedule_logs}]
**作用域**：`both` · **分组**：`schedules` · **权限**：`automation.manage`

返回新 Agent 定时任务的近期运行记录与输出（`{ runs }`）。

| 参数 | 类型     | 必填 | 说明          |
| ---- | -------- | ---- | ------------- |
| `id` | `string` | 是   | 定时任务 ID。 |

:::

:::entry[`run_schedule_once` — 立即触发一次定时任务 {#run_schedule_once}]
**作用域**：`both` · **分组**：`schedules` · **权限**：`automation.manage`

立即执行一次新 Agent 定时任务，不改变原有 cron 周期。

| 参数 | 类型     | 必填 | 说明          |
| ---- | -------- | ---- | ------------- |
| `id` | `string` | 是   | 定时任务 ID。 |

:::

:::entry[`create_heartbeat` — 为当前 Agent 创建 Heartbeat {#create_heartbeat}]
**作用域**：`agent` · **分组**：`schedules` · **权限**：`automation.manage`

创建按 cron 周期发送回调用方 Agent 自身会话的提示词。

| 参数        | 类型      | 必填 | 说明                                        |
| ----------- | --------- | ---- | ------------------------------------------- |
| `prompt`    | `string`  | 是   | 每次触发时发送的提示词。                    |
| `cron`      | `string`  | 是   | 五字段 cron 表达式。                        |
| `timezone`  | `string`  | 否   | IANA 时区（默认 `UTC`）。                   |
| `name`      | `string`  | 否   | 可选 heartbeat 名称。                       |
| `maxRuns`   | `integer` | 否   | 最大触发次数（正整数）。                    |
| `expiresIn` | `string`  | 否   | 相对过期时长（整数秒或 `s`/`m`/`h` 单位）。 |

:::

:::entry[`delete_heartbeat` — 删除 Heartbeat {#delete_heartbeat}]
**作用域**：`agent` · **分组**：`schedules` · **权限**：`automation.manage`

删除属于调用方 Agent 的一个 heartbeat。通过 MCP 修改 heartbeat 时，请先删除再新建。

| 参数 | 类型     | 必填 | 说明                               |
| ---- | -------- | ---- | ---------------------------------- |
| `id` | `string` | 是   | 属于调用方 Agent 的 heartbeat ID。 |

:::

## 变更请求 {#change-requests}

:::entry[`subscribe_change_request` — 监听 PR 或 MR {#subscribe_change_request}]
**作用域**：`agent` · **分组**：`changeRequests` · **权限**：`workspace.read`

监听受支持代码托管平台上的 PR 或 MR，跟踪检查结果、评论、审查、批准、合并队列移出和关闭事件。调用时返回当前状态，并在当前轮次结束后投递后续更新。监听活跃期间，调用方保持 waiting 状态，避免提前向父级订阅者发送完成通知。

| 参数  | 类型     | 必填 | 说明                                  |
| ----- | -------- | ---- | ------------------------------------- |
| `url` | `string` | 是   | 受支持代码托管平台上的 PR 或 MR URL。 |

:::

:::entry[`unsubscribe_change_request` — 停止监听 PR 或 MR {#unsubscribe_change_request}]
**作用域**：`agent` · **分组**：`changeRequests` · **权限**：`workspace.read`

停止监听指定变更请求，并丢弃未发送的更新。

| 参数  | 类型     | 必填 | 说明                                |
| ----- | -------- | ---- | ----------------------------------- |
| `url` | `string` | 是   | 调用方当前正在监听的 PR 或 MR URL。 |

:::

## 语音 {#voice}

:::entry[`speak` — 通过 Daemon 语音播报文本 {#speak}]
**作用域**：`agent` · **分组**：`voice` · **权限**：`workspace.write`

通过 daemon 托管的 TTS 向用户播报文本，并阻塞直到播放结束。仅在启用语音的会话中可用，不受 `daemon.tools.enabled` 与 Provider `paseoTools` 策略影响。

| 参数   | 类型     | 必填 | 说明                            |
| ------ | -------- | ---- | ------------------------------- |
| `text` | `string` | 是   | 要播报的文本（1–4000 个字符）。 |

:::

## 浏览器工具 {#browser-tools}

全部 23 个 `browser_*` 工具均属于 `agent` 作用域，绑定到调用方 Agent 所在工作区，需通过 `daemon.tools.groups.browser: true` 显式开启。

- **`browserId`** 标识一个打开的标签页（来自 `browser_new_tab` 或 `browser_list_tabs`），所有标签页级工具均需传入。
- **`ref`** 标识页面元素（`@eN`，例如 `@e3`），来自同一标签页最新一次 `browser_snapshot`，页面变化后即失效。
- 每次调用结果都会报告命令期间弹出的 **dialogs**（alert 自动确认；confirm、prompt 和 beforeunload 自动关闭）。

**常见浏览器错误码**：

| 错误码                   | 含义                                                                          |
| ------------------------ | ----------------------------------------------------------------------------- |
| `browser_disabled`       | 当前主机未开启浏览器工具（`daemon.tools.groups.browser` 为 `false`）。        |
| `browser_no_host`        | 没有已连接的浏览器主机，或选定主机已断开连接。                                |
| `browser_host_ambiguous` | 多个主机可打开标签页；请从错误信息中选择一个 ID 并通过 `browserHostId` 重试。 |
| `browser_stale_ref`      | 元素 ref 已不再匹配当前页面；请重新调用 `browser_snapshot`。                  |
| `browser_timeout`        | 元素超时仍不可交互，或等待条件未在超时前满足。                                |
| `browser_denied`         | 操作被拒绝（例如非 `http(s)` URL、缺少工作区上下文或历史记录为空）。          |

:::entry[`browser_list_hosts` — 列出已连接的浏览器主机 {#browser_list_hosts}]
**作用域**：`agent` · **分组**：`browser` · **权限**：`workspace.read`

按名称和 `browserHostId` 列出已连接的 Paseo 浏览器主机（包含暂无标签页的主机）。无参数。
:::

:::entry[`browser_list_tabs` — 列出工作区浏览器标签页 {#browser_list_tabs}]
**作用域**：`agent` · **分组**：`browser` · **权限**：`workspace.read`

列出调用方 Agent 所在工作区在各已连接浏览器主机上打开的标签页，返回每个标签页的 `browserId` 与所属主机。无参数。
:::

:::entry[`browser_new_tab` — 打开后台浏览器标签页 {#browser_new_tab}]
**作用域**：`agent` · **分组**：`browser` · **权限**：`workspace.write`

在 Agent 所属工作区中打开后台标签页，返回其 `browserId` 和浏览器主机。

| 参数            | 类型     | 必填 | 说明                                                                        |
| --------------- | -------- | ---- | --------------------------------------------------------------------------- |
| `url`           | `string` | 否   | `http://` 或 `https://` URL（省略协议时默认 `http://`）。                   |
| `browserHostId` | `string` | 否   | 来自 `browser_list_hosts` 的目标主机 ID；存在多个可打开标签页的主机时必填。 |

:::

:::entry[`browser_close_tab` — 关闭浏览器标签页 {#browser_close_tab}]
**作用域**：`agent` · **分组**：`browser` · **权限**：`workspace.write`

关闭浏览器标签页、清理其常驻 webview 并从浏览器主机注销。

| 参数        | 类型     | 必填 | 说明                                                        |
| ----------- | -------- | ---- | ----------------------------------------------------------- |
| `browserId` | `string` | 是   | 来自 `browser_new_tab` 或 `browser_list_tabs` 的标签页 ID。 |

:::

:::entry[`browser_resize` — 调整标签页视口尺寸 {#browser_resize}]
**作用域**：`agent` · **分组**：`browser` · **权限**：`workspace.write`

按 CSS 像素调整标签页 webview 的视口大小。

| 参数        | 类型      | 必填 | 说明                         |
| ----------- | --------- | ---- | ---------------------------- |
| `browserId` | `string`  | 是   | 标签页 ID。                  |
| `width`     | `integer` | 是   | 正整数视口宽度（CSS 像素）。 |
| `height`    | `integer` | 是   | 正整数视口高度（CSS 像素）。 |

:::

:::entry[`browser_snapshot` — 获取页面无障碍树快照 {#browser_snapshot}]
**作用域**：`agent` · **分组**：`browser` · **权限**：`workspace.read`

返回标签页的可读无障碍树，并为后续交互操作分配 `@eN` 元素 ref。

| 参数        | 类型     | 必填 | 说明        |
| ----------- | -------- | ---- | ----------- |
| `browserId` | `string` | 是   | 标签页 ID。 |

:::

:::entry[`browser_screenshot` — 截取 PNG 截图 {#browser_screenshot}]
**作用域**：`agent` · **分组**：`browser` · **权限**：`workspace.read`

截取标签页当前视口或整页的 PNG 截图。

| 参数        | 类型      | 必填 | 说明                                                       |
| ----------- | --------- | ---- | ---------------------------------------------------------- |
| `browserId` | `string`  | 是   | 标签页 ID。                                                |
| `fullPage`  | `boolean` | 否   | 设为 `true` 时截取完整可滚动页面而非仅视口。默认 `false`。 |

:::

:::entry[`browser_logs` — 读取控制台与网络日志 {#browser_logs}]
**作用域**：`agent` · **分组**：`browser` · **权限**：`workspace.read`

读取标签页最近的控制台消息和性能网络条目（URL、耗时、大小及 HTTP 状态码）。

| 参数         | 类型      | 必填 | 说明                                      |
| ------------ | --------- | ---- | ----------------------------------------- |
| `browserId`  | `string`  | 是   | 标签页 ID。                               |
| `maxEntries` | `integer` | 否   | 最多返回的条目数（`1..200`）。默认 `50`。 |

:::

:::entry[`browser_wait` — 等待页面文本或 URL {#browser_wait}]
**作用域**：`agent` · **分组**：`browser` · **权限**：`workspace.read`

等待标签页出现指定 `text` 或进入包含 `url` 片段的地址。`text` 与 `url` 必须且只能提供其一。

| 参数        | 类型      | 必填             | 说明                                              |
| ----------- | --------- | ---------------- | ------------------------------------------------- |
| `browserId` | `string`  | 是               | 标签页 ID。                                       |
| `text`      | `string`  | 与 `url` 二选一  | 要等待的非空文本子串。                            |
| `url`       | `string`  | 与 `text` 二选一 | 要等待的非空 URL 片段。                           |
| `timeoutMs` | `integer` | 否               | 超时毫秒数（`1..30000`）。浏览器主机默认 `5000`。 |

:::

:::entry[`browser_click` — 点击元素 {#browser_click}]
**作用域**：`agent` · **分组**：`browser` · **权限**：`workspace.write`

点击最新一次 `browser_snapshot` 返回的页面元素。

| 参数          | 类型                                             | 必填 | 说明                          |
| ------------- | ------------------------------------------------ | ---- | ----------------------------- |
| `browserId`   | `string`                                         | 是   | 标签页 ID。                   |
| `ref`         | `string`                                         | 是   | 元素 ref（`@eN`）。           |
| `button`      | `"left" \| "right" \| "middle"`                  | 否   | 鼠标按键。默认 `"left"`。     |
| `doubleClick` | `boolean`                                        | 否   | 是否双击。默认 `false`。      |
| `modifiers`   | `Array<"Alt" \| "Control" \| "Meta" \| "Shift">` | 否   | 按住的修饰键列表。默认 `[]`。 |

:::

:::entry[`browser_fill` — 填充输入框值 {#browser_fill}]
**作用域**：`agent` · **分组**：`browser` · **权限**：`workspace.write`

设置输入类元素的值。

| 参数        | 类型     | 必填 | 说明                |
| ----------- | -------- | ---- | ------------------- |
| `browserId` | `string` | 是   | 标签页 ID。         |
| `ref`       | `string` | 是   | 元素 ref（`@eN`）。 |
| `value`     | `string` | 是   | 要设置的值。        |

:::

:::entry[`browser_type` — 输入文本 {#browser_type}]
**作用域**：`agent` · **分组**：`browser` · **权限**：`workspace.write`

向指定元素输入文本；省略 `ref` 时输入到当前聚焦元素。

| 参数        | 类型     | 必填 | 说明                                          |
| ----------- | -------- | ---- | --------------------------------------------- |
| `browserId` | `string` | 是   | 标签页 ID。                                   |
| `text`      | `string` | 是   | 要输入的文本。                                |
| `ref`       | `string` | 否   | 可选元素 ref（`@eN`），传入时会先聚焦该元素。 |

:::

:::entry[`browser_keypress` — 发送按键 {#browser_keypress}]
**作用域**：`agent` · **分组**：`browser` · **权限**：`workspace.write`

向指定元素或当前聚焦元素派发按键事件（例如 `Enter`、`Escape`、`Tab`、`Space`）。

| 参数        | 类型     | 必填 | 说明                        |
| ----------- | -------- | ---- | --------------------------- |
| `browserId` | `string` | 是   | 标签页 ID。                 |
| `key`       | `string` | 是   | 非空按键名称。              |
| `ref`       | `string` | 否   | 可选目标元素 ref（`@eN`）。 |

:::

:::entry[`browser_hover` — 悬停在元素上 {#browser_hover}]
**作用域**：`agent` · **分组**：`browser` · **权限**：`workspace.write`

将指针移到指定元素上方，触发真实 CSS `:hover` 状态。

| 参数        | 类型     | 必填 | 说明                |
| ----------- | -------- | ---- | ------------------- |
| `browserId` | `string` | 是   | 标签页 ID。         |
| `ref`       | `string` | 是   | 元素 ref（`@eN`）。 |

:::

:::entry[`browser_select` — 选择下拉框选项 {#browser_select}]
**作用域**：`agent` · **分组**：`browser` · **权限**：`workspace.write`

为 `<select>` 元素选中指定值。

| 参数        | 类型     | 必填 | 说明                |
| ----------- | -------- | ---- | ------------------- |
| `browserId` | `string` | 是   | 标签页 ID。         |
| `ref`       | `string` | 是   | 元素 ref（`@eN`）。 |
| `value`     | `string` | 是   | 要选中的选项值。    |

:::

:::entry[`browser_drag` — 拖拽元素 {#browser_drag}]
**作用域**：`agent` · **分组**：`browser` · **权限**：`workspace.write`

将 `sourceRef` 拖拽到 `targetRef` 上。

| 参数        | 类型     | 必填 | 说明                    |
| ----------- | -------- | ---- | ----------------------- |
| `browserId` | `string` | 是   | 标签页 ID。             |
| `sourceRef` | `string` | 是   | 源元素 ref（`@eN`）。   |
| `targetRef` | `string` | 是   | 目标元素 ref（`@eN`）。 |

:::

:::entry[`browser_upload` — 上传工作区文件 {#browser_upload}]
**作用域**：`agent` · **分组**：`browser` · **权限**：`workspace.write`

为文件 `<input>` 设置文件列表。所有路径都必须位于 Agent 所在工作区内。

| 参数        | 类型       | 必填 | 说明                          |
| ----------- | ---------- | ---- | ----------------------------- |
| `browserId` | `string`   | 是   | 标签页 ID。                   |
| `ref`       | `string`   | 是   | 文件输入框元素 ref（`@eN`）。 |
| `filePaths` | `string[]` | 是   | 非空的工作区文件路径数组。    |

:::

:::entry[`browser_scroll` — 滚动页面或元素 {#browser_scroll}]
**作用域**：`agent` · **分组**：`browser` · **权限**：`workspace.write`

按 `deltaX` 和 `deltaY` CSS 像素滚动标签页。

| 参数        | 类型     | 必填 | 说明                                                |
| ----------- | -------- | ---- | --------------------------------------------------- |
| `browserId` | `string` | 是   | 标签页 ID。                                         |
| `deltaX`    | `number` | 是   | 水平滚动增量（CSS 像素）。                          |
| `deltaY`    | `number` | 是   | 垂直滚动增量（CSS 像素）。                          |
| `ref`       | `string` | 否   | 可选元素 ref（`@eN`），传入时滚轮事件居中于该元素。 |

:::

:::entry[`browser_navigate` — 导航到 URL {#browser_navigate}]
**作用域**：`agent` · **分组**：`browser` · **权限**：`workspace.write`

将标签页导航到 `http(s)` URL（无协议的主机地址默认使用 `http://`）。

| 参数        | 类型     | 必填 | 说明                 |
| ----------- | -------- | ---- | -------------------- |
| `browserId` | `string` | 是   | 标签页 ID。          |
| `url`       | `string` | 是   | 目标 `http(s)` URL。 |

:::

:::entry[`browser_back` — 后退 {#browser_back}]
**作用域**：`agent` · **分组**：`browser` · **权限**：`workspace.write`

在标签页历史记录中后退。没有上一条历史记录时返回 `browser_denied`。

| 参数        | 类型     | 必填 | 说明        |
| ----------- | -------- | ---- | ----------- |
| `browserId` | `string` | 是   | 标签页 ID。 |

:::

:::entry[`browser_forward` — 前进 {#browser_forward}]
**作用域**：`agent` · **分组**：`browser` · **权限**：`workspace.write`

在标签页历史记录中前进。没有下一条历史记录时返回 `browser_denied`。

| 参数        | 类型     | 必填 | 说明        |
| ----------- | -------- | ---- | ----------- |
| `browserId` | `string` | 是   | 标签页 ID。 |

:::

:::entry[`browser_reload` — 重新加载页面 {#browser_reload}]
**作用域**：`agent` · **分组**：`browser` · **权限**：`workspace.write`

重新加载指定标签页的当前页面。

| 参数        | 类型     | 必填 | 说明        |
| ----------- | -------- | ---- | ----------- |
| `browserId` | `string` | 是   | 标签页 ID。 |

:::

:::entry[`browser_evaluate` — 在页面中执行 JavaScript {#browser_evaluate}]
**作用域**：`agent` · **分组**：`browser` · **权限**：`workspace.write`

在页面中执行一段 JavaScript 函数并返回有界 JSON 结果。传入 `ref` 时，会将解析出的 DOM 元素作为第一个参数传入函数。

| 参数        | 类型     | 必填 | 说明                                        |
| ----------- | -------- | ---- | ------------------------------------------- |
| `browserId` | `string` | 是   | 标签页 ID。                                 |
| `function`  | `string` | 是   | 要执行的 JavaScript 函数源码。              |
| `ref`       | `string` | 否   | 可选元素 ref（`@eN`），作为第一个参数传入。 |

:::
