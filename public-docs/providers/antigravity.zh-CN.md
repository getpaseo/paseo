---
title: Antigravity
description: 通过官方 agy CLI 的 ACP 接口在 Paseo 中运行 Antigravity。
nav: Antigravity
---

# Antigravity {#antigravity}

Paseo 通过你已安装的 `agy` CLI 提供的官方 Agent Client Protocol（`agy acp`）运行 Antigravity。Paseo 使用你现有的登录状态驱动本地 CLI，而不会直接调用 Google 端点。

## 开始使用 {#getting-started}

Antigravity 内置于 Paseo 且默认启用，无需安装插件或额外配置。

1. 在 daemon 主机上安装 1.5.1 或更高版本的 [Antigravity CLI](https://antigravity.google/docs/getting-started?tab=cli)（`agy`）。
2. 在终端中运行 `agy` 并登录。
3. 在 Paseo 中启动 Agent 时选择 **Antigravity**。

如果 `agy` 不在 daemon 的 PATH 中，请使用[命令覆盖](/docs/providers/custom#custom-binary)，并在参数中保留 `acp`。

## 权限 {#permissions}

Paseo 连接到 `agy acp`，并显示 CLI 提供的权限模式。**Full access** 是默认模式。

| 模式         | 效果                                                                                               |
| ------------ | -------------------------------------------------------------------------------------------------- |
| Full access  | 如果工具请求只提供一个 **Allow once** 操作，Paseo 会自动批准。Antigravity 仍会执行自己的工具策略。 |
| Default      | 如果 Antigravity 的策略要求批准编辑或命令，Paseo 会显示审批请求。                                  |
| Accept edits | Antigravity 会自动批准工作区内的编辑，仍会询问需要审批的命令。                                     |
| Auto         | Antigravity 可以在工作区外写入文件，无需请求审批。                                                 |
| Plan         | Antigravity 先规划，再执行。                                                                       |

使用 `agy` 1.6.4 时，**Auto** 模式仍可能在运行 MCP 工具前请求审批。

切换到 **Full access** 或从该模式切换到其他模式前，请先完成或停止当前轮次。

## 登录和条款 {#sign-in-and-terms}

Antigravity 的[条款](https://antigravity.google/terms/)和[常见问题](https://antigravity.google/docs/faq/)允许通过其支持的接口运行未经修改的 harness。这包括 Paseo 使用的 `agy acp` 连接，以及由其他 Agent 作为子 Agent 启动的 Antigravity Agent。

个人 Google 登录（`oauth-personal`）使用你的 Antigravity 套餐配额。如果你希望按用量付费，或者你的 Agent 会达到套餐限额，请配置 API 密钥认证（`GEMINI_API_KEY` 或 `agent-platform`）。

## 用量 {#usage}

Paseo 在 **Usage** 中显示你的 Antigravity 套餐配额。为了读取配额，Paseo 会运行 `agy usage --output-format json`，这需要 `agy` 1.5.22 或更高版本。对于更早的 `agy`，Paseo 会运行 `agy -p "/usage" --output-format json`。这两个命令都不会启动模型轮次，也不消耗模型配额，但每次运行都会在 Google 后端刷新你的配额。

默认情况下，Paseo 只在你选择 Antigravity 卡片上的 **Refresh** 或 **Refresh all** 时运行该命令。在 daemon 启动后你第一次刷新之前，卡片会显示尚未检查用量。刷新之后，卡片会保留该结果，直到你再次刷新。

如果你希望无需选择 **Refresh** 也能让卡片保持最新，请打开 **设置 → Providers → Antigravity**，启用 **Refresh usage automatically** 并保存。之后，当有 Paseo 客户端显示用量时，Paseo 每 15 分钟运行一次该命令。Google 没有公布安全的轮询间隔，所以此设置默认关闭。你添加的每个 Antigravity Provider 都有自己的设置。如果两个 Provider 使用同一份登录，只要其中一个启用了该设置，Paseo 就会自动刷新。

如果你的账号由组织管理，`agy` 可能不报告配额。此时卡片会显示 `agy` 给出的消息，例如 “Contact your administrator for usage details.”

API 密钥认证没有订阅配额，所以使用 API 密钥时，Antigravity 卡片会显示一条说明，而不是配额。

## 会话和工具 {#sessions-and-tools}

- Paseo 可以导入 CLI 会话，并在重新打开聊天时恢复对话历史。
- Antigravity 提供斜杠命令和技能、接收图片附件，也会使用为 Agent 配置的 MCP 服务器。
- 你可以在当前轮次结束后发送后续消息，也可以中断当前轮次来改变方向。
- 本地 Antigravity 会话会从 `agy` 的本地转录日志中把派生的子 Agent（包括嵌套子 Agent）显示在 Paseo 的 **Subagents** 轨道中；启用 wrap 或 `--remote-agent` 的会话则以内联卡片显示子 Agent 调用。

升级 Paseo 后，较早的 Hub 触发器可能会提示其 Antigravity 模型不可用。请在 Hub 中打开该触发器，并重新选择模型和思考级别。

## 更新 {#updates}

**设置 → Providers → Antigravity** 会显示已安装的 `agy` 版本，以及是否有更新的版本。选择更新操作即可在 daemon 主机上运行 `agy update`。如果你通过自定义命令运行 Antigravity，请自行更新 `agy`。

## 故障排查 {#troubleshooting}

在 Paseo 中打开 **设置 → Providers → Antigravity**，然后在 ⋮ 菜单中选择 **诊断报告**。报告会显示 Paseo 运行的命令、daemon 找到 `agy` 的位置、`agy` 的版本、模型数量，以及 `agy` 是否在 SSH 会话中运行。

### `agy` 在 Linux 或 SSH 主机上无法读取登录状态 {#agy-cannot-read-its-sign-in-on-a-linux-or-ssh-host}

`agy` 把登录状态保存在操作系统的密钥环中。在没有桌面环境的 Linux 主机上，密钥环可能被锁定或不存在，因此 `agy` 无法读取登录状态。设置 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` 可以让 `agy` 改用文件：

1. 在 daemon 主机上运行 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy` 并登录。
2. 在 `~/.paseo/config.json` 中为该 Provider 设置同一个变量：

   ```json
   {
     "agents": {
       "providers": {
         "antigravity": {
           "env": { "AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "1" }
         }
       }
     }
   }
   ```

3. 运行 `paseo reload`。

### 缺少新模型 {#new-models-are-missing}

Paseo 会在首次启动（或升级 `agy` CLI 后）探测一次 Antigravity 的模型和思考级别，并将目录缓存到磁盘以便在 daemon 重启后复用，不会在后台定时轮询。当你的账号获得新模型时，请打开 **设置 → Providers → Antigravity** 并选择 **刷新**。

### Paseo 显示的模型与 `agy models` 不同 {#paseo-shows-different-models-than-agy-models}

`agy` 在同一台机器上保存两份登录状态。在 SSH 会话中，`agy` 从 token 文件读取登录状态。在 SSH 会话之外，`agy` 从操作系统的密钥环读取登录状态。如果两份登录状态使用不同的 Google 账号，你的终端和 Paseo 会显示不同的模型。[Antigravity CLI issue 1336](https://github.com/google-antigravity/antigravity-cli/issues/1336) 跟踪此行为。

Paseo 使用 daemon 的环境运行 `agy`。从 SSH 会话启动的 daemon 会在 SSH 会话中运行 `agy`。由桌面会话或服务管理器启动的 daemon 会在 SSH 会话之外运行 `agy`。诊断报告中的 `SSH session` 行会显示当前属于哪种情况。

如果该行显示 `SSH session: no`，请在 daemon 主机的终端中执行以下步骤：

1. 列出 Paseo 所用登录状态下的模型：

   ```bash
   env -u SSH_CONNECTION -u SSH_CLIENT -u SSH_TTY agy models
   ```

2. 如果列表与预期不符，请用同一份登录状态启动 `agy`：

   ```bash
   env -u SSH_CONNECTION -u SSH_CLIENT -u SSH_TTY agy
   ```

3. 运行 `/logout`，然后用拥有你的订阅计划的账号登录。
4. 在 Paseo 中打开 **设置 → Providers → Antigravity** 并选择 **刷新**。

如果该行显示 `SSH session: yes`，请在非 SSH 会话的终端中执行相同步骤。第 1 步使用 `SSH_CONNECTION=1 agy models`，第 2 步使用 `SSH_CONNECTION=1 agy`。

如果想保留两份登录状态，并让 Paseo 使用 SSH 终端的那一份，请在 `~/.paseo/config.json` 中为该 Provider 设置一个 SSH 变量：

```json
{
  "agents": {
    "providers": {
      "antigravity": {
        "env": { "SSH_CONNECTION": "paseo" }
      }
    }
  }
}
```

运行 `paseo reload`，然后选择 **刷新**。之后该行会显示 `SSH session: yes (SSH_CONNECTION)`。
