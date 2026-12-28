---
title: Mistral Vibe
description: 通过你已安装的 vibe-acp 命令，经由 ACP 在 Paseo 中运行 Mistral Vibe。
nav: Mistral Vibe
---

# Mistral Vibe {#mistral-vibe}

Paseo 通过 `vibe-acp`，经由 Agent Client Protocol 运行 Mistral Vibe。`mistral-vibe` 软件包会同时安装 `vibe` 和这个命令。Paseo 使用你现有的 Vibe 登录状态和配置。

## 开始使用 {#getting-started}

Mistral Vibe 内置于 Paseo 且默认启用，无需安装插件或额外配置。

1. 在 daemon 主机上安装 3.2.5 或更高版本的 [Mistral Vibe](https://docs.mistral.ai/mistral-vibe/introduction/install)。

   使用以下任一方式。

   安装脚本，适用于 macOS 或 Linux：

   ```bash
   curl -LsSf https://mistral.ai/vibe/install.sh | bash
   ```

   [uv](https://docs.astral.sh/uv/)，适用于 macOS、Linux 或 Windows：

   ```bash
   uv tool install --python 3.14 mistral-vibe
   ```

   Homebrew，适用于 macOS 或 Linux：

   ```bash
   brew install mistral-vibe
   ```

2. 在终端中运行 `vibe --setup` 并登录。
3. 在 Paseo 中启动 Agent 时选择 **Mistral Vibe**。

Paseo 在 daemon 的 `PATH` 中查找 `vibe-acp`。在 macOS 和 Linux 上，接着依次查找 `$XDG_BIN_HOME` 和 `~/.local/bin`。在 Windows 上，接着查找 `%USERPROFILE%\.local\bin`。如果 `vibe-acp` 在其他位置，请使用[命令覆盖](/docs/providers/custom#custom-binary)。

低于 3.2.5 的 Vibe 版本在切换模型时可能改动你的全局 Vibe 配置。Paseo 会将这些版本标记为不可用。

## 登录和自定义 Provider {#sign-in-and-custom-providers}

你可以用以下任一方式为 Vibe 提供凭据：

- 运行 `vibe --setup`。
- 在 daemon 环境或 `~/.vibe/.env` 中设置 `MISTRAL_API_KEY`。
- 在 `~/.vibe/config.toml` 中配置其他模型 Provider，例如 OpenRouter。参见 [Vibe 配置指南](https://docs.mistral.ai/vibe/code/cli/configuration)。

如果你设置了 `VIBE_HOME`，Vibe 会从该目录而不是 `~/.vibe` 读取 `.env` 和 `config.toml`。

## 模式 {#modes}

Paseo 显示 Vibe 提供的审批模式。**Accept Edits** 是 Vibe 的默认模式。

| 模式          | 效果                                                            |
| ------------- | --------------------------------------------------------------- |
| Ask           | Vibe 在编辑文件或运行大多数命令前请求批准。读取和搜索无需批准。 |
| Accept Edits  | Vibe 自动批准文件编辑。                                         |
| Smart Approve | Vibe 对每次工具调用进行分类，运行安全的调用，询问有风险的。     |
| Auto Approve  | Vibe 批准所有工具调用。Paseo 将其视为无人值守模式。             |

Vibe 仍在逐步推出 **Smart Approve**。如果没有看到该模式，你可以在 `~/.vibe/config.toml` 中开启它。此设置也会让 Smart Approve 成为每个 Vibe 会话的默认模式，包括在终端中运行的 `vibe`。

请在文件顶部、第一个 `[section]` 表之前添加下面这一行。如果文件中已有 `default_approval_policy`，请改为修改它的值。然后在 Paseo 中刷新该 Provider。

```toml
default_approval_policy = "smart-approve"
```

当 `enable_auto_approve` 为 `false` 时，Vibe 会隐藏 **Auto Approve**。你的组织也可以禁用某些模式。

## 会话和工具 {#sessions-and-tools}

- Paseo 可以导入并恢复 Vibe 会话。
- 模型及其思考级别来自你的 Vibe 配置。
- Vibe 的提问会以问题提示的形式显示在 Paseo 中。
- Vibe 的斜杠命令和技能会显示在斜杠命令菜单中。
- Vibe 接收图片附件。
- Vibe 会使用为 Agent 配置的 MCP 服务器。它支持 stdio 和 HTTP 服务器。如果你配置了 SSE 服务器，Mistral Vibe Agent 会启动失败。

## 用量 {#usage}

**Usage** 中的 **Mistral Vibe** 卡片显示你的月度额度：

- **Monthly** 是你的 Vibe 额度。
- **API · Monthly** 是你的 API 额度。
- **Extra usage** 和 **API extra usage** 分别显示这两项额度是否启用了按量付费。

当 Paseo 找到 Mistral Vibe 账号登录或 API 密钥时，卡片才会出现。卡片只显示 Mistral 为你的账号返回的项目。

Paseo 只读取 Vibe 现有的凭据，从不修改或刷新它们，并遵循 Vibe 自身的认证优先级（`VIBE_AUTH_MECHANISM`、`MISTRAL_API_KEY` 和 `$VIBE_HOME/auth_mechanism.json`）：

- **账号登录（`vibe --setup`，OIDC）**：从 macOS 钥匙串或 Linux Secret Service（通过 `secret-tool`）读取 `ai.mistral.vibe.oidc` 条目，并读取 `$VIBE_HOME/oidc_tokens.json`（用于无图形界面的 Linux、SSH 下的 macOS，或启用 `VIBE_TOKEN_STORE=file` 时）。如果 OIDC ID 令牌已过期，运行 `vibe` 或启动一个 Mistral Vibe Agent 即可刷新。
- **API 密钥**：依次检查 daemon 环境中的 `MISTRAL_API_KEY`、`$VIBE_HOME/.env`（默认为 `~/.vibe/.env`），以及 macOS 钥匙串或 Linux Secret Service（通过 `secret-tool`）中的 `ai.mistral.vibe` 条目。

在 Windows 上，`vibe --setup` 将加密密钥和 API 密钥保存在 Windows 凭据管理器中，Paseo 不读取它。要在 Windows 上看到用量卡片，请使用 `VIBE_TOKEN_STORE=file` 登录，或改用 API 密钥（在 daemon 环境中设置 `MISTRAL_API_KEY` 或将其添加到 `$VIBE_HOME/.env`；如果你已通过 OIDC 登录，还需设置 `VIBE_AUTH_MECHANISM=api_key`）。

配置了 `VIBE_HOME`、`VIBE_TOKEN_STORE` 或 `VIBE_CLI_OIDC_*` 的自定义 Mistral Vibe 配置会在用量中显示为独立账号。对于 API 密钥，用量读取的是 daemon 环境，而不是 `agents.providers.mistral-vibe.env` 中的 `MISTRAL_API_KEY`。

## 如果你从 ACP 目录添加过 Vibe {#if-you-added-vibe-from-the-acp-catalog}

你无需做任何改动。Paseo 会为现有的 `mistral-vibe` 条目使用内置 Provider，并保留你自定义的 `command` 和 `env`。它不会改写 `config.json`。现有会话仍可恢复。

## 故障排查 {#troubleshooting}

在 Paseo 中打开 **设置 → 主机 → Providers → Mistral Vibe**。如果 Vibe 不可用，选择名称下方的状态行即可查看原因，例如版本过旧、未登录或配置错误。在 ⋮ 菜单中选择 **诊断报告** 可查看 Paseo 运行的命令以及 daemon 找到它的位置。

如果 Agent 提示 Mistral Vibe 未登录，请在 daemon 主机上运行 `vibe --setup`，然后刷新该 Provider。

按你的安装方式选择对应的升级命令。

安装脚本：

```bash
curl -LsSf https://mistral.ai/vibe/install.sh | bash
```

uv：

```bash
uv tool upgrade mistral-vibe
```

Homebrew：

```bash
brew upgrade mistral-vibe
```

如果你在 `config.toml` 中更改了模型，请打开 **设置 → 主机 → Providers → Mistral Vibe** 并选择 **刷新**。
