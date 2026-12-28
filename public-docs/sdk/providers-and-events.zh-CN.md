---
title: Provider 与事件
description: 发现 Provider、模型、模式和控件，配置 Agent 会话，并订阅实时状态、时间线、工作区和目录更新。
nav: Provider 与事件
---

# Provider 与事件 {#providers-and-events}

每个 Agent 配置都会从 daemon 目录中选择一个 Provider 和模型，而由你持有的订阅让你无需维护第二套状态模型，即可跟踪实时的状态、时间线、后台工作、工作区和目录更新。

## 配置会话 {#configure-a-session}

每个 Agent 配置都以 `provider/model` 格式同时指定 Provider 和模型。第一个 `/` 把 Provider 和模型分开，模型 ID 中可以包含更多斜杠。

```ts
const agent = await client.agents.create({
  config: {
    provider: "codex/gpt-5.5",
    modeId: "full-access",
    thinkingOptionId: "high",
    options: {
      web_search: "disabled",
    },
  },
  cwd: process.cwd(),
  prompt: "Implement the accepted plan and run focused tests.",
});
```

| 字段               | 含义                                                                |
| ------------------ | ------------------------------------------------------------------- |
| `provider`         | 必填，`provider/model` 选择。                                       |
| `modeId`           | Provider 的运行模式或权限模式。                                     |
| `thinkingOptionId` | Provider 的推理级别。                                               |
| `options`          | Provider 原生设置，以及 `providers.listControls()` 返回控件的取值。 |
| `systemPrompt`     | 额外的系统或开发者指令。                                            |
| `mcpServers`       | 会话级的 MCP 服务器。                                               |
| `toolPolicy`       | 预先批准的工具以及无人值守时的默认规则。                            |

各 Provider 可接受的沙箱和权限设置见 [Provider 选项](/docs/reference/sdk#provider-options)，预批准与无人值守运行见[工具策略](/docs/reference/sdk#tool-policy)。`featureValues` 仍作为 `options` 的已弃用别名保留。

## 发现已安装的 Provider 和模型 {#discover-installed-providers-and-models}

```ts
const snapshot = await client.providers.waitForReady({
  cwd: process.cwd(),
  timeoutMs: 60_000,
});

for (const entry of snapshot.entries) {
  if (entry.status !== "ready") continue;

  for (const model of entry.models ?? []) {
    console.log(`${entry.provider}/${model.id}`);
  }
}
```

每个条目最终的状态是 `ready`、`unavailable` 或 `error`。`snapshot()` 会立即返回，可能包含 `loading` 状态的条目。

如果不想硬编码模型，可以选择发现的默认模型：

```ts
const snapshot = await client.providers.waitForReady({ cwd: process.cwd() });
const entry = snapshot.entries.find((candidate) => candidate.status === "ready");
const model = entry?.models?.find((candidate) => candidate.isDefault) ?? entry?.models?.[0];

if (!entry || !model) throw new Error("No provider model is ready");

const agent = await client.agents.create({
  config: {
    provider: `${entry.provider}/${model.id}`,
  },
  cwd: process.cwd(),
  prompt: "Summarize this repository.",
});
```

## 发现模式、思考级别和控件 {#discover-modes-thinking-levels-and-controls}

使用 `listModels()`、`listModes()` 和 `listControls(draftConfig)` 发现某个 Provider 在指定目录和草稿配置下接受的选项：

```ts
const models = await client.providers.listModels("codex", { cwd: process.cwd() });
const modes = await client.providers.listModes("codex", { cwd: process.cwd() });

const selectedModel = models.models[0]?.id;
const selectedMode = modes.modes[0]?.id;
if (!selectedModel) throw new Error("No Codex model is available");

const { controls, options } = await client.providers.listControls({
  provider: `codex/${selectedModel}`,
  cwd: process.cwd(),
  modeId: selectedMode,
});
```

`providers.listControls(draftConfig)` 返回草稿 Agent 将显示的选项控件以及它将实际使用的 `options`（由 `config.json` 默认值与草稿的 `providerOptions` 合并解析而来）。`listFeatures()` 已弃用，请改用 `listControls()`。

请始终使用 daemon 返回的 ID，因为不同主机上安装的 Provider、模式、思考选项和配置的模型各不相同。完整的 Provider API 见 [`client.providers`](/docs/reference/sdk#clientproviders)。

要排查不可用的 Provider，请求它的诊断报告：

```ts
const result = await client.providers.diagnostic("codex");
console.error(result.diagnostic);
```

主机级的配置、二进制文件、凭据和自定义 Provider 请在[自定义 Provider](/docs/providers/custom) 中配置。

## 订阅实时更新 {#subscribe-to-live-updates}

使用一个由你持有的订阅来获取快照并跟踪它的变化。在支持的 daemon 上，建立连接、普通读取和本地目录监听器都不会启动观察。每次观察都会获得一个由服务器签发的新 ID，即使它的过滤条件与另一次观察相同。

## 跟踪一个 Agent 的状态 {#follow-one-agents-status}

```ts
const directory = await client.agents.list({
  filter: { includeArchived: false },
  subscribe: {},
});

directory.subscription.subscribe({
  snapshot({ entries }) {
    const entry = entries.find(({ agent }) => agent.id === agentId);
    console.log(entry?.agent.status);
  },
  update(message) {
    if (message.type !== "agent_update") return;
    const update = message.payload;
    if (update.kind === "upsert" && update.agent.id === agentId) {
      console.log(update.agent.status);
    } else if (update.kind === "remove" && update.agentId === agentId) {
      console.log("Agent removed from this directory");
    }
  },
});

// When this view closes:
await directory.subscription.release();
```

`list({ subscribe: {} })` 返回快照、`subscriptionId` 和 `subscription`。省略 `subscribe` 时只返回快照。不要自己提供订阅 ID。订阅会先投递快照再投递更新，重连后会获得新的 ID 和快照。释放订阅不会影响其他观察和底层的 Agent。

`client.agents.subscribe()` 和 Agent 句柄上的 `subscribe()` 会为该 API 实例持有的观察添加本地监听器。它们不会请求数据。当多个带过滤条件的视图需要各自的更新时，请使用返回的订阅上的回调。

## 跟踪 Agent 的后台工作 {#follow-an-agents-background-work}

后台工作是 Agent 的工具调用返回后仍在运行的工作，例如使用 `run_in_background` 启动的 Claude shell、`Monitor` 监控，或其他不属于子 Agent 的任务。子 Agent 和 workflow 保留在 Agent 的子 Agent 中。

```ts
const agent = client.agents.ref(agentId);

const unsubscribe = agent.backgroundWork.subscribe((items) => render(items));

// When this view closes:
unsubscribe();
```

订阅建立后，`subscribe()` 会向监听器投递当前列表；每次重连后和每次变化时，也会投递完整列表。用 `list()` 执行单次读取。每项包含 `id`、`kind`（`"shell"`、`"monitor"` 或 `"other"`，未知值按 `"other"` 处理）、可为 `null` 的 `description`、可选的 `command`，以及 Paseo 首次观察到该项的时间 `startedAt`。列表属于当前 Provider 会话，不会持久化。运行时丢失后，旧项会被清除。列表不可用时会报告错误，而不是返回空列表。

传入 `subscribe(listener, { onError })` 可接收订阅建立或列表读取失败的错误。建立失败后，需要创建新的订阅；列表读取失败后，下次重连时会重新读取。未提供 `onError` 时会记录错误。

主机未声明 `features.agentBackgroundWork` 时，`list()` 会 reject，`subscribe()` 会抛出错误；请让用户更新主机。对具有 `canStop` 的项目调用 `backgroundWork.stop(item)`，等待 Provider 确认。停止操作需要 `features.agentBackgroundWorkStop`。

## 跟踪时间线事件 {#follow-timeline-events}

```ts
let entries = (await agent.timeline.refetch()).entries;

const unsubscribe = agent.timeline.subscribe((update) => {
  const { event } = update;
  if (event.type === "subscription_restored") {
    // Live delivery has resumed. Choose whether to fetch missed history.
    console.log("Reconnected; events may have been missed");
    return;
  }
  if (event.type === "error") {
    console.error("Timeline observation stopped:", event.error);
    return;
  }
  if (event.type === "replacement") {
    // Previously fetched history belongs to an old epoch. Fetch the page your UI needs.
    void agent.timeline.refetch().then((page) => console.log(page.entries));
    return;
  }
  if (event.type === "rewind") {
    // Entries that started in [retireFromSeq, seq) left the conversation. Later ones stay.
    entries = entries.filter(
      (entry) => entry.seqStart < event.retireFromSeq || entry.seqStart >= event.seq,
    );
    return;
  }
  if (event.type === "timeline" && event.item.type === "assistant_message") {
    process.stdout.write(event.item.text);
  }

  if (event.type === "turn_completed") {
    console.log("\nTurn completed");
  }
});
```

在开始需要观察其事件的工作之前，先 await `unsubscribe.ready`。它会等待初始的实时订阅建立（在只支持广播的主机上则是本地监听器挂载完成）。初始历史是一次单独的[读取](#fetch-timeline-history)。调用 `unsubscribe()` 释放需求，或在清理时 await `unsubscribe.release()`。

重连后，同一个句柄会在后续实时更新之前收到 `{ agentId, subscriptionId, event: { type: "subscription_restored" } }`。这是 SDK 在成员关系确认后（在只支持广播的主机上是本地挂载后）发出的本地通知。订阅会获得一个新的 ID。不会自动获取历史，错过的事件也不会重放。

请为你的使用方选择恢复方式：继续接收实时事件、请求最近一页，或者用你保存的位置调用 `timeline.refetch({ direction: "after", cursor: { epoch, seq } })`。读取进行期间，实时投递会继续；请按 epoch 和序号缓冲这些事件，或与返回的页面进行对账。需要时，根据 `hasNewer` 和 `endCursor` 继续读取后面的页面。实时的 `replacement` 会使之前的 epoch 失效。实时的 `rewind` 保持 epoch 不变，并移除 `seqStart` 不小于 `retireFromSeq` 且小于 `seq` 的条目；从 `seq` 起的条目属于回退后的对话。显式的历史读取失败时，只会让那次读取 reject，实时订阅仍然有效。

订阅建立失败时会投递 `{ agentId, event: { type: "error", error } }` 并释放该观察。准备好重试时，请建立新的订阅。释放订阅会停止它的回调，并阻止重连后的恢复。

助手消息可能分段到达。需要完整消息时请拼接它们的文本；如果只需要最终回复，请使用 `run()` 并读取 `lastMessage`。

一轮的完成由 `turn_completed`、`turn_failed` 或 `turn_canceled` 表示。不要根据 `agent_update` 转为 `idle` 来推断一轮已经完成。所有方法和选项见[时间线句柄](/docs/reference/sdk#timeline-handle)。

## 获取时间线历史 {#fetch-timeline-history}

```ts
const page = await agent.timeline.refetch({
  direction: "before",
  limit: 100,
  projection: "projected",
});

for (const entry of page.entries) {
  console.log(entry.seqStart, entry.seqEnd, entry.item.type);
}
```

使用结果中的 `startCursor`、`endCursor`、`hasOlder` 和 `hasNewer` 翻页，不要自己计算偏移量。页面可能带有 `retirements`，即 `seq` 落在该页范围内的回退。把页面追加到已持有的条目之前，先针对每个回退丢弃 `seqStart` 不小于其 `retireFromSeq` 且小于其 `seq` 的已持有条目。从 `seq` 起已持有的条目保留。

## 跟踪工作区更新 {#follow-workspace-updates}

```ts
const directory = await client.workspaces.list({ subscribe: {} });
directory.subscription.subscribe({
  snapshot({ entries }) {
    console.log(entries);
  },
  update(message) {
    if (message.type === "workspace_update") console.log(message.payload);
  },
});

// When this view closes:
await directory.subscription.release();
```

## 跟踪 Provider 目录的变化 {#follow-provider-catalog-changes}

```ts
const unsubscribe = client.providers.subscribe((update) => {
  const ready = update.entries.filter((entry) => entry.status === "ready");
  console.log(
    "Ready providers:",
    ready.map((entry) => entry.provider),
  );
});
console.log(await client.providers.snapshot());

// When this view closes:
unsubscribe();
```

Provider 和项目的 `subscribe()` 调用会请求各自的更新，并在取消订阅时释放该需求。对于初始的项目缓存，请在 await `client.projects.list()` 期间缓冲更新，拿到快照后再应用它们。

当应用不再需要连接时，调用 `client.close()`。

## 旧版 daemon {#older-daemons}

同样的方法在旧版 daemon 上也会使用现有的连接和旧的投递行为。旧版的目录订阅共享一个服务器槽位，因此之后带过滤条件的观察会替换该槽位的过滤条件。句柄保留本地 ID 和各自的回调，但独立的服务器端过滤需要更新后的 daemon。释放句柄会解除它的回调，旧版 daemon 可能会继续发送广播。

## 接下来 {#next}

- [Agent 与工作区](/docs/sdk/agents-and-workspaces)：工作区、worktree、后台运行、子 Agent、终端和归档。
- [示例](/docs/sdk/recipes)：issue 集成、并行审查、常驻角色和安全清理。
- [TypeScript SDK API](/docs/reference/sdk)：每个命名空间和选项的完整 API 参考。
