---
title: TypeScript SDK
description: 用 TypeScript 连接 Paseo daemon，运行编程 Agent，并读取它们的回复。
nav: TypeScript SDK
---

# TypeScript SDK {#typescript-sdk}

`@getpaseo/client` 让你在自己的 TypeScript 程序中驱动 Paseo daemon。你选择 Provider 和模型，给 Agent 一段提示词和一个目录，然后等待回复。

daemon 启动 Provider 的 CLI，保持会话存活，并把会话流式传输到 Paseo 应用。通过 SDK 创建的 Agent 会和你手动启动的会话一起出现在 Paseo 中，并且在你的程序退出后仍然保留。

可以用 SDK 来：

- 把 issue、告警或 webhook 变成编程任务；
- 并行运行多个 Agent 并收集它们的回复；
- 保持会话打开并发送后续提示词；
- 为你的 Agent 构建自定义仪表盘或自动化流程。

## 环境要求 {#requirements}

- Node.js 22 或更高版本。
- 一个正在运行的 Paseo daemon。可以在本地用以下命令启动：

```bash
npx @getpaseo/cli
```

默认情况下，本地 daemon 监听 `ws://127.0.0.1:6767/ws`。

## 安装 {#install}

```bash
npm install @getpaseo/client
```

## 连接 {#connect}

```ts
import { createPaseoClient } from "@getpaseo/client";

const client = createPaseoClient({ url: "ws://127.0.0.1:6767/ws" });
await client.connect();
```

daemon 表明身份后，`connect()` 就会 resolve。如果 daemon 需要密码，请在客户端配置中传入：

```ts
const client = createPaseoClient({
  url: "wss://devbox.example.com/ws",
  password: "my-secret",
});
```

## 创建 Agent {#create-an-agent}

```ts
const agent = await client.agents.create({
  config: { provider: "codex/gpt-5.5" },
  cwd: "/Users/me/dev/storefront",
  prompt: "Review the current diff and name the riskiest change.",
});
```

`config.provider` 使用 `provider/model` 格式。如何在运行时发现可用的 Provider、模型、模式和控件，见 [Provider 与事件](/docs/sdk/providers-and-events)。

`cwd` 是 Agent 工作的目录。Paseo 会在它背后创建一个工作区。如何复用已有工作区或创建 worktree，见 [Agent 与工作区](/docs/sdk/agents-and-workspaces)。

会话一建立，`create()` 就会 resolve，此时提示词仍在运行。

## 等待回复 {#wait-for-the-reply}

```ts
const result = await agent.waitForFinish();

if (result.status === "idle") {
  console.log(result.lastMessage);
}
```

`waitForFinish()` 默认最多等待 10 分钟。传入毫秒数可以修改超时时间。它返回以下四种状态之一：

| 状态         | 含义                                     |
| ------------ | ---------------------------------------- |
| `idle`       | 本轮已结束，Agent 可以接收下一条提示词。 |
| `permission` | Agent 需要有人在 Paseo 中回应权限请求。  |
| `error`      | Provider 以错误结束了本轮。              |
| `timeout`    | 已超过截止时间。Agent 仍在运行。         |

超时不会取消 Agent。

## 断开连接 {#disconnect}

```ts
await client.close();
```

关闭客户端后，Agent 仍会在 daemon 上继续运行，并在 Paseo 中保持可见。之后的程序可以通过 ID 再次访问它：

```ts
const agent = client.agents.ref("agent_01H8X...");
await agent.refresh();
await agent.run("Now write the fix.");
```

## 接下来 {#next}

- [Agent 与工作区](/docs/sdk/agents-and-workspaces)：后续提示词、工作区、worktree、后台运行、子 Agent、终端和归档。
- [Provider 与事件](/docs/sdk/providers-and-events)：发现 Provider、模型、模式和控件，以及订阅实时状态与时间线事件。
- [示例](/docs/sdk/recipes)：issue 集成、并行审查、常驻 Agent 以及临时 Agent 清理的完整模式。
- [TypeScript SDK API](/docs/reference/sdk)：客户端方法、句柄、Provider 选项和工具策略的完整参考。
