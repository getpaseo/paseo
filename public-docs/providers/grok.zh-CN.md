---
title: Grok Build
description: 通过统一版 grok CLI 经由 ACP 在 Paseo 中运行 Grok Build。
nav: Grok Build
---

# Grok Build {#grok-build}

Paseo 通过统一版 `grok` CLI（`grok --no-auto-update agent --no-leader stdio`），经由 Agent Client Protocol 运行 Grok Build。Paseo 使用你现有的 Grok Build 登录状态、配置、技能和 MCP 服务器，并在你未自行设置的情况下注入 `GROK_DISABLE_AUTOUPDATER=1` 以禁用 CLI 后台自动更新。

## 开始使用 {#getting-started}

Grok Build 内置于 Paseo 且默认启用，无需安装插件或额外配置。

1. 在 daemon 主机上安装 2.0.0 或更高版本的统一版 [Grok Build CLI](https://docs.grok.com/build/overview)（`grok`）。

   在 macOS 或 Linux 上全新安装：

   ```bash
   curl -fsSL https://x.ai/cli/unified/install.sh | bash
   ```

   在 Windows（PowerShell）上全新安装：

   ```powershell
   irm https://x.ai/cli/unified/install.ps1 | iex
   ```

   从旧版 `grok` 1.x 升级：

   ```bash
   grok update --channel unified
   ```

   从旧版 `cursor-agent` 切换：

   ```bash
   cursor-agent update --channel grok
   ```

2. 在终端中运行 `grok login` 并登录。在无图形界面或远程主机上，请运行 `grok login --device-code`。
3. 在 Paseo 中启动 Agent 时选择 **Grok Build**。

如果 `grok` 不在 daemon 的 `PATH` 中，请使用[命令覆盖](/docs/providers/custom#custom-binary)，并在参数中保留 `agent --no-leader stdio`。

Paseo 会将低于 2.0.0 的 `grok` 版本标记为不可用，因为统一版 2.x CLI 才提供 Paseo 使用的 ACP 扩展。

## 登录与订阅方案 {#sign-in-and-plans}

登录由 `grok` CLI 自身负责。你可以通过以下任一方式完成认证：

- 运行 `grok login` 进行浏览器交互登录。
- 在无图形界面或远程主机上运行 `grok login --device-code`。
- 在 daemon 或 Provider 环境中设置 `XAI_API_KEY`（或 `GROK_CODE_XAI_API_KEY`）以使用 API 密钥计费。

Grok Build 支持 **The X Subscription**（Free、Plus、Premium、Super、Ultra 或 Teams）以及旧版 Cursor 订阅方案。

如果你设置了 `GROK_HOME`，`grok` 会从该目录而不是 `~/.grok` 读取配置和登录凭据（`auth.json`）。

## 模式 {#modes}

Paseo 会显示 Grok Build 提供的模式以及 **Full access**。**Agent** 是默认模式。

| 模式        | 效果                                                                                                                                           |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent       | Grok Build 编辑文件并运行工具，并按你的 Grok Build 权限规则请求批准。                                                                          |
| Plan        | Grok Build 在修改文件前先调研并起草计划。计划就绪后，你可以选择执行、发送修改反馈或放弃计划。                                                  |
| Ask         | 只读模式，用于回答问题和浏览代码库，不修改文件。                                                                                               |
| Full access | Paseo 会自动批准仅提供单个 **Allow once** 操作的工具权限请求。交互式提问、计划审批和其他权限请求仍会询问你的输入。Paseo 将其视为无人值守模式。 |

CLI 通告的其他模式（例如 **Accept edits**、**Auto**、**Don't ask**、**Bypass permissions** 或 **Always approve**）也会按对应的权限级别自动显示。

## 模型、会话与工具 {#models-sessions-and-tools}

- 模型列表由你的 Grok Build 账号动态提供，包括 Grok 5 Beta（在账号启用后支持最高 576k 上下文以及 `Low`、`Medium`、`High` 和 `Max` 推理力度）、Grok 4.7、Composer 2.5、`Auto`，以及符合条件方案上的第三方模型。
- Paseo 可以导入并恢复 Grok Build 会话。
- 交互式提问会以问题卡片显示在 Paseo 中，支持单选、多选和自定义文本回答。
- 计划会以计划卡片显示，你可以选择 **Implement**、发送修改反馈或选择 **Dismiss**。
- 在一轮对话运行期间发送纯文本消息时，Paseo 会直接引导当前轮次。包含附件的消息无法引导运行中的轮次。如需等待当前轮次结束再发送，请改用**排队**发送（默认模式为**引导**时长按发送按钮或使用备用排队快捷键，默认模式为**排队**时直接发送即可）。
- Paseo 会跟踪每轮的 Token 用量和上下文窗口占用。
- 派生的子 Agent（包括嵌套子 Agent）会实时流式显示在 Paseo 的 **Subagents** 视图中。
- Grok Build 的内置命令（`compact`、`always-approve`、`memory`、`flush`、`dream`、`context`、`session-info`、`feedback`）和已安装的技能会出现在斜杠命令菜单中。
- Grok Build 接受图片附件，并使用为该 Agent 配置的 MCP 服务器。

## 更新 {#updates}

打开 **设置 → 主机 → Providers → Grok Build** 可检查是否有新版 `grok` CLI 或直接运行 `grok update`。

Paseo 通过 `grok --no-auto-update update --check --json` 检查更新。当你的 Grok Build 配置未定义自定义更新频道时，Paseo 会改用 `https://x.ai/cli/unified/latest` 与当前安装版本比对。

选择 **更新** 会直接运行 `grok update` 并实时流式输出。应用内更新要求直接调用 `grok`，且在 `agent` 之前除了 `--no-auto-update` 之外没有其他额外参数。如果你配置了包装脚本或在 `agent` 前传入了其他参数，请手动更新 CLI。新启动的 Agent 会使用新版本，运行中的 Agent 会在重启前保持原版本。

## 用量 {#usage}

**Usage** 中的 **Grok Build** 卡片会显示你的订阅方案、包含的用量窗口（Weekly、Monthly，或 Free 方案下的 Included）及其重置时间，以及 CLI 返回的 Pay as you go 余额或状态。

Paseo 通过带 `GROK_DISABLE_AUTOUPDATER=1` 运行 `grok --no-auto-update usage --json` 读取用量。

该卡片仅对已登录的订阅账号显示。使用 `XAI_API_KEY`、`GROK_CODE_XAI_API_KEY` 或自定义 `GROK_AGENT_HOST_MODEL_ENDPOINT` 的启动方式不在订阅额度内计费，因此 Paseo 会跳过它们。

设置了不同 `GROK_HOME`、`GROK_AUTH` 或 `GROK_AUTH_PATH` 的自定义 Grok Build 配置会在 **Usage** 中显示为独立账号。

如果你从旧版 `cursor-agent` 切换到了 Grok Build（`~/.cursor/grok-switch.json` 处于 pending 或 active 状态），Paseo 会自动跳过 Cursor 用量卡片中已切换的 `cursor-agent` 凭据存储，避免出现重复或报错的用量卡片。

## 如果你曾从 ACP 目录添加过 Grok {#if-you-added-grok-from-the-acp-catalog}

你无需做任何改动。Paseo 会为你现有的 `grok` 条目（`extends: "acp"`、`["grok", "agent", "stdio"]`）自动使用内置的 Grok Build Provider，并保留你自定义的 `label`、`command` 和 `env`。如果你的条目原先名为 **Grok** 或其他自定义名称，它在设置和 Provider 选择器中会保留该名称。Paseo 不会改写 `config.json`，现有会话仍可恢复。

## 故障排查 {#troubleshooting}

在 Paseo 中打开 **设置 → 主机 → Providers → Grok Build**（或你为 `grok` 条目设置的自定义名称）。如果缺少 `grok`，页面会显示 **未安装**，并提供 **安装** 和 **⋮ → 诊断报告**。如果状态检查失败（例如版本过旧或未登录），选择 Provider 名称下方的状态行即可查看原因，或在 ⋮ 菜单中选择 **诊断报告** 查看 Paseo 运行的命令以及 daemon 找到 `grok` 的位置。

如果 Agent 提示 Grok Build 未登录，请在 daemon 主机上使用该 Provider 配置的同一 `grok` 二进制文件和认证环境（例如 `GROK_HOME`）运行 `grok login`（在无图形界面或远程主机上运行 `grok login --device-code`），然后在 Provider 设置中选择 **⋮ → 重新检查**。

如果 Paseo 提示版本低于 2.0.0，请升级到统一版 CLI：

```bash
grok update --channel unified
```

如果升级失败，请按[开始使用](#getting-started)中对应平台的统一版安装命令重新安装。

如果新模型或新开通的账号权限（例如 Grok 5 Beta）尚未显示，请打开 **设置 → 主机 → Providers → Grok Build** 并选择 **刷新**（或 **⋮ → 重新检查**）。
