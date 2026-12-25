---
title: TypeScript SDK API
description: "@getpaseo/client 的公开配置、方法、句柄、Provider 选项、默认值与生命周期行为。"
nav: TypeScript SDK API
---

# TypeScript SDK API {#typescript-sdk-api}

所有受支持的运行时值和 TypeScript 类型都从 `@getpaseo/client` 导入。实践教程和常用模式见 [SDK 概览](/docs/sdk)、[Agent 与工作区](/docs/sdk/agents-and-workspaces)、[Provider 与事件](/docs/sdk/providers-and-events)和[示例集](/docs/sdk/recipes)。

## `createPaseoClient(config)` {#createpaseoclient}

创建一个客户端，但不打开连接。

必填配置：

| 字段  | 类型     | 含义                                   |
| ----- | -------- | -------------------------------------- |
| `url` | `string` | daemon 的 WebSocket 端点，包含 `/ws`。 |

常用的可选配置：

| 字段                    | 类型          | 默认值       | 含义                                      |
| ----------------------- | ------------- | ------------ | ----------------------------------------- |
| `clientId`              | `string`      | 自动生成     | 用于日志和订阅的稳定标识符。              |
| `password`              | `string`      | 未设置       | daemon 密码。                             |
| `authHeader`            | `string`      | 未设置       | 用于代理的完整 Authorization 请求头的值。 |
| `connectTimeoutMs`      | `number`      | 客户端默认值 | 连接截止时间。                            |
| `reconnect.enabled`     | `boolean`     | 客户端默认值 | 意外断开后重新连接。                      |
| `reconnect.baseDelayMs` | `number`      | 客户端默认值 | 首次重连的延迟。                          |
| `reconnect.maxDelayMs`  | `number`      | 客户端默认值 | 重连的最大延迟。                          |
| `logger`                | `PaseoLogger` | 未设置       | 接收 debug、info、warning 和 error 日志。 |

使用中继端到端加密的客户端还可以传入 `e2ee.enabled` 和 `e2ee.daemonPublicKeyB64`。`appVersion`、`runtimeGeneration` 和运行时指标选项供 Paseo 自己的客户端界面使用；普通集成可以省略它们。

## 客户端生命周期 {#client-lifecycle}

| 方法                   | 结果              | 行为                                                                   |
| ---------------------- | ----------------- | ---------------------------------------------------------------------- |
| `connect()`            | `Promise<void>`   | 在 daemon 发送其服务器信息后 resolve。                                 |
| `close()`              | `Promise<void>`   | 关闭连接并释放此客户端。                                               |
| `ensureConnected()`    | `void`            | 除非客户端已连接，否则抛出错误。                                       |
| `getConnectionState()` | `ConnectionState` | 返回 `idle`、`connecting`、`connected`、`disconnected` 或 `disposed`。 |

调用 `close()` 后请创建新的客户端。

## `client.agents` {#clientagents}

| 方法                                   | 结果                                | 行为                                                                                      |
| -------------------------------------- | ----------------------------------- | ----------------------------------------------------------------------------------------- |
| `list(options?)`                       | `PaseoAgentListResult`              | 列出一页 Agent。`scope`、`filter`、`sort`、`page` 和 `subscribe` 与 daemon 目录查询一致。 |
| `create(options)`                      | `PaseoAgentHandle`                  | 为 `cwd` 创建一个 Agent 和一个新的工作区。需要 `config`。                                 |
| `ref(agentOrId)`                       | `PaseoAgentHandle`                  | 创建一个本地句柄，不发起请求。                                                            |
| `subscribe(handler)`                   | 取消订阅函数                        | 此 API 实例的本地监听器。需要一个由你持有的 `list({ subscribe: {} })` 观察。              |
| `listRecentProviderSessions(options?)` | `PaseoRecentProviderSessionsResult` | 列出主机上各 Provider 保存的、可导入的会话。                                              |
| `import(options)`                      | `PaseoAgentHandle`                  | 将一个 Provider 会话导入为 Agent。                                                        |
| `subscribeAttention(listener)`         | 取消订阅函数                        | 当 Agent 完成、失败或请求权限时调用 `listener`。                                          |

`listRecentProviderSessions` 按 `cwd`、`providers`、`since`（ISO 时间戳）、`limit` 和 `query` 过滤。结果包含 `entries`、`filteredAlreadyImportedCount` 和 `providerErrors`，后者列出无法查询的 Provider。`query` 需要主机能力 `importSessionSearch`。

`import` 接收列表条目中的 `providerId`、`providerHandleId` 和 `cwd`。它会导入到 `cwd` 已打开的工作区，没有时会打开一个。传入 `workspaceId` 可指定另一个目录为 `cwd` 的工作区（需要主机能力 `importSessionWorkspaceTarget`），传入 `newWorkspace: true` 可新建工作区。它还接受 `labels`。早于 `newWorkspace` 的主机会忽略它，复用 `cwd` 已打开的工作区。

```ts
const { entries } = await client.agents.listRecentProviderSessions({ cwd, limit: 1 });
if (entries[0]) {
  const { providerId, providerHandleId } = entries[0];
  const agent = await client.agents.import({ providerId, providerHandleId, cwd });
}
```

`subscribeAttention` 会向主机请求注意事件，直到你调用返回的函数或销毁此 API 实例。每个事件包含 `agentId`、`reason`（`"finished"`、`"error"` 或 `"permission"`）、`timestamp` 和 `shouldNotify`。`shouldNotify` 为 `false`，因为这个订阅不承担显示通知的职责。

`list({ subscribe: {} })` 还会返回一个 `subscriptionId` 和一个由你持有的 `subscription`。它的 `subscribe({ snapshot, update, error? })` 回调会先收到快照，再收到限定范围的线上更新；`release()` 结束这次观察。支持该能力的 daemon 会分配 ID，并让各个观察相互独立。较旧的 daemon 使用本地 ID 及其既有的共享投递行为。普通的列表调用不会创建观察。工作区列表遵循同样的契约。见 [Provider 与事件](/docs/sdk/providers-and-events)。

创建选项包括 `config`、`cwd`、`parent`、`title`、`prompt`、`env`、`outputSchema`、`images`、`attachments`、`git`、`worktree`、`autoArchive`、`background` 和 `labels`。

`parent` 接受主机本地的 Agent ID、`AgentAddress`（`{ serverId, agentId }`）或 Agent 句柄。句柄的 `address` 在断开连接后仍保留其主机身份。通过 `hosts.client(serverId)` 创建时，请传入父 Agent 句柄或完整地址；SDK 会把父级元数据带到目标主机。

`background` 会创建一个[后台 Agent](/docs/sdk/agents-and-workspaces#run-a-helper-as-a-background-agent)。本次调用创建的工作区也是后台工作区。带 `parent` 且省略该值时，沿用父 Agent 自己的 `background`。包含后台的发现方式见 [Agent 与工作区](/docs/sdk/agents-and-workspaces)。

`config` 接受：

| 字段               | 类型                      | 含义                                                                                                             |
| ------------------ | ------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `provider`         | `string`                  | 必填的 `provider/model` 选择。                                                                                   |
| `modeId`           | `string`                  | Provider 的运行模式或权限模式。                                                                                  |
| `thinkingOptionId` | `string`                  | Provider 的推理级别。                                                                                            |
| `options`          | JSON 对象                 | Provider 原生设置，严格校验。见 [Provider 选项](#provider-options)。                                             |
| `featureValues`    | `Record<string, unknown>` | `options` 的已弃用别名。用于通过 `providers.listControls`（或已弃用的 `providers.listFeatures`）发现的控件取值。 |
| `systemPrompt`     | `string`                  | 额外的系统或开发者指令。                                                                                         |
| `mcpServers`       | MCP 服务器映射            | 作用于会话的 MCP 服务器。                                                                                        |
| `toolPolicy`       | 工具策略                  | 无需询问即可回应权限请求。见[工具策略](#tool-policy)。                                                           |

### 工具策略 {#tool-policy}

```ts
toolPolicy: {
  preapproved: [
    { kind: "mcp", server: "github", tool: "get_issue" },
    { kind: "tool", name: "Bash" },
  ],
  unmatched: "deny",
}
```

| 字段          | 含义                                                                      |
| ------------- | ------------------------------------------------------------------------- |
| `preapproved` | 直接批准的请求。`mcp` 指定服务器和工具；`tool` 是 Provider 自己的工具名。 |
| `unmatched`   | `"ask"`（默认）等待人工处理。`"deny"` 拒绝其他所有工具和提问。            |
| `denyMessage` | 拒绝时告诉 Agent 的内容。                                                 |

该策略叠加在 `modeId` 和 `options` 之上，适用于所有 Provider。它只回应 Provider 发出的询问：Provider 自行放行或拦截的工具不会经过该策略。无人值守的 Agent 应使用 `unmatched: "deny"`。这类 Agent 的子 Agent 同样会拒绝，但不继承其批准项。

`tool` 的名称因 Provider 而异（Claude Code 中是 `Bash`，OpenCode 中是 `shell`）。它从不匹配 MCP 工具。

### Agent 句柄 {#agent-handle}

| 成员                                                     | 结果                                       | 行为                                                                                                                                                         |
| -------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`                                                     | `string`                                   | 稳定的 daemon Agent ID。                                                                                                                                     |
| `address`                                                | `AgentAddress`                             | 完整的 `{ serverId, agentId }` 身份；需要连接到主机才能确定。                                                                                                |
| `workspaceId`                                            | `string \| null`                           | 当前所在的工作区。                                                                                                                                           |
| `cwd`                                                    | `string \| null`                           | 当前工作目录。                                                                                                                                               |
| `status`                                                 | Agent 状态或 `null`                        | 当前的生命周期状态。                                                                                                                                         |
| `capabilities`                                           | 能力标志或 `null`                          | Provider 会话支持的能力。                                                                                                                                    |
| `availableModes`                                         | Agent 模式或 `null`                        | 会话可以切换到的模式。                                                                                                                                       |
| `pendingPermissions`                                     | 权限请求或 `null`                          | 等待回应的请求。                                                                                                                                             |
| `activeTurn`                                             | 当前轮次或 `null`                          | 正在进行的轮次，包含 `turnId` 和 `startedAt`。                                                                                                               |
| `lastUsage`                                              | 用量或 `null`                              | 上一轮的 token 数、费用和上下文窗口用量。                                                                                                                    |
| `lastError`                                              | `string \| null`                           | daemon 为该 Agent 记录的最后一个错误。                                                                                                                       |
| `options`                                                | `Record<string, unknown> \| null`          | Agent 当前生效的 Provider 选项（`config.json` 默认值与 Agent 自身选项合并后的结果）。                                                                        |
| `controls`                                               | Provider 控件或 `null`                     | Provider 希望界面如何绘制其选项。控件不保存取值，请从 `options` 读取。                                                                                       |
| `metadata`                                               | `Record<string, JsonValue> \| null`        | 插件保存在该 Agent 上的数据。Paseo 从不读取其中的键。                                                                                                        |
| `features`                                               | Agent 功能或 `null`                        | 已弃用；请改用 `controls` 和 `options`。                                                                                                                     |
| `runtimeInfo`                                            | 运行时信息或 `null`                        | 实时的 Provider、会话 ID、模型、思考选项和模式。                                                                                                             |
| `archivedAt`                                             | `string \| null`                           | 归档时间戳；Agent 处于活动状态时为 `null`。                                                                                                                  |
| `current()`                                              | `PaseoAgent \| null`                       | 此句柄观察到的当前详细值；从不发起请求。                                                                                                                     |
| `refresh(requestId?)`                                    | `PaseoAgentRefetchResult \| null`          | 获取当前的 Agent 及其所在项目。                                                                                                                              |
| `reload(options?)`                                       | `Promise<PaseoAgentRefetchResult \| null>` | 使用当前配置重新打开 Provider 会话并重新运行会话打开钩子。会中断正在进行的轮次并返回刷新后的快照。选项：`requestId`。                                        |
| `send(text, options?)`                                   | `Promise<void>`                            | 在 daemon 接受提示词后 resolve。                                                                                                                             |
| `respondToPermission(options)`                           | `Promise<void>`                            | 按 `requestId` 以允许或拒绝的 `response` 回应一个待处理的权限请求。                                                                                          |
| `setOptions(patch)`                                      | `Promise<void>`                            | 更新 Agent 自身的 Provider 选项。顶层键替换原值；`null` 移除该键以重新应用 `config.json` 或 Provider 默认值。如果 Provider 无法在线应用某个键，则会 reject。 |
| `setMetadata(patch)`                                     | `Promise<void>`                            | 设置 Agent 上的顶层插件元数据键；`null` 移除该键。需要主机支持 `entityMetadata`。                                                                            |
| `run(text, options?)`                                    | `PaseoAgentRunResult`                      | 发送提示词并等待该轮结束。`timeoutMs` 控制等待时间，默认 10 分钟。                                                                                           |
| `waitForFinish(timeoutMs?)`                              | `PaseoAgentRunResult`                      | 等待当前轮次结束，包括初始提示词。默认超时：10 分钟。                                                                                                        |
| `commands(options?)`                                     | `PaseoAgentCommandsResult`                 | 向正在运行的会话查询它的斜杠命令和技能，包括内置的。选项：`requestId`。                                                                                      |
| `subscribe(handler)`                                     | 取消订阅函数                               | 把 Agent 目录更新过滤到此 ID，并刷新句柄的属性。                                                                                                             |
| `archive()`                                              | `{ archivedAt }`                           | 软删除 Agent 并关闭它的运行时。                                                                                                                              |
| `detach()`                                               | `Promise<void>`                            | 解除父子关系，但不停止 Agent。                                                                                                                               |
| `backgroundWork.list(options?)`                          | `Promise<PaseoAgentBackgroundWorkItem[]>`  | 单次读取 Agent 当前的后台工作。需要 `features.agentBackgroundWork`；选项为 `requestId` 和 `timeout`。                                                        |
| `backgroundWork.stop(item, options?)`                    | `Promise<void>`                            | 停止可停止的项目并等待提供方确认。传入 `list` 或 `subscribe` 返回的项目。需要 `features.agentBackgroundWorkStop`。                                           |
| `backgroundWork.subscribe(listener, options?)`           | `() => void`                               | 向监听器投递当前列表，并在每次重连和变化时投递完整列表。`onError` 接收读取失败的错误；需要 `features.agentBackgroundWork`。返回取消订阅函数。                |
| `queue.list(options?)`                                   | `Promise<PaseoAgentQueueState>`            | 读取该 Agent 排队中的后续消息。选项：`requestId`、`timeout`。                                                                                                |
| `queue.withdraw(messageId, options?)`                    | `Promise<PaseoAgentQueueWithdrawResult>`   | 在排队消息执行前将其撤回。选项：`requestId`、`timeout`。                                                                                                     |
| `queue.promote(messageId, activeTurnBehavior, options?)` | `Promise<PaseoAgentQueuePromoteResult>`    | 使用指定的 `activeTurnBehavior` 立即提升并发送某条排队消息。选项：`requestId`、`timeout`。                                                                   |
| `queue.subscribe(listener, options?)`                    | `() => void`                               | 向监听器投递当前队列状态以及每次变更。`onError` 接收读取失败的错误。返回取消订阅函数。                                                                       |

从 `workspaceId` 到 `archivedAt` 的属性反映句柄最近观察到的快照。由 `ref()` 得到的句柄在 `refresh()`、`reload()`、`run()`、`waitForFinish()`、时间线重新获取或 `subscribe()` 投递快照之前，这些属性都读作 `null`。已观察到的快照中的可选值也读作 `null`。当你需要整个快照，或需要区分这些状态时，请调用 `current()`。

`PaseoAgentRunResult` 包含 `status`、`final`、`error` 和 `lastMessage`。存在 `final` 时会刷新句柄。

`PaseoAgentCommandsResult` 包含 `agentId`、`commands` 和 `error`。每条命令都有 `name`、`description`、`argumentHint`，以及取值为 `"command"` 或 `"skill"` 的可选 `kind`。无法回答的 Provider 会在 `error` 中报告，而不是 reject；完全不提供命令列表的 Provider 返回空数组。

### 时间线句柄 {#timeline-handle}

`agent.timeline.refetch(options?)` 获取一页时间线。选项有 `direction`、`cursor`、`limit`、`projection`、`wholeTurns` 和 `requestId`。`wholeTurns: true` 会把 `tail` 或 `before` 页向前扩展到它所触及的最早一轮的开头，因此 `{ direction: "tail", limit: 1, wholeTurns: true }` 返回最近一轮。它需要 `features.wholeTurnTimeline`；旧版主机会忽略它，返回 `limit` 条记录。

`agent.timeline.subscribe(handler)` 为该 Agent 建立网络订阅需求，并在重连后恢复它。它返回的取消订阅函数会释放这项需求；开始工作之前，请 await `unsubscribe.ready` 以等待 daemon 的初始确认。投递只包含实时内容。重连时会发出一个本地的 `subscription_restored` 事件；错过的历史请用 `refetch()` 显式请求。实时的替换会使之前的 epoch 失效；实时的回退会移除一段条目并保持 epoch 不变。回调的形状、分页和失败行为见 [Provider 与事件](/docs/sdk/providers-and-events#follow-timeline-events)。

## `client.projects` {#clientprojects}

| 方法                                      | 结果                      | 行为                                                                   |
| ----------------------------------------- | ------------------------- | ---------------------------------------------------------------------- |
| `list(options?)`                          | `PaseoProjectListResult`  | 列出每个已注册的项目，包括没有活动工作区的项目。                       |
| `subscribe(handler)`                      | 取消订阅函数              | 请求之后的项目更新；取消订阅会释放这项需求。初始状态由 `list()` 提供。 |
| `add(cwd, options?)`                      | `PaseoProject`            | 将主机上的目录注册为项目。如果已经注册，返回现有项目。                 |
| `rename(projectId, customName, options?)` | `{ customName }`          | 设置项目名称。`null` 恢复项目自身的名称。                              |
| `remove(projectId, options?)`             | `{ removedWorkspaceIds }` | 移除项目并归档其工作区。                                               |

当任一工作区存在归档警告时，`remove` 以 `ProjectRemoveBlockedError` reject。`error.blocked` 列出每个这样的 `workspaceId` 及其 `warnings`。传入 `force: true` 可强制移除。除非设置 `timeoutMs`，该调用不设截止时间。

```ts
import { ProjectRemoveBlockedError } from "@getpaseo/client";

try {
  await client.projects.remove(projectId);
} catch (error) {
  if (!(error instanceof ProjectRemoveBlockedError)) throw error;
  console.log(error.blocked);
}
```

在插件代码中，请匹配 `error.name === "ProjectRemoveBlockedError"`。

显式的事件观察和清理见 [Provider 与事件](/docs/sdk/providers-and-events#follow-provider-catalog-changes)。

## `client.workspaces` {#clientworkspaces}

| 方法                               | 结果                          | 行为                                                                                                      |
| ---------------------------------- | ----------------------------- | --------------------------------------------------------------------------------------------------------- |
| `list(options?)`                   | `PaseoWorkspaceListResult`    | 列出、过滤、分页或订阅工作区目录。                                                                        |
| `open(cwd)`                        | `PaseoWorkspaceHandle`        | 复用某个目录的活动工作区，或创建一个。                                                                    |
| `create(options)`                  | `PaseoWorkspaceHandle`        | 总是创建一个新的、由目录或 Paseo worktree 支撑的工作区。`background: true` 会把它从默认的发现结果中隐藏。 |
| `ref(workspaceOrId)`               | `PaseoWorkspaceHandle`        | 创建一个本地句柄。                                                                                        |
| `archive(workspaceOrId, options?)` | `PaseoWorkspaceArchiveResult` | 无需先创建句柄即可归档。见[工作区归档](#workspace-archive)。                                              |
| `subscribe(handler)`               | 取消订阅函数                  | 此 API 实例的本地监听器。需要一个由你持有的 `list({ subscribe: {} })` 观察。                              |
| `listArchived(options?)`           | `{ workspaces, hasMore }`     | 列出已归档的工作区，最新归档在前。见[已归档的工作区](#archived-workspaces)。                              |
| `labels`                           | `PaseoWorkspaceLabelActions`  | 主机的标签目录。见[工作区标签](#workspace-labels)。                                                       |

`create({ source, agent, background })` 会同时创建一个工作区及其初始 Agent。`agent` 接受除 `worktree`、`git`、`onEvent`、`idempotencyKey` 和 `requestId` 之外的 Agent 创建选项。请在工作区选项上设置 `background`；`agent.background` 会被拒绝。见[一次性创建的示例](/docs/sdk/agents-and-workspaces#run-work-in-a-background-workspace)。

工作区句柄提供：

| 成员                                     | 结果                                    | 行为                                                                   |
| ---------------------------------------- | --------------------------------------- | ---------------------------------------------------------------------- |
| `id`                                     | `string`                                | 稳定的 daemon 工作区 ID。                                              |
| `projectId`                              | `string \| null`                        | 拥有该工作区的项目 ID。                                                |
| `directory`                              | `string \| null`                        | 文件系统工作目录。                                                     |
| `name`                                   | `string \| null`                        | 显示标题或推导出的工作区名称。                                         |
| `status`                                 | 工作区状态或 `null`                     | 当前聚合工作区状态。                                                   |
| `metadata`                               | `Record<string, JsonValue> \| null`     | 插件保存在该工作区上的数据。Paseo 从不读取其中的键。                   |
| `agents.create(options)`                 | `Promise<PaseoAgentHandle>`             | 在该工作区内创建 Agent，无需重复提供工作区 ID 或目录。                 |
| `terminals`                              | `PaseoWorkspaceTerminalActions`         | 绑定到该工作区 ID 的 `create(options?)` 和 `list(options?)`。          |
| `current()`                              | `PaseoWorkspace \| null`                | 最近观察到的工作区快照；从不发起请求。                                 |
| `refresh(options?)`                      | `Promise<PaseoWorkspace \| null>`       | 获取最新的工作区快照。选项：`requestId`。                              |
| `setTitle(title, requestId?)`            | `Promise<{ title: string \| null }>`    | 设置自定义标题；传入 `null` 恢复推导出的工作区名称。                   |
| `setMetadata(patch)`                     | `Promise<void>`                         | 替换顶层插件元数据键；`null` 移除该键。需要主机支持 `entityMetadata`。 |
| `setPinned(pinned)`                      | `Promise<{ pinnedAt: string \| null }>` | 在侧边栏中置顶或取消置顶该工作区。                                     |
| `setLabel(name, { assigned, color? })`   | `Promise<{ labels: string[] }>`         | 分配或移除标签。`color` 只对目录中的新名称生效。                       |
| `setBaseBranch({ baseRef, requestId? })` | `Promise<{ baseRef: string \| null }>`  | 更新用于 diff 和变更请求的基础分支引用。                               |
| `archive(options?)`                      | `Promise<PaseoWorkspaceArchiveResult>`  | 归档该工作区。见[工作区归档](#workspace-archive)。                     |
| `subscribe(handler)`                     | 取消订阅函数                            | 将工作区目录更新过滤到此 ID 的本地监听器。                             |
| `clearAttention(options?)`               | `Promise<void>`                         | 清除该工作区中 Agent 的待关注状态。                                    |
| `markUnread(options?)`                   | `Promise<void>`                         | 把最近更新的已读 Agent 标为未读。没有可标记的 Agent 时拒绝。           |
| `scripts`                                | `PaseoWorkspaceScriptsHandle`           | `paseo.json` 中的脚本和服务。见[工作区脚本](#workspace-scripts)。      |
| `inspectRecovery(options?)`              | `Promise<PaseoWorkspaceRecoveryState>`  | 说明已归档的工作区能否恢复。                                           |
| `restore(options?)`                      | `Promise<void>`                         | 恢复已归档的工作区。未设置 `timeoutMs` 时一直等待。                    |

### 工作区归档 {#workspace-archive}

`archive` 接受 `{ force?, requestId? }`。不传 `force` 时，任何警告都会阻止归档：结果为 `archivedAt: null`，`error` 为一行摘要（第一条警告；如果由插件报告，前面加上插件名称；并注明其余警告的数量），`warnings: PaseoArchiveWarning[]`。不做任何更改。传入 `force: true` 时，Paseo 会跳过这些检查（包括插件检查）并归档。见[刷新和归档句柄](/docs/sdk/agents-and-workspaces#refresh-and-archive-a-handle)。

`PaseoArchiveWarning` 为 `{ message, code?, params?, plugin? }`。警告由插件报告时，`plugin` 为 `{ id, name }`。

位置参数形式 `archive(workspaceOrId, requestId)` 和 `handle.archive(requestId)` 已弃用，请改为传入 `{ requestId }`。

### 已归档的工作区 {#archived-workspaces}

`listArchived` 接受 `{ limit?, query?, workspaceId?, includeBackground?, before?, signal?, requestId?, timeoutMs? }`。`limit` 默认为 50，最大 200。获取下一页时，把最后一行的 `{ archivedAt, workspaceId }` 作为 `before` 传入。

`inspectRecovery()` 返回 `{ kind: "recoverable", action, ... }` 或 `{ kind: "unavailable", reason, message }`。

### 工作区标签 {#workspace-labels}

| 方法                                 | 结果                                         | 行为                                                                  |
| ------------------------------------ | -------------------------------------------- | --------------------------------------------------------------------- |
| `list(options?)`                     | `Promise<{ labels }>`                        | 每个标签是 `{ name, color }`。                                        |
| `update({ name, newName?, color? })` | `Promise<{ label, affectedWorkspaceCount }>` | 在所有地方重命名标签或更改其颜色。也接受 `requestId` 和 `timeoutMs`。 |
| `inspectDelete(name, options?)`      | `Promise<{ affectedWorkspaceCount }>`        | 统计删除操作会改动的工作区数量。                                      |
| `delete(name, options?)`             | `Promise<{ affectedWorkspaceCount }>`        | 从目录和所有工作区中移除该标签。                                      |
| `subscribe(listener)`                | `PaseoWorkspaceLabelsSubscription`           | 推送目录变更。调用返回值或 `release()` 即可停止。                     |

订阅不会发送当前目录。请先等待 `ready`，再调用 `list()`。`paseo.dispose()` 也会结束订阅。

| 事件                                        | 含义                                          |
| ------------------------------------------- | --------------------------------------------- |
| `{ type: "upsert", label, previousName? }`  | 标签被添加或更改。重命名时带 `previousName`。 |
| `{ type: "remove", name }`                  | 标签被删除。                                  |
| `{ type: "subscription_restored", labels }` | 重新连接后恢复推送。`labels` 是完整目录。     |
| `{ type: "error", error }`                  | 订阅失败并已释放。                            |

### 工作区脚本 {#workspace-scripts}

`scripts.list(options?)` 返回所有脚本。`scripts.start(name, options?)` 和 `scripts.stop(name, options?)` 返回发生变化的 `PaseoWorkspaceScript`。三者都以主机返回的错误拒绝。

## `client.terminals` {#clientterminals}

终端操作需要一个支持工作区终端的主机。较旧的主机不会收到任何终端请求；SDK 会抛出一个要求更新主机的错误。

| 方法                | 结果                               | 行为                                                                  |
| ------------------- | ---------------------------------- | --------------------------------------------------------------------- |
| `create(options)`   | `Promise<PaseoTerminalHandle>`     | 创建一个归必填的 `workspaceId` 所有的终端。                           |
| `list(options?)`    | `Promise<PaseoTerminalListResult>` | 返回 `{ entries, requestId }`。省略过滤条件时列出此主机上的所有终端。 |
| `ref(terminalOrId)` | `PaseoTerminalHandle`              | 创建一个本地句柄，不发起请求，也不附加终端流。                        |

创建选项：

| 字段              | 含义                                                             |
| ----------------- | ---------------------------------------------------------------- |
| `workspaceId`     | 必填的活动工作区 ID。未知或已归档的 ID 会失败。                  |
| `cwd`             | 可选的进程绝对工作目录。默认为工作区目录；修改它不会改变所有权。 |
| `name`            | 可选的终端名称。                                                 |
| `command`、`args` | 可选的可执行文件和参数数组。省略时启动默认 shell。               |
| `size`            | 可选的初始视口：`{ rows, cols }`。                               |
| `requestId`       | 可选的请求关联 ID。                                              |

列表选项有 `workspaceId`、`cwd` 和 `requestId`。`workspaceId` 按所有权筛选，包括在工作区目录之外启动的终端。提供它时，`cwd` 不会限制结果。没有 ID 时，`cwd` 按工作区根目录过滤。每个条目包含 `id`、`workspaceId`、`cwd`、`name`，以及在已设置时的 `title`；`cwd` 是终端实际的起始目录，`title` 是手动设置或 shell 上报的标题。

终端句柄提供：

| 方法                            | 结果                                  | 行为                                                                         |
| ------------------------------- | ------------------------------------- | ---------------------------------------------------------------------------- |
| `current()`                     | `PaseoTerminal \| null`               | 来自创建、`ref(snapshot)` 或刷新的最近快照。由 ID 创建的句柄起初为空。       |
| `refresh(options?)`             | `Promise<PaseoTerminal \| null>`      | 获取终端快照；终端已不存在时返回 `null`。接受 `requestId`。                  |
| `write(data)`                   | `number`                              | 发送字面文本，不解释按键名称。返回输入的 UTF-16 长度。                       |
| `sendKeys(keys)`                | `number`                              | 展开按键标记并发送组合后的输入。返回其 UTF-16 长度。                         |
| `capture(options?)`             | `Promise<PaseoTerminalCaptureResult>` | 返回 `{ terminalId, lines, totalLines, requestId }`。                        |
| `kill(requestId?)`              | `Promise<void>`                       | 等待终端销毁完成。结束一个已被移除的终端也会成功。                           |
| `rename(title, options?)`       | `Promise<void>`                       | 设置标题（去除首尾空白，最多 200 个字符）。接受 `requestId` 和 `timeoutMs`。 |
| `subscribe(listener, options?)` | `PaseoTerminalSubscription`           | 先推送屏幕内容，再推送实时输出。参见[终端流](#terminal-streaming)。          |

`sendKeys()` 识别 `Enter`、`Tab`、`Escape`、`Space`、`BSpace`、`C-c`、`C-d`、`C-z`、`C-l`、`C-a` 和 `C-e`。其他字符串按字面传递。输入方法发送后不会等待命令执行，也不会确认终端已消费输入。

capture 接受可选的 `start`、`end`、`stripAnsi` 和 `requestId`。行范围从零开始、包含两端，跨越回滚缓冲区和视口。负数范围从末尾开始计数；省略范围时捕获所有行。`stripAnsi` 默认为 `true`。终端不存在时返回空行。

使用 `workspace.terminals.create(options?)` 和 `workspace.terminals.list(options?)` 可以从句柄提供工作区 ID。创建接受除 `workspaceId` 之外的相同选项；列表只接受 `requestId`。插件通过 `usePaseo()` 和处理函数的 `paseo` context 获得这些方法。

### 终端流 {#terminal-streaming}

`subscribe(listener, options?)` 返回一个订阅。调用它或调用 `release()` 即可停止。如果需要读取某段输入产生的输出，请先等待 `ready` 再写入。

```ts
const terminal = client.terminals.ref(terminalId);
let finish = () => {};
const finished = new Promise<void>((resolve) => {
  finish = resolve;
});

const stream = terminal.subscribe((event) => {
  if (event.type === "output") process.stdout.write(event.data);
  if (event.type === "replay" && event.replay.type === "data") {
    process.stdout.write(event.replay.data);
  }
  if (event.type === "exit" || event.type === "error") finish();
});

await stream.ready;
terminal.write("npm test; exit\r");
await finished;
await stream.release();
```

| 事件                         | 含义                                                                |
| ---------------------------- | ------------------------------------------------------------------- |
| `{ type: "output", data }`   | 实时 PTY 字节，类型为 `Uint8Array`。                                |
| `{ type: "replay", replay }` | 当前屏幕内容：`replay.type` 依次为 `begin`、若干 `data` 块、`end`。 |
| `{ type: "exit", error? }`   | 流已结束。有 `error` 表示主机无法继续推送，终端不一定已退出。       |
| `{ type: "error", error }`   | 主机拒绝订阅或订阅失败。被拒绝时 `ready` 会 reject。                |

`exit` 和 `error` 会释放订阅。新的重放随时可能开始（例如重新连接之后），因此请在收到 `begin` 时清空屏幕。`begin` 可能带有 `rows`、`cols` 和 `retainedHistoryLines`。

| 选项        | 含义                                                                                                                            |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `restore`   | `{ mode, scrollbackLines? }`。`full-snapshot`（默认）重放屏幕和回滚内容，`visible-snapshot` 重放屏幕和最近的行，`live` 不重放。 |
| `signal`    | 中止它会释放订阅。传入已中止的 signal 会抛出错误。                                                                              |
| `requestId` | 请求关联 ID。                                                                                                                   |

客户端未连接或主机不支持工作区终端时，`subscribe` 会抛出错误。`paseo.dispose()` 和关闭客户端都会结束所有订阅。

## `client.providers` {#clientproviders}

| 方法                                  | 结果                          | 行为                                                                                                                      |
| ------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `waitForReady(options?)`              | `PaseoProviderSnapshotResult` | 等待直到没有 Provider 处于加载中。默认超时：60 秒。当 daemon 无法关联工作区快照时，以要求更新主机的错误 reject。          |
| `snapshot(options?)`                  | `PaseoProviderSnapshotResult` | 立即返回当前目录。                                                                                                        |
| `refresh(options?)`                   | 确认                          | 强制刷新所有或所选 Provider 的目录。                                                                                      |
| `listAvailable()`                     | 可用性结果                    | 报告已安装 Provider 的可用性。                                                                                            |
| `listModels(provider, options?)`      | 模型结果                      | 为某个 Provider 和目录发现模型。                                                                                          |
| `listModes(provider, options?)`       | 模式结果                      | 发现权限模式或运行模式。                                                                                                  |
| `listControls(draftConfig, options?)` | `PaseoProviderControlsResult` | 返回草稿 Agent 将显示的控件以及将使用的选项，由 daemon 根据 `config.json` 默认值和草稿自身的 `providerOptions` 解析得出。 |
| `listFeatures(draftConfig, options?)` | `PaseoProviderFeaturesResult` | 已弃用；请改用 `listControls`。                                                                                           |
| `diagnostic(provider)`                | 诊断结果                      | 返回人类可读的设置诊断信息。                                                                                              |
| `listUsage(options?)`                 | `PaseoProviderUsageResult`    | 已弃用；请改用 [`usage.list`](#clientusage)。                                                                             |
| `subscribe(handler)`                  | 取消订阅函数                  | 请求之后的目录更新；取消订阅会释放这项需求。                                                                              |

## `client.usage` {#clientusage}

| 方法             | 结果          | 行为                                                     |
| ---------------- | ------------- | -------------------------------------------------------- |
| `list(options?)` | `{ reports }` | 读取每个账户的用量报告，来源包括 Provider 和插件用量源。 |

选项包括 `agentId`（该 Agent 使用的账户）、`reportIds`（不能与 `agentId` 同时使用）、`forceRefresh`、`onReport`、`requestId` 和 `timeoutMs`。`onReport` 在主机生成每份报告时接收它。较旧的主机不会调用它，会忽略 `forceRefresh`，并且对 `agentId` 返回空列表。

```ts
const { reports } = await client.usage.list({
  onReport: (report) => console.log(report.sourceLabel, report.report.status),
});
```

## `client.config` {#clientconfig}

`config.get(requestId?)` 返回 daemon 的可变配置。

`config.patch(patch, requestId?)` 会校验、持久化并返回更新后的配置。这个管理接口用于主机配置，而不是针对单个 Agent 的选择。一次 patch 会影响使用该 daemon 的每个客户端和之后的每个 Agent。

## `client.hosts` {#clienthosts}

管理连接到所选 daemon 的主机。管理连接的 daemon 和目标主机都必须支持已连接主机功能。

```ts
const directory = await client.hosts.list();
const registration = await client.hosts.add({
  connection: "ssh://deploy@build-box",
  label: "Build box",
  metadata: { team: "infra" },
  sourceKey: "build-box",
});
await client.hosts.update(registration.registrationId, { enabled: false });
await client.hosts.remove(registration.registrationId);
```

`list()` 返回 `{ self: { serverId, label }, hosts }`。每个主机包括注册 ID 和服务器 ID、标签、经过认证的来源、字符串元数据、启用状态、连接状态、不含凭据的目标描述、上次在线和重试时间戳，以及带恢复说明的错误。它不会返回凭据。语法有效但无法访问的连接会被保存并重试。无效语法会直接报错，不会保存。

`update(registrationId, patch)` 接受 `label`、`metadata`、`enabled`、`connection` 和 `replaceIdentity`。元数据会替换整个映射。替换连接会保留预期的服务器 ID，除非通过 `replaceIdentity: true` 显式接受新目标。

`observe()` 返回一个由调用方持有的订阅。等待 `ready`，订阅快照和 `hosts.changed` 更新，然后调用 `release()`。重新连接后，观察会恢复并提供当前快照。

```ts
const remote = await client.hosts.client("srv_build_box");
try {
  const workspaces = await remote.workspaces.list();
  const providers = await remote.providers.listAvailable();
  await remote.agents.ref("agent_on_build_box").send("Continue the investigation");
} finally {
  await remote.dispose();
}
```

`client(serverId)` 返回一个由调用方持有的 `PaseoApi`，通过所选 daemon 绑定到该目标。普通 API 的签名不变。路径和 ID 属于目标主机。选择本地服务器 ID 会返回本地作用域。路由支持一跳。

释放一个作用域会释放它的观察，不会关闭同级作用域或删除已保存的主机。释放源作用域会同时释放派生作用域。观察通过普通客户端生命周期恢复。连接过程中，新请求使用现有的有界发送队列；断开连接时请求会失败。连接丢失会清除旧的等待项和排队发送项。普通的不可恢复请求不会重放；现有的已确认或幂等创建恢复会保留其请求身份。已提交但响应丢失的请求会以 `DaemonConnectionError` 拒绝（`code: "DAEMON_CONNECTION_LOST"`），并附带可选的 `outcome: "unknown"` 和已知的 `serverId`。重试修改操作前，请先检查目标状态。

注册和获取主机失败时会提供稳定的 `code`：`host_unknown`、`host_disabled`、`host_offline`、`permission_denied`、`unsupported_capability`、`authentication_failed`、`server_id_mismatch`、`self_host` 或 `duplicate_host`。普通 RPC 权限代码（包括 `access_denied`）保持不变。多路复用属于传输层；调用方使用相同的客户端/API 操作和生命周期。发现主机不会授予执行权限。

## 错误与清理 {#errors-and-cleanup}

连接、校验、拒绝和超时失败都会让对应的 promise reject。轮次的结果通过 `PaseoAgentRunResult.status` 返回，因为权限和 Provider 错误是 Agent 预期内的状态。

请始终在 `finally` 中关闭客户端。关闭客户端会移除它的本地监听器和网络连接；它不会停止 Agent，也不会归档工作区。

## Provider 选项 {#provider-options}

Provider 选项是传给 Provider 的一个不透明的 `Record<string, unknown>`。如何校验和应用它由 Provider 决定。Claude、Codex 和 OpenCode 使用严格的 schema：未知或拼错的键会使 Agent 创建失败，并在错误信息中指出该键。不处理选项的 Provider 会忽略这个记录。Pi、OMP、ACP 和插件 Provider 会解释它们自己的键。

你可以在两个地方设置选项：

- **Provider 默认值**：`config.json` → `agents.providers.<id>.options`。
- **单个 Agent**：`client.agents.create()` 中的 `config.options`（协议中的名称是 `providerOptions`），或在运行中的 Agent 上调用 `agent.setOptions(patch)`。

在会话启动或恢复时，daemon 会把 Agent 的选项深度合并到 Provider 默认值之上。普通对象递归合并；数组、标量和 `null` 会替换基础值。只有 Agent 自己的选项会被保存。修改 `config.json` 中的默认值会在下次启动或恢复时生效。

例如，先设置一次 Codex 默认值：

```json
{
  "agents": {
    "providers": {
      "codex": {
        "options": {
          "sandbox_mode": "read-only",
          "approval_policy": "never",
          "sandbox_workspace_write": { "network_access": false }
        }
      }
    }
  }
}
```

然后用 `config.options: { sandbox_mode: "workspace-write" }` 创建一个 Agent。它会得到 `workspace-write`，同时保留 `approval_policy: "never"` 和 `sandbox_workspace_write.network_access: false`。没有单独选项的 Agent 会得到上面的默认值。

Provider 选项不是主机边界。它们约束的是 Agent CLI，而 Agent CLI 以你的用户身份运行在你的机器上。对于不受信任的工作，请在容器或单独的机器上运行 daemon。参见[安全](/docs/security)。

### Codex {#codex}

把写入限制在一个目录内，切断网络访问，并停止审批提示，让运行可以无人值守：

```ts
import { createPaseoClient } from "@getpaseo/client";

const client = createPaseoClient({ url: "ws://127.0.0.1:6767/ws" });
await client.connect();

const agent = await client.agents.create({
  config: {
    provider: "codex/gpt-5.5",
    options: {
      approval_policy: "never",
      sandbox_mode: "workspace-write",
      sandbox_workspace_write: {
        writable_roots: ["/Users/me/dev/storefront"],
        network_access: false,
        exclude_slash_tmp: true,
      },
      web_search: "disabled",
    },
  },
  cwd: "/Users/me/dev/storefront",
  prompt: "Fix the failing checkout test.",
});

const result = await agent.waitForFinish();
console.log(result.status, result.lastMessage);

await client.close();
```

| 选项                      | 取值                                                                              |
| ------------------------- | --------------------------------------------------------------------------------- |
| `approval_policy`         | `untrusted`、`on-request`、`never` 或 `{ granular: { … } }`                       |
| `sandbox_mode`            | `read-only`、`workspace-write`、`danger-full-access`                              |
| `sandbox_workspace_write` | `writable_roots`、`network_access`、`exclude_slash_tmp`、`exclude_tmpdir_env_var` |
| `web_search`              | `disabled`、`cached`、`indexed`、`live`                                           |
| `features`                | `multi_agent_v2`、`network_proxy`（布尔值，或代理/域名策略对象）                  |

`approval_policy: "never"` 只是去掉了提示。Agent 被允许接触什么由 `sandbox_mode` 决定。设置 `never` 而不设置沙箱模式，会让无人值守的 Agent 拥有完全访问权限。

### Claude {#claude}

开启 Claude 自己的沙箱，把写入限制在项目内，禁止读取凭据目录，并只允许两个域名：

```ts
import { createPaseoClient } from "@getpaseo/client";

const client = createPaseoClient({ url: "ws://127.0.0.1:6767/ws" });
await client.connect();

const agent = await client.agents.create({
  config: {
    provider: "claude/claude-sonnet-5",
    options: {
      disallowedTools: ["WebFetch"],
      sandbox: {
        enabled: true,
        failIfUnavailable: true,
        allowUnsandboxedCommands: false,
        filesystem: {
          allowWrite: ["/Users/me/dev/storefront"],
          denyRead: ["/Users/me/.ssh", "/Users/me/.aws"],
        },
        network: {
          allowedDomains: ["registry.npmjs.org", "github.com"],
          strictAllowlist: true,
        },
      },
    },
  },
  cwd: "/Users/me/dev/storefront",
  prompt: "Install dependencies and run the focused test.",
});

const result = await agent.waitForFinish();
console.log(result.status, result.lastMessage);

await client.close();
```

| 选项                    | 取值                                                                                                    |
| ----------------------- | ------------------------------------------------------------------------------------------------------- |
| `allowedTools`          | Agent 可以不经询问就使用的工具名称                                                                      |
| `disallowedTools`       | Agent 永远不能使用的工具名称                                                                            |
| `additionalDirectories` | Agent 可以访问的额外目录                                                                                |
| `sandbox`               | `enabled`、`failIfUnavailable`、`allowUnsandboxedCommands`、`excludedCommands`、`filesystem`、`network` |
| `settings`              | `permissions`（`allow`/`ask`/`deny` 规则列表）以及嵌套的 `sandbox`                                      |

`failIfUnavailable: true` 会在无法建立沙箱时让 Agent 启动失败。不设置时，Claude 会在没有沙箱的情况下运行。

`sandbox.filesystem` 接受 `allowWrite`、`denyWrite`、`allowRead` 和 `denyRead`。`sandbox.network` 接受 `allowedDomains`、`deniedDomains`、`strictAllowlist` 以及代理设置。

### OpenCode {#opencode}

允许读取和编辑，禁止任何超出项目范围的访问，并按模式控制 shell 命令：

```ts
import { createPaseoClient } from "@getpaseo/client";

const client = createPaseoClient({ url: "ws://127.0.0.1:6767/ws" });
await client.connect();

const agent = await client.agents.create({
  config: {
    provider: "opencode/opencode/gpt-5.5",
    options: {
      permission: {
        read: "allow",
        edit: "allow",
        webfetch: "deny",
        external_directory: "deny",
        bash: {
          "git status": "allow",
          "git diff*": "allow",
          "git push*": "deny",
          "*": "ask",
        },
      },
    },
  },
  cwd: "/Users/me/dev/storefront",
  prompt: "Implement the requested change and show me the diff.",
});

const result = await agent.waitForFinish();
console.log(result.status, result.lastMessage);

await client.close();
```

每项权限的取值是 `ask`、`allow` 或 `deny`。带有目标的工具（`read`、`edit`、`glob`、`grep`、`list`、`bash`、`task`、`external_directory`、`repo_clone`、`repo_overview`、`lsp`、`skill`）还接受一个模式映射，其中后面的键作为兜底。没有目标的工具（`todowrite`、`question`、`webfetch`、`websearch`、`codesearch`、`doom_loop`）只接受单个操作值。

把 `permission: "deny"` 写成单个字符串，会一次性应用到所有工具。

`ask` 会在 Paseo 中变成一个权限请求，请求待处理期间 `waitForFinish()` 返回 `permission`。无人值守的运行请使用 `allow` 和 `deny`。如何响应待处理的请求，请参见 [Provider 与事件](/docs/sdk/providers-and-events)。

### 模式与选项 {#modes-and-options}

`modeId` 从 Provider 公布的列表中选择一个 Paseo 模式，daemon 会在应用中显示这个列表，并通过 [Provider 与事件](/docs/sdk/providers-and-events)报告它。`options` 是 Provider 自己的配置。两者是独立的控制项，可以同时设置：

```ts
config: {
  provider: "codex/gpt-5.5",
  modeId: "full-access",
  options: {
    approval_policy: "never",
    sandbox_mode: "read-only",
  },
}
```

两者重叠时，以 `options` 为准。上例中，即使 `full-access` 本来会授予更多权限，Codex 仍以只读方式运行。
