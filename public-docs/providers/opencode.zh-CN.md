---
title: OpenCode
description: 安装 OpenCode 并在 Paseo 中运行。
nav: OpenCode
---

# OpenCode {#opencode}

Paseo 通过你已安装的 `opencode` CLI 运行 OpenCode。它使用你现有的凭据和配置。

## 开始使用 {#getting-started}

OpenCode 内置于 Paseo 且默认启用。

1. 在 daemon 主机上安装 [OpenCode](https://opencode.ai/)：

   ```bash
   npm install -g opencode-ai
   ```

2. 为 OpenCode 配置模型 Provider，并确认 `opencode` 可以在终端中运行。
3. 在 Paseo 中启动 Agent 时选择 **OpenCode**。

如果你使用 OpenCode v2，请安装 2.0.10 或更高版本。Paseo 会拒绝更早的 v2 版本。

如果 `opencode` 不在 daemon 的 PATH 中，请使用[命令覆盖](/docs/providers/custom#custom-binary)。

## 模式 {#modes}

Paseo 将 OpenCode 的 Agent 显示为模式。

| 模式  | 效果                                |
| ----- | ----------------------------------- |
| Build | 允许编辑文件和执行工具。            |
| Plan  | 只读规划。OpenCode 会避免编辑文件。 |

OpenCode v1 显示未隐藏的 `primary` 和 `all` Agent。OpenCode v2 显示所有未隐藏且模式不是 `subagent` 的 Agent。

## 添加全局协调者 {#add-a-global-coordinator}

使用 OpenCode v1 时，在运行 Paseo daemon 的用户的主目录下创建 `~/.config/opencode/agents/coordinator.md`。

```markdown
---
description: Coordinate reviews and summarize findings
mode: primary
permission:
  edit: deny
  task: deny
  bash: ask
---

Summarize findings and delegate edits instead of modifying files directly.
```

在项目目录外运行 `opencode debug agent coordinator`，确认模式为 `primary`，编辑和原生子 Agent 工具均已禁用，且 `bash` 对所有命令都要求审批。请检查命令参数，即使是 `git diff` 也能通过 `--output` 写入文件。

按照 [Agent 配置指南](/docs/agent-profiles#use-a-custom-mode)操作，确保直接启动和委派时都需要审批 shell 命令。

## 另请参阅 {#see-also}

- GitHub 上的[使用现有的 OpenCode v2 服务器](https://github.com/getpaseo/paseo/blob/main/docs/custom-providers.md#opencode-with-an-existing-v2-server)：让 Paseo 使用已经在运行的 OpenCode 服务器。
- [Provider 选项](/docs/reference/sdk#opencode)：为通过 SDK 创建的 Agent 设置 OpenCode 权限规则。
