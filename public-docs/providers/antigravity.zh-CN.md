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

## 更新 {#updates}

打开 **设置 → Providers → Antigravity** 可以检查 `agy` CLI 是否有新版本，或运行 `agy update`。只有在你打开 Provider 设置或手动刷新检查时，Paseo 才会查询对应平台和架构（`linux_amd64`、`linux_arm64`、`darwin_amd64`、`darwin_arm64`、`windows_amd64` 或 `windows_arm64`）的官方 Antigravity CLI 发布清单。

如果无法访问清单、请求超时、响应内容无法解析，或当前主机架构没有已发布的清单，Paseo 会将更新状态显示为未知。

点击 **Update** 会直接运行 `agy update` 并实时输出日志。自动更新要求使用直接的 `agy` 命令，且在 `acp` 之前不包含额外参数；如果你配置了封装脚本或额外的 `acp` 前置参数，请手动更新 CLI。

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

如果需要隔离 Antigravity 的登录状态与应用数据目录（例如多账号切换或插件场景），可在 Provider 或会话环境变量中将 `ANTIGRAVITY_HOME` 设为目标应用数据目录（如 `/path/to/profile/.gemini/antigravity-cli`）。由于 `agy` 本身会忽略 `ANTIGRAVITY_HOME`，只要启动参数中尚未显式指定 `--gemini_dir` / `--gemini-dir` 或 `--app_data_dir` / `--app-data-dir`，Paseo 就会在启动 `agy acp` 和执行 `agy -p "/usage"` 时自动将其转换为 `--gemini_dir`（目录名非 `antigravity-cli` 时附带相对路径 `--app_data_dir`）。

## 用量 {#usage}

Paseo 在 **Usage** 中显示你的 Antigravity 套餐配额。在 `agy` 1.5.22 或更高版本上，Paseo 会运行 `agy usage --output-format json`。在较早版本（或不支持 `usage` 子命令的封装脚本）上，Paseo 会回退到 `agy -p "/usage" --output-format json --print-timeout 20s`。这两条命令都不会启动模型轮次，也不消耗模型配额，但每次运行都会在 Google 后端刷新你的配额。

除非你在 Provider 环境中显式设置了 `AGY_CLI_DISABLE_AUTO_UPDATE`，否则 Paseo 会在检查用量时设置 `AGY_CLI_DISABLE_AUTO_UPDATE=true`，以禁用 `agy` 的后台自动更新。

Paseo 只在你选择 Antigravity 卡片上的 **Refresh** 或 **Refresh all** 时运行该命令。daemon 启动、打开 Usage 或任何定时计划都不会运行该命令。在 daemon 启动后你第一次刷新之前，卡片会显示尚未检查用量。刷新之后，卡片会保留该结果，直到你再次刷新。

API 密钥认证没有订阅配额，所以使用 API 密钥时，Antigravity 卡片会显示一条说明，而不是配额。对于未返回配额桶的托管 Google Workspace 或 Gemini Enterprise 账号，卡片会显示 `agy` 返回的说明。

## 会话和工具 {#sessions-and-tools}

- Paseo 可以导入 CLI 会话，并在重新打开聊天时恢复对话历史。
- Antigravity 提供斜杠命令和技能、接收图片附件，也会使用为 Agent 配置的 MCP 服务器。
- 你可以在当前轮次结束后发送后续消息，也可以中断当前轮次来改变方向。
- 本地 Antigravity 会话会从 `agy` 的本地转录日志中把派生的子 Agent（包括嵌套子 Agent）显示在 Paseo 的 **Subagents** 轨道中；启用 wrap 或 `--remote-agent` 的会话则以内联卡片显示子 Agent 调用。

升级 Paseo 后，较早的 Hub 触发器可能会提示其 Antigravity 模型不可用。请在 Hub 中打开该触发器，并重新选择模型和思考级别。

## 故障排查 {#troubleshooting}

在 Paseo 中打开 **设置 → Providers → Antigravity**，然后在 ⋮ 菜单中选择 **诊断报告**。报告会显示 Paseo 运行的命令、daemon 找到 `agy` 的位置、`agy` 的版本、模型数量，以及 `agy` 是否在 SSH 会话中运行。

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

### 无界面 Linux 或 SSH 主机上的密钥环错误 {#keyring-errors-on-headless-linux-or-ssh-hosts}

当无界面 Linux 或 SSH 主机上的系统密钥环被锁定或不可用时，`agy` 可能无法读取或保存登录状态。请在 `~/.paseo/config.json` 中为该 Provider 设置 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` 为 `1`，让 `agy` 改用基于文件的 token 存储：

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

运行 `paseo reload`，使用 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy` 重新登录，然后在 Paseo 中选择 **刷新**。
