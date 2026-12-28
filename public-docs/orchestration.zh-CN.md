---
title: 编排
description: 跨 Provider 和机器协调 Agent，在并行 worktree 中委派任务，并用定时任务和 heartbeat 让工作持续推进。
nav: 编排
---

# 编排 {#orchestration}

Paseo 让你的编程 Agent 协调其他 Agent，把工作分配到不同的 Provider 和机器上，并自动推进任务。

你也可以在应用中亲自监督每个任务。[在不同的 worktree 中运行并行任务](/docs/workspaces)，检查它们的 diff，并在终端和浏览器中测试每个分支，再决定合并哪个。

## 开始使用 {#get-started}

Agent 可以通过内置 Paseo 工具或 [CLI 指南](/docs/cli)编排其他 Agent。两种方式都能让父 Agent 启动子 Agent、创建工作区、发送提示词并跟踪结果。

### 内置 Paseo 工具 {#built-in-paseo-tools}

内置 Paseo 工具默认开启，在 Paseo 中运行的 Agent 可以直接管理其主机上的工作区和 Agent。

1. 打开 **设置 → 主机 → 工具与提示词**。
2. 确认 **启用工具** 已开启。
3. 启动一个新的 Agent，或重新加载已有的 Agent，使其获得工具目录。
4. 让你的 Agent 委派任务：

> 用 Paseo 启动第二个 Agent 审查这个分支。让它在不修改文件的前提下报告潜在的 bug，然后总结它的发现。

执行者会出现在 Composer 附近的 **Subagent** 面板中。通过 [`create_agent`](/docs/reference/mcp#create_agent) 创建的附属子 Agent 默认带有持久通知订阅（`subscribe: true`），因此执行者完成时主 Agent 会收到更新，而你在等待期间可以继续对话。

你可以在 [MCP 服务器](/docs/mcp)页面配置工具组和 Provider 策略，或安装 [Agent 技能](/docs/skills)以提供可复用的编排提示词。

### CLI {#cli}

有 shell 访问权限的 Agent 可以在不开启内置工具的情况下使用 [CLI](/docs/cli)。在已安装 Paseo、daemon 正在运行并且配置了 Codex 的情况下：

```bash
paseo run --provider codex --no-wait \
  "Review this branch without changing files"
paseo ls -a
```

第一条命令启动一个执行者并立即返回。第二条命令还会列出已归档和后台的 Agent。当 Paseo 中的 Agent 对自身所在的 daemon 运行 `paseo run` 时，Paseo 会校验 `PASEO_AGENT_ID`，并将该执行者作为同一工作区中的子 Agent 创建。从你自己的终端运行时，`paseo run` 会在一个新的本地工作区中启动。

## 用 Agent 配置一次选好设置 {#pick-settings-once-with-agent-profiles}

将 Provider、模型、思考级别、模式、可选系统提示词和功能设置保存为 [Agent 配置](/docs/agent-profiles)。添加 **适用场景** 说明，让负责编排的 Agent 在调用 [`create_agent`](/docs/reference/mcp#create_agent) 前能为 UI 工作、规划或独立审查选择合适的配置。

## 把工作交给另一个模型 {#send-work-to-a-different-model}

在主聊天中继续做规划，把实现委派给擅长的模型：

> 用 Paseo 查看我的 Agent 配置及其说明。选择一个用于实现的配置，创建一个使用 worktree 隔离的工作区，并在那里启动一个子 Agent 来实现解析器的改动。让它运行相关测试并汇报结果。

执行者会在自己的 worktree 中修改文件。如果没有合适的配置，Agent 可以查看你配置的 Provider 和模型，并告诉你它选择了哪一组设置。

## 分头调研 {#fan-out-research}

在同一工作区中把相互独立的问题分给多个只读执行者：

> 在这个工作区中创建三个 Paseo 子 Agent。一个追踪请求路径，一个检查测试，一个查找相关的回归问题。不要编辑文件。三个都汇报后，综合它们的发现。

执行者共享你的文件，并出现在 **Subagent** 面板中。你的主 Agent 会把三份报告汇总为一个回答。

## 并行编辑而不冲突 {#parallelize-edits-without-collisions}

为每个相互独立的改动分配各自的 worktree 隔离工作区：

> 把这两个 issue 分给两个 Paseo 子 Agent。为每个 issue 从 main 创建一个单独的、使用 worktree 隔离的工作区。查看我的配置，选择合适的实现设置，并让每个 Agent 为自己的改动运行相关检查。完成后总结两份 diff。

每个执行者编辑各自独立的 git worktree，改动之间不会冲突。你会得到两份可供检查的 diff 以及对应的测试结果。

## 先实现，再审查 {#implement-then-review}

分别用不同的 Agent 编写和审查改动：

> 查看我的 Paseo 配置及其说明，找出用于实现和审查的配置。创建一个使用 worktree 隔离的工作区，并在那里启动一个实现执行者。完成后，在该工作区中启动一个独立的审查者，检查正确性、缺失的测试和不必要的复杂度。把审查结果带回这里。

审查者在一段新的对话中查看执行者的文件。如果想听取另一模型系列的判断，请使用来自不同 Provider 的配置。

## 向另一个 Agent 发送提示词 {#send-a-prompt-to-another-agent}

Agent 可以通过 **Agent ID** 相互发送提示词，包括向同一主机上其他工作区中、并非由自己启动的 Agent 发送消息。

1. 右键点击接收方 Agent 的标签页，选择 **复制智能体 ID**。
2. 把这个 ID 粘贴到你与发送方 Agent 的对话中，然后提出要求：

> 用 Paseo 把这段提示词发送给 Agent [在此粘贴 Agent ID]：“审查你工作区中解析器的改动，并报告缺失的测试用例。”

接收方 Agent 会在它现有的对话中收到这段提示词。在底层，发送方 Agent 会调用 [`send_agent_prompt`](/docs/reference/mcp#send_agent_prompt) 或 [`paseo send`](/docs/reference/cli#paseo-send)。Agent 也可以用 `list_agents` 或 `paseo ls` 查找 ID。

当一个 Agent 向正在执行轮次的接收方发送提示词时（通过 `send_agent_prompt` 或带有 `PASEO_AGENT_ID` 的 `paseo send`），Paseo 默认采用 `steer`。传入 MCP 的 `activeTurnBehavior` 或 CLI 的 `--behavior` 可以更改活跃轮次的处理方式：

| 取值        | 接收方 Agent 正在执行轮次时的行为                                                             |
| ----------- | --------------------------------------------------------------------------------------------- |
| `steer`     | 将提示词加入正在进行的轮次。Agent 发送方默认值，如果 Provider 不支持 steer 则回退为 `queue`。 |
| `queue`     | 暂存提示词，直到当前轮次结束再送达。                                                          |
| `interrupt` | 停止当前正在进行的轮次，并用该提示词开始新的一轮。人工 shell 运行 `paseo send` 的默认值。     |

**注意**：使用 `queue` 后，Agent 随后发送的 `steer` 可能会把你排队的消息一并带入当前轮次。如果接收方还没读取这条 `steer`，当前轮次就停止或被中断，两条消息都可能丢失。请等当前轮次结束后再发送 `steer`。如需立即送达，请使用 `interrupt`。

响应会告诉发送方 Agent 实际发生了哪种行为。如果希望接收方另外回发一条提示词，请在消息中附上发送方的 Agent ID。

## 检查、调整或继续工作 {#check-redirect-or-continue-work}

在子 Agent 运行期间，按需向你的主 Agent 发送后续指令：

> 总结子 Agent 们正在做什么，并标出任何被阻塞的地方。

主 Agent 会检查子 Agent 状态，并在主对话中汇报进度。

> 告诉解析器执行者添加畸形输入的用例，并重新运行它的测试文件。

执行者会在它现有的对话中继续工作。

> 取消 UI 执行者当前这一轮，但保留这个 Agent，以便我调整它的方向。

当前轮次会停止，执行者仍然保持存活，可随时接收新的提示词。

## 在另一台机器上工作 {#work-on-another-machine}

可以通过两种方式协调远程机器上的工作：

- **已连接主机（内置工具）**：将远程 daemon 注册为本地 daemon 的[已连接主机](/docs/server/connected-hosts)。本地 daemon 上的 Agent 可以用 `list_hosts` 发现远程主机，并将 `serverId` 传给支持跨主机的工具，例如 `create_workspace` 和 `create_agent`。
- **CLI `--host`**：拥有 shell 权限的 Agent 可以使用 [CLI](/docs/cli#context-and-targets) 和 `--host` 直接指向任意可访问的远程 daemon。

> 用 Paseo 列出我的已连接主机，选择 build box，并在 backend 工作区中启动一个 Agent 调查失败的构建，不要修改文件。把它的发现汇总到这里。

仓库和所选 Provider 必须在目标主机上可用。创建远程 Agent 会话时，请明确指定目标工作区以及 Provider 和模型。

## 用 heartbeat 让 Agent 持续工作 {#keep-an-agent-working-with-a-heartbeat}

heartbeat 会按 cron 计划定期向同一个 Agent 发送提示词，同时保留它的对话上下文：

> 用 Paseo 创建一个每 10 分钟一次的 heartbeat。以小步推进这次迁移，每一步之后运行相关检查，迁移完成后删除这个 heartbeat。设置它在两小时后过期。

Agent 会按这个节奏持续推进，直到它删除 heartbeat 或到达过期时间。如果希望每次运行都启动一个新的 Agent，请改为[创建定时任务](/docs/schedules)。

## 工作出现在哪里 {#where-the-work-appears}

打开 Composer 附近的 **Subagent** 面板查看委派出去的工作。

|          | Paseo 子 Agent                       | Provider 原生子 Agent          |
| -------- | ------------------------------------ | ------------------------------ |
| Provider | 任意已配置的 Provider                | 在父 Provider 自己的体系内选择 |
| 工作区   | 当前或显式选择的工作区               | 由 Provider 管理               |
| 对话     | 可以与之对话的完整 Agent 会话        | 只读的时间线                   |
| 控制     | 后续提示词、修改设置、归档或解除关系 | 生命周期由 Provider 管理       |

位于另一个工作区的 Paseo 子 Agent 仍然属于其父 Agent 的面板，并同时在自己的工作区中以标签页打开。如果想在不停止它的前提下把它变为顶层 Agent，请在应用中解除关系或运行 [`paseo agent detach <id>`](/docs/reference/cli#paseo-agent)。
