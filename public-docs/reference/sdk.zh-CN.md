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
| `subscribeAttention(listener)`         | 订阅                                | 当某个 Agent 需要人处理时发出通知。见 [Agent 提醒](#agent-attention)。                    |
| `listRecentProviderSessions(options?)` | `PaseoRecentProviderSessionsResult` | 列出可以导入的 Provider 会话。见 [Provider 会话](#provider-sessions)。                    |
| `import(options)`                      | `PaseoAgentHandle`                  | 把一个 Provider 会话导入为 Agent。                                                        |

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

### Agent 提醒 {#agent-attention}

`subscribeAttention(listener)` 投递主机实时发出的提醒：某个 Agent 完成、出错或等待权限确认时发出。它并非每个回合一个事件：如果回合结束时该 Agent 仍在等待它启动的其他 Agent，不会发出 `finished` 提醒；已有待处理的权限请求时，新到的权限请求不会再次提醒。无需先列出或跟踪 Agent。调用返回值或 `release()` 即可停止。

```ts
const attention = paseo.agents.subscribeAttention((event) => {
  if (event.type === "error") {
    console.error(event.error);
    return;
  }
  console.log(event.agentId, event.reason, event.timestamp);
});
await attention.ready;

// 用完之后
await attention.release();
```

| 事件                                                | 含义                                              |
| --------------------------------------------------- | ------------------------------------------------- |
| `{ type: "attention", agentId, reason, timestamp }` | `reason` 为 `finished`、`error` 或 `permission`。 |
| `{ type: "error", error }`                          | 订阅失败，并且已经释放。                          |

带父级的 Agent 和后台 Agent 不会发出提醒。

事件只包含实时内容。断开连接期间发出的提醒不会重放；要补齐这段时间，请读取各个 Agent 的 `requiresAttention` 和 `attentionReason`。

接收事件需要 `workspace.read` 或 `hub.execute` 权限。有 `daemon.read` 但两者都没有的调用方，订阅的 `ready` 会正常 resolve，但收不到任何事件。

当客户端未连接，或主机不支持 `features.explicitEventSubscriptions` 时，`subscribeAttention` 会抛出错误。`paseo.dispose()` 和关闭客户端都会结束订阅。

### Provider 会话 {#provider-sessions}

Provider 会保存自己的会话，包括在 Paseo 之外开始的会话。`listRecentProviderSessions` 返回还没有 Agent 持有的会话，最近活动的排在前面；`import` 把其中一个变成 Agent。

```ts
const { entries } = await paseo.agents.listRecentProviderSessions({ cwd: "/repo/app" });
const session = entries[0];
if (session) {
  const agent = await paseo.agents.import({
    providerId: session.providerId,
    providerHandleId: session.providerHandleId,
    cwd: session.cwd,
  });
}
```

| 列表选项    | 含义                                                                          |
| ----------- | ----------------------------------------------------------------------------- |
| `cwd`       | 只返回该目录的会话。                                                          |
| `providers` | 只返回这些 Provider ID 的会话。                                               |
| `since`     | 只返回在这个 ISO 8601 时间或之后活动过的会话。                                |
| `limit`     | 返回条数，最多 200。默认 20。                                                 |
| `query`     | 搜索文本，不区分大小写。空白值会被忽略。需要 `features.importSessionSearch`。 |

结果包含 `entries`，每一项有 `providerId`、`providerLabel`、`providerHandleId`、`cwd`、`title`、`firstPromptPreview`、`lastPromptPreview` 和 `lastActivityAt`。`filteredAlreadyImportedCount` 是因为已有 Agent 持有而被略去的会话数。`providerErrors` 列出无法列出会话的 Provider。没有内容可报告时，这两个字段不会出现。

| 导入选项                         | 含义                                                                                            |
| -------------------------------- | ----------------------------------------------------------------------------------------------- |
| `providerId`、`providerHandleId` | 必填。列表中给出的会话。                                                                        |
| `cwd`                            | 必填。列表中给出的会话目录。                                                                    |
| `workspaceId`                    | 导入到这个工作区。需要 `features.importSessionWorkspaceTarget`。                                |
| `newWorkspace`                   | 设为 `true` 时为 `cwd` 创建一个新工作区并导入。较旧的主机会忽略它，使用该目录上已打开的工作区。 |
| `labels`                         | Agent 的标签。                                                                                  |

`workspaceId` 和 `newWorkspace` 只能传一个。两者都不传时，Agent 加入 `cwd` 上已打开的工作区；没有的话，Paseo 会创建一个。

列出会话需要 `workspace.read` 权限，导入需要 `workspace.write`。两者都接受 `requestId` 和 `timeoutMs`。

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
| `provider`                                               | Provider ID 或 `null`                      | Agent 使用的 Provider。                                                                                                                                      |
| `title`                                                  | `string \| null`                           | Agent 标题。                                                                                                                                                 |
| `labels`                                                 | 标签或 `null`                              | Agent 上的标签。                                                                                                                                             |
| `model`                                                  | `string \| null`                           | 选定的模型。                                                                                                                                                 |
| `currentModeId`                                          | `string \| null`                           | 当前使用的模式。                                                                                                                                             |
| `thinkingOptionId`                                       | `string \| null`                           | 配置的思考选项；`null` 也表示 Provider 默认值。                                                                                                              |
| `effectiveThinkingOptionId`                              | `string \| null`                           | 实际使用的思考选项，包括 Provider 默认值。                                                                                                                   |
| `requiresAttention`                                      | `boolean \| null`                          | Agent 是否在等待查看。                                                                                                                                       |
| `attentionReason`                                        | 原因或 `null`                              | 需要关注的原因。                                                                                                                                             |
| `attentionTimestamp`                                     | `string \| null`                           | 开始需要关注的时间。                                                                                                                                         |
| `sessionMetrics`                                         | 指标或 `null`                              | Provider 报告的会话指标。                                                                                                                                    |
| `createdAt`                                              | `string \| null`                           | 创建时间戳。                                                                                                                                                 |
| `updatedAt`                                              | `string \| null`                           | 最后更新时间戳。                                                                                                                                             |
| `lastUserMessageAt`                                      | `string \| null`                           | 最后一条用户消息的时间戳。                                                                                                                                   |
| `background`                                             | `boolean \| null`                          | 在默认列表、标签页和通知中隐藏。                                                                                                                             |
| `current()`                                              | `PaseoAgent \| null`                       | 此句柄观察到的当前详细值；从不发起请求。                                                                                                                     |
| `refresh(requestId?)`                                    | `PaseoAgentRefetchResult \| null`          | 获取当前的 Agent 及其所在项目。                                                                                                                              |
| `reload(options?)`                                       | `Promise<PaseoAgentRefetchResult \| null>` | 使用当前配置重新打开 Provider 会话并重新运行会话打开钩子。会中断正在进行的轮次并返回刷新后的快照。选项：`requestId`。                                        |
| `send(text, options?)`                                   | `Promise<void>`                            | 在 daemon 接受提示词后 resolve。                                                                                                                             |
| `cancel(options?)`                                       | `Promise<void>`                            | 停止正在进行的轮次。                                                                                                                                         |
| `delete(options?)`                                       | `Promise<void>`                            | 永久删除 Agent 及其历史记录。要保留它们，请用 `archive()`。                                                                                                  |
| `unarchive(options?)`                                    | `Promise<void>`                            | 取消归档 Agent，但不重新加载。需要 `features.unarchiveAgent`。                                                                                               |
| `clearAttention(options?)`                               | `Promise<void>`                            | 清除 Agent 的待关注状态。                                                                                                                                    |
| `update(patch, options?)`                                | `Promise<void>`                            | 设置 `title` 并合并 `labels`。空白标题会被忽略；未传入的标签保持不变。                                                                                       |
| `applyConfig(patch, options?)`                           | `Promise<{ notice }>`                      | 一次性更改模型、模式、思考选项和 Provider 选项。见[更改运行中的 Agent](#change-a-running-agent)。                                                            |
| `rewind(options)`                                        | `Promise<void>`                            | 把对话、文件或两者回退到较早的某条用户消息。                                                                                                                 |
| `buildForkContext(options?)`                             | `Promise<PaseoAgentForkContextResult>`     | 把 Agent 的历史打包成附件，供新 Agent 使用。                                                                                                                 |
| `switchProvider(options)`                                | `Promise<PaseoAgentSwitchProviderResult>`  | 把对话切换到另一个 Provider，不发送提示词。                                                                                                                  |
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

从 `workspaceId` 到 `background` 的属性反映句柄最近观察到的快照。由 `ref()` 得到的句柄在 `refresh()`、`reload()`、`run()`、`waitForFinish()`、时间线重新获取或 `subscribe()` 投递快照之前，这些属性都读作 `null`。已观察到的快照中的可选值也读作 `null`。当你需要整个快照，或需要区分这些状态时，请调用 `current()`。

`PaseoAgentRunResult` 包含 `status`、`final`、`error` 和 `lastMessage`。存在 `final` 时会刷新句柄。

`PaseoAgentCommandsResult` 包含 `agentId`、`commands` 和 `error`。每条命令都有 `name`、`description`、`argumentHint`，以及取值为 `"command"` 或 `"skill"` 的可选 `kind`。无法回答的 Provider 会在 `error` 中报告，而不是 reject；完全不提供命令列表的 Provider 返回空数组。

### 时间线句柄 {#timeline-handle}

`agent.timeline.refetch(options?)` 获取单页有界时间线（最多 200 条记录和 512 KiB，且始终至少返回 1 条完整记录）。选项有 `direction`、`cursor`、`limit`、`projection`、`wholeTurns`、`requestId`、`timeoutMs` 和 `signal`。省略 `limit` 或传入 `0` 会返回一页默认有界数据，存在更早历史时 `hasOlder` 为真。`wholeTurns: true` 会在主机单页预算内把 `tail` 或 `before` 页尽量向前扩展到所触及的最早一轮开头；超长轮次可能跨页，需要读取更早条目时请用 `startCursor` 继续请求 `before` 页，或直接使用 `pages()`。缺少 `features.wholeTurnTimeline` 的旧版主机会忽略 `wholeTurns`，按 `limit` 返回单页记录。

`agent.timeline.pages(options?)` 返回一个 `AsyncIterable`，每次通过一次 RPC 逐页遍历有界时间线，绝不发送 `limit: 0`。未传 `cursor` 时从 `"tail"` 开始，沿 `"before"` 向前遍历；传入 `cursor` 且未指定 `direction`，或指定 `direction: "after"` 时，沿 `"after"` 向后遍历。选项有 `direction`、`cursor`、`limit`（默认 `200`，必须是正整数，受主机单页预算上限约束）、`projection`、`wholeTurns`（仅向前遍历有效）、`timeoutMs` 和 `signal`。如果主机返回非单调游标、报告 reset / staleCursor / gap，或在遍历中途切换 epoch，迭代会 reject。

`agent.timeline.fetchAll(options?)` 通过 `pages()` 从尾部向前翻页，按时间正序返回 `{ agentId, agent, epoch, projection, entries, window, startCursor, endCursor, hasOlder, truncated, pageCount, totalCount? }`。选项有 `pageSize`（默认 `200`）、`maxEntries`、`projection`、`timeoutMs` 和 `signal`。不要在长对话上使用 `fetchAll()`，因为它会把条目缓冲到内存中并逐页发出多次 RPC；只需要最近窗口时请用 `refetch()`，需要流式读取并提前停止时请用 `pages()`。

`agent.timeline.subscribe(handler)` 为该 Agent 建立网络订阅需求，并在重连后恢复它。它返回的取消订阅函数会释放这项需求；开始工作之前，请 await `unsubscribe.ready` 以等待 daemon 的初始确认。投递只包含实时内容。重连时会发出一个本地的 `subscription_restored` 事件；错过的历史请用 `refetch()` 显式请求。实时的替换会使之前的 epoch 失效；实时的回退会移除一段条目并保持 epoch 不变。回调的形状、分页和失败行为见 [Provider 与事件](/docs/sdk/providers-and-events#follow-timeline-events)。

`agent.timeline.search(query, options?)` 搜索整个历史，返回 `{ epoch, locations, nextCursor }`。每个位置包含匹配消息的 `seq` 和 `role`，当前版本的主机还会给出匹配次数 `count`。把 `nextCursor` 作为 `cursor` 传入即可获取下一页；`null` 表示没有下一页。如果历史在两页之间发生变化，请求会 reject，需要从第一页重新搜索。

`agent.timeline.listPrompts(options?)` 返回 `{ epoch, prompts }`，历史中的每条提示词对应一项 `{ seq, timestamp, preview }`。需要 `features.agentTimelinePromptIndex`。两个方法都接受 `requestId` 和 `timeoutMs`。

### 更改运行中的 Agent {#change-a-running-agent}

本节的方法，以及 `cancel`、`delete`、`unarchive`、`clearAttention` 和 `update`，都接受 `requestId` 和 `timeoutMs`。`rewind` 和 `buildForkContext` 把它们与其他字段放在同一个对象里。

`applyConfig` 在一次请求中接收 `{ model?, modeId?, thinkingOptionId?, options? }`，因此这些更改之间不会插入其他操作。`model: null` 和 `thinkingOptionId: null` 恢复 Provider 默认值。`options` 的规则与 `setOptions` 相同：顶层键替换原值，`null` 移除键。传入 `expectedProvider` 后，如果 Agent 已切换到其他 Provider，更改会被拒绝。Provider 拒绝时，部分字段仍可能已经生效。需要 `features.agentConfigApply`。

```ts
const { notice } = await agent.applyConfig(
  { model: "gpt-5.5", thinkingOptionId: "high" },
  { expectedProvider: "codex" },
);
if (notice) console.log(notice.message);
```

`rewind` 接收 `{ messageId, mode }`，`mode` 为 `conversation`、`files` 或 `both`。`capabilities` 说明 Agent 支持哪些模式。需要 `features.rewind`。

`buildForkContext` 接收 `{ boundaryCursor?, boundaryMessageId? }`，用于在历史中的某一点截止。它返回 `{ attachment, itemCount, boundaryMessageId, boundaryCursor }`；创建新 Agent 时把 `attachment` 放进 `attachments`。没有历史时它是 `null`。需要 `features.agentForkContext`，使用 `boundaryCursor` 还需要 `features.agentForkContextCursor`。

`switchProvider` 接收 `{ provider, model?, modeId?, thinkingOptionId?, options?, activeTurnBehavior? }`，返回 `{ agent }`。`provider` 是 Provider ID，`model` 单独传入。它不发送提示词：下一条提示词会在新 Provider 上运行，并附带之前对话的摘要。队列中等待的消息也会在新 Provider 上运行。有轮次正在进行时，切换会被拒绝；传入 `activeTurnBehavior: "interrupt"` 则会先确认新 Provider 可用，再停止该轮次。Agent 正在等待权限回应时，切换总会被拒绝。切换被拒绝时抛出 `AgentProviderSwitchError`。需要 `features.imperativeProviderSwitch`。

```ts
await agent.switchProvider({ provider: "codex", model: "gpt-5.5" });
await agent.send("Continue where we left off.");
```

如果要等当前轮次结束后再切换，发送一条带 `providerSwitch` 的排队消息，它接收同样的 Provider 和设置。在它之前排队的消息在当前 Provider 上运行；它和之后的消息在新 Provider 上运行。`activeTurnBehavior` 为其他值，或同时传入 `sessionMode` 时，`send` 和 `run` 会拒绝 `providerSwitch`；请用 `providerSwitch.modeId` 设置模式。

```ts
await agent.send("Review what you see so far.", {
  activeTurnBehavior: "queue",
  providerSwitch: { provider: "codex", model: "gpt-5.5" },
});
```

`respondToPermission` 在回应发出后 resolve。传入 `wait: true` 可等到主机确认后再 resolve，时限为 `timeoutMs`（默认 15 秒）。

如果某个方法需要的主机功能不受主机支持，它会以 `HostFeatureUnsupportedError` reject。

### Provider 子 Agent {#provider-subagents}

`agent.providerSubagents` 读取 Provider 在该 Agent 会话内部运行的子 Agent。它们不是 Paseo 子 Agent。

| 方法                             | 结果                       | 行为                                                                                                                 |
| -------------------------------- | -------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `list(options?)`                 | `Promise<{ subagents }>`   | `includeArchived` 会包含已归档的子 Agent。需要 `features.providerSubagents`。                                        |
| `timeline(subagentId, options?)` | 一页时间线                 | 选项：`direction`、`cursor`、`limit`。需要 `features.projectedSubagentTimeline`。                                    |
| `archive(options?)`              | `{ archived, skippedIds }` | 归档已结束的子 Agent。用 `subagentIds` 或 `parentSubagentId` 缩小范围。需要 `features.providerSubagentArchive`。     |
| `subscribe(handler)`             | 订阅对象                   | 实时投递 `upsert`、`timeline`、`remove`、`subscription_restored` 和 `error` 事件。调用 `list()` 前先 await `ready`。 |

```ts
const events = agent.providerSubagents.subscribe((event) => {
  if (event.type === "upsert") console.log(event.subagent.id, event.subagent.status);
});
await events.ready;
const { subagents } = await agent.providerSubagents.list();
```

事件不包含历史。收到 `subscription_restored` 后，请再次调用 `list()`。

## `client.projects` {#clientprojects}

| 方法                                      | 结果                       | 行为                                                                   |
| ----------------------------------------- | -------------------------- | ---------------------------------------------------------------------- |
| `list(options?)`                          | `PaseoProjectListResult`   | 列出每个已注册的项目，包括没有活动工作区的项目。                       |
| `subscribe(handler)`                      | 取消订阅函数               | 请求之后的项目更新；取消订阅会释放这项需求。初始状态由 `list()` 提供。 |
| `add(cwd, options?)`                      | `PaseoProject`             | 将主机上的一个目录注册为项目。                                         |
| `rename(projectId, customName, options?)` | `{ customName }`           | 设置自定义名称。`null` 恢复 Paseo 推导出的名称。                       |
| `remove(projectId, options?)`             | `PaseoProjectRemoveResult` | 移除项目并归档其工作区。                                               |

显式的事件观察和清理见 [Provider 与事件](/docs/sdk/providers-and-events#follow-provider-catalog-changes)。

```ts
const project = await paseo.projects.add("/Users/me/dev/storefront");
await paseo.projects.rename(project.projectId, "Storefront");

const result = await paseo.projects.remove(project.projectId);
if (result.status === "blocked") {
  for (const { workspaceId, warnings } of result.blocked) {
    console.warn(workspaceId, warnings.map((warning) => warning.message).join(" "));
  }
  console.warn("Already archived:", result.removedWorkspaceIds);
}
```

`remove` 接受 `{ force?, requestId?, timeoutMs? }`，resolve 为以下两种结果之一：

- `{ status: "removed", removedWorkspaceIds }`。
- 当某个工作区有警告时为 `{ status: "blocked", blocked, removedWorkspaceIds }`，项目会保留。`blocked` 列出每个工作区及其 `PaseoArchiveWarning[]`，与[工作区归档](#workspace-archive)的警告相同。`removedWorkspaceIds` 通常为空；如果警告是在移除过程中出现的，其中列出的工作区已经归档。

传 `force: true` 时，Paseo 跳过检查（包括插件检查）并移除项目。除非设置了 `timeoutMs`，`remove` 没有截止时间。

`add`、`rename` 和 `remove` 需要 `workspace.manage` 权限，接受 `requestId` 和 `timeoutMs`。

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

| 成员                                     | 结果                                    | 行为                                                                                          |
| ---------------------------------------- | --------------------------------------- | --------------------------------------------------------------------------------------------- |
| `id`                                     | `string`                                | 稳定的 daemon 工作区 ID。                                                                     |
| `projectId`                              | `string \| null`                        | 拥有该工作区的项目 ID。                                                                       |
| `directory`                              | `string \| null`                        | 文件系统工作目录。                                                                            |
| `name`                                   | `string \| null`                        | 显示标题或推导出的工作区名称。                                                                |
| `status`                                 | 工作区状态或 `null`                     | 当前聚合工作区状态。                                                                          |
| `metadata`                               | `Record<string, JsonValue> \| null`     | 插件保存在该工作区上的数据。Paseo 从不读取其中的键。                                          |
| `agents.create(options)`                 | `Promise<PaseoAgentHandle>`             | 在该工作区内创建 Agent，无需重复提供工作区 ID 或目录。                                        |
| `terminals`                              | `PaseoWorkspaceTerminalActions`         | 绑定到该工作区 ID 的 `create(options?)` 和 `list(options?)`。                                 |
| `current()`                              | `PaseoWorkspace \| null`                | 最近观察到的工作区快照；从不发起请求。                                                        |
| `refresh(options?)`                      | `Promise<PaseoWorkspace \| null>`       | 获取最新的工作区快照。选项：`requestId`。                                                     |
| `setTitle(title, requestId?)`            | `Promise<{ title: string \| null }>`    | 设置自定义标题；传入 `null` 恢复推导出的工作区名称。                                          |
| `setMetadata(patch)`                     | `Promise<void>`                         | 替换顶层插件元数据键；`null` 移除该键。需要主机支持 `entityMetadata`。                        |
| `setPinned(pinned)`                      | `Promise<{ pinnedAt: string \| null }>` | 在侧边栏中置顶或取消置顶该工作区。                                                            |
| `setLabel(name, { assigned, color? })`   | `Promise<{ labels: string[] }>`         | 分配或移除标签。`color` 只对目录中的新名称生效。                                              |
| `setBaseBranch({ baseRef, requestId? })` | `Promise<{ baseRef: string \| null }>`  | 更新用于 diff 和变更请求的基础分支引用。                                                      |
| `archive(options?)`                      | `Promise<PaseoWorkspaceArchiveResult>`  | 归档该工作区。见[工作区归档](#workspace-archive)。                                            |
| `subscribe(handler)`                     | 取消订阅函数                            | 将工作区目录更新过滤到此 ID 的本地监听器。                                                    |
| `clearAttention(options?)`               | `Promise<void>`                         | 清除该工作区中 Agent 的待关注状态。                                                           |
| `markUnread(options?)`                   | `Promise<void>`                         | 把最近更新的已读 Agent 标为未读。没有可标记的 Agent 时拒绝。                                  |
| `refreshChangeRequest(options?)`         | `Promise<WorkspaceChangeRequest>`       | 查询当前分支的 pull request 或 merge request。见[工作区变更请求](#workspace-change-request)。 |
| `scripts`                                | `PaseoWorkspaceScriptsHandle`           | `paseo.json` 中的脚本和服务。见[工作区脚本](#workspace-scripts)。                             |
| `inspectRecovery(options?)`              | `Promise<PaseoWorkspaceRecoveryState>`  | 说明已归档的工作区能否恢复。                                                                  |
| `restore(options?)`                      | `Promise<void>`                         | 恢复已归档的工作区。未设置 `timeoutMs` 时一直等待。                                           |

### 工作区归档 {#workspace-archive}

`archive` 接受 `{ force?, requestId? }`。不传 `force` 时，任何警告都会阻止归档：结果为 `archivedAt: null`，`error` 为一行摘要（第一条警告；如果由插件报告，前面加上插件名称；并注明其余警告的数量），`warnings: PaseoArchiveWarning[]`。不做任何更改。传入 `force: true` 时，Paseo 会跳过这些检查（包括插件检查）并归档。见[刷新和归档句柄](/docs/sdk/agents-and-workspaces#refresh-and-archive-a-handle)。

`PaseoArchiveWarning` 为 `{ message, code?, params?, plugin? }`。警告由插件报告时，`plugin` 为 `{ id, name }`。

位置参数形式 `archive(workspaceOrId, requestId)` 和 `handle.archive(requestId)` 已弃用，请改为传入 `{ requestId }`。

### 工作区变更请求 {#workspace-change-request}

`workspace.changeRequest` 是工作区当前检出分支的 pull request 或 merge request，所有代码托管平台使用同一种结构。工作区列表、`refresh()` 和工作区更新都会携带它。

```ts
type WorkspaceChangeRequest =
  | { status: "loading" }
  | {
      status: "ready";
      forge: string;
      host: string;
      checkedAt: string;
      value: ChangeRequest | null;
    }
  | { status: "unavailable"; reason: "no_remote" | "cli_missing" | "unauthenticated" }
  | { status: "error"; message: string; last: ChangeRequest | null };
```

| 状态          | 含义                                                                                                                      |
| ------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `loading`     | 主机还没有这个分支的结果。                                                                                                |
| `ready`       | 平台在 `checkedAt` 时返回了结果。分支没有变更请求时，`value` 为 `null`。                                                  |
| `unavailable` | 主机无法查询。`no_remote` 表示没有位于托管远程仓库上的分支可查。其他原因表示平台的 CLI 未安装或未登录。                   |
| `error`       | 最近一次查询失败，或 Paseo 无法识别远程地址所在的代码托管平台。`last` 是主机已知的该分支最近的变更请求，没有时为 `null`。 |

`ChangeRequest` 包含以下字段：

| 字段                     | 值                                                                                                                 |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `number`、`url`、`title` | 在平台上的标识。                                                                                                   |
| `repository`             | 所属仓库的路径，例如 `acme/app`。                                                                                  |
| `state`、`isDraft`       | `state` 为 `open`、`closed` 或 `merged`。                                                                          |
| `base`、`head`           | `{ ref }` 和 `{ ref, sha? }`。                                                                                     |
| `mergeable`              | `mergeable`、`conflicting` 或 `unknown`。                                                                          |
| `reviewDecision`         | `approved`、`changes_requested`、`pending` 或 `null`。                                                             |
| `checks`                 | `{ status, items }`。`status` 为 `none`、`pending`、`success` 或 `failure`。每一项包含 `name`、`status` 和 `url`。 |

列出工作区不会访问平台，因此没有人查看的工作区可能一直是 `loading`。调用 `refreshChangeRequest()` 发起查询：

```ts
const workspace = client.workspaces.ref(workspaceId);
const changeRequest = await workspace.refreshChangeRequest();

if (changeRequest.status === "ready" && changeRequest.value) {
  const { number, title, state, checks } = changeRequest.value;
  console.log(`#${number} ${title}: ${state}, checks ${checks.status}`);
}
```

它返回新状态，并把新状态发送给所有订阅了工作区的客户端。五秒内的多次调用共用一次查询，除非分支、分支的提交或远程仓库发生了变化。它接受 `{ requestId?, timeoutMs? }`，需要 `workspace.read` 权限；工作区未知、已归档或其文件夹不存在时会 reject。查询失败时，返回 `status: "error"`。

有客户端打开该工作区时，主机还会在后台查询。后台查询没有发现变化时，不会发送工作区更新。

较旧的主机不提供 `changeRequest`，`refreshChangeRequest()` 会抛出 `HostFeatureUnsupportedError`。`githubRuntime` 已弃用，请改用 `changeRequest`。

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

## `client.schedules` {#clientschedules}

按 cron 节奏运行提示词。运行方式见[定时任务](/docs/schedules)。每个方法都需要 `automation.manage` 权限，并以主机返回的错误 reject，未知 ID 也是如此。权限仅限主机部分范围的调用方，只能查看和更改该范围内的定时任务。

| 方法                            | 结果                              | 行为                                                               |
| ------------------------------- | --------------------------------- | ------------------------------------------------------------------ |
| `list(options?)`                | `Promise<PaseoScheduleSummary[]>` | 不含运行历史的定时任务列表。                                       |
| `inspect(scheduleId, options?)` | `Promise<PaseoSchedule \| null>`  | 单个定时任务及其运行记录。                                         |
| `logs(scheduleId, options?)`    | `Promise<PaseoScheduleRun[]>`     | 仅运行记录。                                                       |
| `create(options)`               | `Promise<PaseoScheduleSummary>`   | 创建定时任务。                                                     |
| `update(scheduleId, patch)`     | `Promise<PaseoSchedule>`          | 只更改传入的字段。                                                 |
| `pause(scheduleId, options?)`   | `Promise<PaseoScheduleSummary>`   | 停止之后的运行。                                                   |
| `resume(scheduleId, options?)`  | `Promise<PaseoScheduleSummary>`   | 恢复按节奏运行。                                                   |
| `delete(scheduleId, options?)`  | `Promise<void>`                   | 删除定时任务。                                                     |
| `runOnce(scheduleId, options?)` | `Promise<PaseoSchedule>`          | 立即运行，运行结束后 resolve。除非设置 `timeoutMs`，否则没有时限。 |

```ts
const schedule = await client.schedules.create({
  name: "morning-triage",
  prompt: "Review overnight CI failures and summarize anything urgent.",
  cadence: { type: "cron", expression: "0 9 * * 1-5", timezone: "America/New_York" },
  target: {
    type: "new-agent",
    config: { provider: "codex/gpt-5.5", cwd: "/Users/me/dev/storefront" },
  },
});

const run = await client.schedules.runOnce(schedule.id);
const latest = run.runs.at(-1);
console.log(latest?.status, latest?.error);
```

运行失败时 `runOnce` 仍会 resolve。请从 `runs` 读取该次运行的 `status` 和 `error`。

所有方法都接受 `requestId` 和 `timeoutMs`；`create` 和 `update` 把它们与其他字段一起传入。

`create` 选项：

| 字段          | 含义                                                                                                         |
| ------------- | ------------------------------------------------------------------------------------------------------------ |
| `prompt`      | 必填。                                                                                                       |
| `cadence`     | 必填。`{ type: "cron", expression, timezone? }`。时区默认为 UTC。                                            |
| `target`      | 必填。`{ type: "agent", agentId }` 向现有 Agent 发送提示词；`{ type: "new-agent", config }` 新建一个 Agent。 |
| `name`        | 可选名称。                                                                                                   |
| `maxRuns`     | 运行这么多次后结束该定时任务。                                                                               |
| `expiresAt`   | 在这个 ISO 8601 时间结束该定时任务。                                                                         |
| `runOnCreate` | 创建时立即运行一次。                                                                                         |

`new-agent` 的 `config` 接受 `provider`（`provider/model`）、`cwd`、`modeId`、`thinkingOptionId`、`options`、`systemPrompt`、`mcpServers`、`title`、`isolation`（`local` 或 `worktree`）和 `archiveOnFinish`（默认 `true`）。它不接受 `toolPolicy` 和 `featureValues`。

`update` 接受 `name`、`prompt`、`cadence`、`maxRuns`、`expiresAt` 和 `newAgentConfig`。`null` 清除 `name`、`maxRuns` 或 `expiresAt`。不带 `timezone` 的 cron 节奏保留当前时区。`newAgentConfig` 可更改 `new-agent` 定时任务的 `provider`、`modeId`、`thinkingOptionId`、`cwd`、`isolation` 或 `archiveOnFinish`。

由旧版客户端保存的定时任务可能返回 `{ type: "every", everyMs }` 节奏。你可以读取它，但新的写入只接受 `cron`。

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
| `listUsage(options?)`                 | `PaseoProviderUsageResult`    | 已弃用；请改用 [`client.usage.list()`](#clientusage)。                                                                    |
| `subscribe(handler)`                  | 取消订阅函数                  | 请求之后的目录更新；取消订阅会释放这项需求。                                                                              |

## `client.usage` {#clientusage}

读取主机上各账户的配额和余额报告，数据来自主机的[用量来源](/docs/reference/plugins#usage-sources)。需要 `daemon.read` 权限。

```ts
const { reports } = await client.usage.list();

for (const entry of reports) {
  if (entry.report.status !== "available") continue;
  for (const window of entry.report.windows) {
    console.log(entry.sourceLabel, window.label, window.usedPct);
  }
}
```

`list(options?)` 返回 `Promise<{ reports: PaseoUsageReportEntry[] }>`。全部报告到齐后 resolve；失败时以主机的错误 reject，包括主机[关闭了用量功能](/docs/reference/configuration)的情况。

| 选项                     | 含义                                                                  |
| ------------------------ | --------------------------------------------------------------------- |
| `agentId`                | 只返回该 Agent 所用的账户。不能与 `reportIds` 同时使用。              |
| `reportIds`              | 只返回这些 `id` 的报告。主机此前没有列出过的 ID 会被忽略。            |
| `forceRefresh`           | 不读主机缓存，重新获取。手动刷新的用量来源只有这样才会获取。          |
| `onReport`               | 每收到一份报告调用一次，早于 `list` resolve。回调抛出的错误会被忽略。 |
| `requestId`、`timeoutMs` | 设置请求 ID，以及等待主机的时长。                                     |

每个条目包含 `id`、`sourceId`、`sourceLabel`、`account`、`fetchedAt` 和 `report`。`report.status` 取值如下：

| 状态          | 含义                                                                |
| ------------- | ------------------------------------------------------------------- |
| `available`   | 包含 `windows`，可能还有 `balances`、`details` 和 `planLabel`。     |
| `unavailable` | 读不到配额。`problem.kind` 为 `expired`、`rejected` 或 `no_quota`。 |
| `error`       | 获取失败。`error` 是错误信息。                                      |
| `not_fetched` | 手动刷新的用量来源，daemon 启动后还没有刷新过。                     |

没有用量来源功能的旧主机，会用它的 Provider 用量列表生成报告。它会忽略 `forceRefresh`；带 `agentId` 调用 `list` 会以 `HostFeatureUnsupportedError` reject。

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
