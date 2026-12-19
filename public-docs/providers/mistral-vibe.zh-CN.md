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

   在 macOS 或 Linux 上，运行以下任一命令：

   ```bash
   curl -LsSf https://mistral.ai/vibe/install.sh | bash
   uv tool install mistral-vibe
   brew install mistral-vibe
   ```

   在 Windows 上，先安装 [uv](https://docs.astral.sh/uv/)，然后运行：

   ```powershell
   uv tool install --python 3.14 mistral-vibe
   ```

2. 在终端中运行 `vibe --setup` 并登录。
3. 在 Paseo 中启动 Agent 时选择 **Mistral Vibe**。

Paseo 先在 daemon 的 `PATH` 中查找 `vibe-acp`，然后查找 `~/.local/bin`（Windows 上为 `%USERPROFILE%\.local\bin`）。在 macOS 和 Linux 上还会查找 `$XDG_BIN_HOME`。如果 `vibe-acp` 在其他位置，请使用[命令覆盖](/docs/providers/custom#custom-binary)。

低于 3.2.5 的 Vibe 版本在切换模型时可能改动你的全局 Vibe 配置。Paseo 会将这些版本标记为不可用。

## 登录和自定义 Provider {#sign-in-and-custom-providers}

你可以用以下任一方式为 Vibe 提供凭据：

- 运行 `vibe --setup`。
- 在 daemon 环境或 `~/.vibe/.env` 中设置 `MISTRAL_API_KEY`。
- 在 `~/.vibe/config.toml` 中配置其他模型 Provider，例如 OpenRouter。参见 [Vibe 配置指南](https://docs.mistral.ai/vibe/code/cli/configuration)。

如果你设置了 `VIBE_HOME`，Vibe 会从该目录而不是 `~/.vibe` 读取 `.env` 和 `config.toml`。

## 模式 {#modes}

Paseo 显示 Vibe 提供的审批模式。**Accept Edits** 是 Vibe 的默认模式。

| 模式          | 效果                                                        |
| ------------- | ----------------------------------------------------------- |
| Ask           | Vibe 在运行工具前请求批准。                                 |
| Accept Edits  | Vibe 自动批准文件编辑。                                     |
| Smart Approve | Vibe 对每次工具调用进行分类，运行安全的调用，询问有风险的。 |
| Auto Approve  | Vibe 批准所有工具调用。Paseo 将其视为无人值守模式。         |

Vibe 仍在逐步推出 **Smart Approve**。如果没有看到该模式，请在 `config.toml` 中添加下面这一行，然后在 Paseo 中刷新该 Provider：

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
- Vibe 会使用为 Agent 配置的 MCP 服务器。它支持 stdio 和 HTTP 服务器，不支持 SSE 服务器。

## 用量 {#usage}

**Usage** 中的 **Mistral Vibe** 卡片显示你的月度额度：

- **Monthly** 是你的 Vibe 额度。
- **API · Monthly** 是你的 API 额度。
- **Extra usage** 和 **API extra usage** 分别显示这两项额度是否启用了按量付费。

当 Paseo 找到 Mistral API 密钥时，卡片才会出现。卡片只显示 Mistral 为你的账号返回的项目。

Paseo 只读取你的 Mistral API 密钥，从不修改它。查找顺序如下：

1. daemon 环境中的 `MISTRAL_API_KEY`。
2. `$VIBE_HOME/.env`，默认为 `~/.vibe/.env`。
3. macOS 钥匙串。

Paseo 不读取 Linux 或 Windows 的系统密钥环。如果你的密钥只保存在密钥环中，请在前两个位置之一设置 `MISTRAL_API_KEY`。

用量读取的是 daemon 环境，而不是 `agents.providers.mistral-vibe` 下的 `env` 设置。

## 如果你从 ACP 目录添加过 Vibe {#if-you-added-vibe-from-the-acp-catalog}

你无需做任何改动。Paseo 会为现有的 `mistral-vibe` 条目使用内置 Provider，并保留你自定义的 `command` 和 `env`。它不会改写 `config.json`。现有会话仍可恢复。

## 故障排查 {#troubleshooting}

在 Paseo 中打开 **设置 → Providers → Mistral Vibe**。Provider 状态会报告未安装或版本过旧、未登录以及配置错误。

如果 Agent 提示 Mistral Vibe 未登录，请在 daemon 主机上运行 `vibe --setup`，然后刷新该 Provider。

按你的安装方式选择对应的升级命令：

```bash
uv tool upgrade mistral-vibe
brew upgrade mistral-vibe
curl -LsSf https://mistral.ai/vibe/install.sh | bash
```

如果你在 `config.toml` 中更改了模型，请打开 **设置 → Providers → Mistral Vibe** 并选择 **刷新**。
