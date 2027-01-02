---
title: Claude Code
description: 使用你现有的 Claude 套餐在 Paseo 中运行 Claude Code。
nav: Claude Code
---

# Claude Code {#claude-code}

Paseo 通过官方的 `claude` CLI 和 Claude Agent SDK 运行 Claude Code。它使用你的本地安装和现有的 Claude 账号。

## 开始使用 {#getting-started}

Claude Code 内置于 Paseo 且默认启用。

1. 在 daemon 主机上安装 [Claude Code CLI](https://code.claude.com/docs/en/setup#install-claude-code)。
2. 在终端中运行 `claude` 并登录。
3. 在 Paseo 中启动 Agent 时选择 **Claude**。

如果 `claude` 不在 daemon 的 PATH 中，请使用[命令覆盖](/docs/providers/custom#custom-binary)。

如果 Claude 登录过期，请在 Claude Code CLI 中重新登录，然后在 Paseo 中启动新的会话。正在运行的会话会保留启动时的认证状态，重新登录不会更新已有的活跃会话。

## 多个 Claude 账号 {#multiple-claude-accounts}

在 **设置 → 你的主机 → 提供商** 中可以并行运行多个 Claude 账号（例如工作与个人订阅，或单独的 API key）。

1. 选择 **添加提供商**，选择 **复制你的一个提供商**，选定 **Claude**，输入 **名称**，然后选择 **创建**。你也可以打开 **Claude** 的操作菜单并选择 **复制一份**。
2. 在新 Provider 页面中，将 **Config folder** 设为 **托管** 或单独的 **自定义** 目录，使该账号使用独立登录：
   - **托管**：在 `$PASEO_HOME/providers/<id>/` 下创建独立目录，使用独立的登录态和配置。移除该 Provider 时，Paseo 会一并删除此目录以及它在 macOS 钥匙串中的登录项。
   - **自定义**：指向你自行管理的目录路径。移除该 Provider 时会保留该目录。
   - **默认**：共享你的主 `~/.claude` 目录和 CLI 登录态。使用 **默认** 登录会替换主 **Claude** Provider 和终端正在使用的账号。
3. 将 **Config folder** 设为 **托管** 后，如需复用主 `~/.claude` 中的 `CLAUDE.md`、`skills`、`commands`、`agents` 和 `rules`（且不共享登录态或会话状态），请打开 **Share instructions and skills**。
4. 选择 **Credential source**（**CLI login**、**API key** 或 **OAuth token**），如使用兼容 Anthropic 的端点请填写 **Base URL**，然后选择 **保存**。
5. 如果选择了 **CLI login**，请复制 **在终端中登录** 下方的命令并在 daemon 主机上运行。当 **Config folder** 为 **托管** 或 **自定义** 时，Paseo 会预填 `CLAUDE_CONFIG_DIR` 和 `CLAUDE_SECURESTORAGE_CONFIG_DIR` 以执行 `claude auth login`，登录仅作用于该账号。当 **Config folder** 为 **默认** 时，命令会直接运行 `claude auth login` 并更新你的主 `~/.claude` 登录。

在设置中填写的 API key 和 OAuth token 会保存在 `$PASEO_HOME/paseo.db` 中，不会写入 `config.json`。登录了不同 CLI 账号的实例会在 Paseo 中分别统计用量。

关于环境变量、重命名、移除或在 `config.json` 中配置条目，请参见[多个配置](/docs/providers/custom#multiple-profiles)。

## 在 Paseo 中使用 Claude Code 需要额外付费吗？ {#does-claude-code-cost-extra-in-paseo}

不需要。在 Paseo 中使用 Claude Code 计入你正常的 Claude 套餐额度，不需要单独的 Agent SDK 额度。

你仍然需要一个包含 Claude Code 的 Claude 套餐，套餐原有的用量限制同样适用。

## Artifacts {#artifacts}

Paseo 默认启用 Claude Code 原生的 Artifact 工具，用于读取、创建和更新 Claude artifact。能否使用仍取决于你的 Claude Code 版本和账号。

如需关闭，在 Claude provider 的环境变量中将 `CLAUDE_CODE_ARTIFACT` 设为 `"0"`：

```json
{
  "agents": {
    "providers": {
      "claude": {
        "env": {
          "CLAUDE_CODE_ARTIFACT": "0"
        }
      }
    }
  }
}
```

daemon 环境或 provider 配置中的显式值优先于默认值。启动新会话或重新加载已有会话即可生效。

## 在 Paseo 终端中使用 Claude Code {#use-claude-code-in-the-paseo-terminal}

Claude Code 也可以在 Paseo 终端中运行。在工作区中打开终端并运行 `claude`，即可获得标准的 CLI 体验。

你可以在 Paseo 的桌面端、网页端或移动端使用终端，同时保留对工作区、git 改动和其他 Paseo 工具的访问。

## 另请参阅 {#see-also}

- [Provider](/docs/providers)：可以与 Claude Code 一起运行的其他 Agent。
- [自定义 Provider](/docs/providers/custom)：自定义二进制、第三方端点或多个 Claude Provider 条目。
- [Paseo 与 Claude Desktop 对比](/alternatives/claude-desktop)：功能比较。
