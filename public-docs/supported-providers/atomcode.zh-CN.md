---
title: AtomCode
description: 安装 AtomCode 并在 Paseo 中运行。
nav: AtomCode
---

# AtomCode {#atomcode}

Paseo 通过你已安装的 `atomcode` CLI 提供的 Agent Client Protocol 服务（`atomcode acp`）运行 AtomCode。它使用你的本地 CLI、配置和现有登录状态。

## 开始使用 {#getting-started}

AtomCode 内置于 Paseo 且默认启用。

1. 在 daemon 主机上通过 AtomCode 的任一官方渠道安装：

   ```bash
   curl -fsSL https://raw.atomgit.com/atomgit_atomcode/atomcode/raw/main/scripts/install.sh | sh
   ```

   ```bash
   npm install -g @atomgit.com/atomcode
   ```

   ```bash
   brew install --cask atomcode
   ```

2. 在终端中运行 `atomcode` 并登录。
3. 在 Paseo 中启动 Agent 时选择 **AtomCode**。

如果 `atomcode` 不在 daemon 的 PATH 中，请使用[命令覆盖](/docs/custom-providers#custom-binary)，并在参数中保留 `acp`。

## 模式 {#modes}

**Build** 是默认模式。

| 模式        | 效果                                   |
| ----------- | -------------------------------------- |
| Build       | 标准模式。AtomCode 在运行工具前询问。  |
| AcceptEdits | 工作目录内的文件编辑无需询问即被批准。 |
| Auto        | 工具无需批准提示即可运行。             |
| Plan        | 只读规划。AtomCode 不编辑文件。        |

## 更新 {#updating}

AtomCode 通过 `atomcode upgrade` 原地更新。Paseo 从该 Provider 的安装区域运行同一条命令，新版本从之后启动的 Agent 开始生效。
