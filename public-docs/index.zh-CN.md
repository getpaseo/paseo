---
title: 什么是 Paseo
description: 一个开源的 Agent 开发环境，通过桌面端、移动端、网页端和 CLI 在并行工作区中运行编程 Agent。
nav: 什么是 Paseo
---

# 什么是 Paseo {#what-is-paseo}

Paseo 是一个开源的 Agent 开发环境，直接在你自己的机器上运行编程 Agent。

你的代码、凭据和 Agent 运行时始终留在你的笔记本电脑或服务器上，同时桌面端、移动端、网页端和 CLI 客户端可以随时随地连接。在[安装](/docs/installation)中选择适合的桌面端、移动端、服务器或容器部署方式。

## Paseo 能做什么 {#what-paseo-does}

**并行工作区与 Git worktree**。为相互独立的任务分配各自的[工作区](/docs/workspaces)与隔离的 [Git worktree](/docs/worktrees)，让多个 Agent 同时编辑代码而不产生文件冲突。你可以并排比较不同的实现方案，自动化每个 worktree 的初始化与开发服务器端口分配，并在归档时自动清理资源。

**沿用你自己的编程 Agent 与凭据**。Paseo 封装你已安装并登录的编程 Agent，例如 Claude Code、Codex 和 OpenCode，同时支持数十个其他原生和 ACP [Provider](/docs/providers)。会话保留你现有的订阅、API 密钥、配置、技能和 MCP 服务器，你也可以通过[语音](/docs/voice)在本地或云端听写提示词。

**从提示词到测试都在一个工作区完成**。在分栏布局中将 Agent 会话、文件编辑器、diff、PR 上下文、终端和内置[桌面浏览器](/docs/browser)放在一起。你可以运行应用、检查实时页面、评论 diff，并直接要求 Agent 修改，无需在不同工具之间切换。

**为自动化与扩展而构建**。通过 [CLI](/docs/cli) 在任意 shell 中自动化管理工作区与会话，使用[编排](/docs/orchestration)跨 Provider 委派任务，或借助[定时任务](/docs/schedules)运行周期性工作。你可以通过内置 [MCP 服务器](/docs/mcp)连接外部工具，使用 [TypeScript SDK](/docs/sdk) 编写自定义工作流，借助[插件](/docs/plugins)扩展应用和服务器，或使用 [Paseo Hub](/docs/hub) 从 GitHub、Linear、Slack 和 Discord 触发运行。

**默认开源且注重隐私**。Paseo 基于 Apache-2.0 许可开源，不收集遥测数据，不包含跟踪代码，也不要求注册 Paseo 账号。所有连接模式与信任边界均记录在[安全概览](/docs/security)中。

## 客户端与服务器 {#client-and-server}

Paseo 采用客户端-服务器架构。

**服务器**（Paseo daemon）运行在存放代码的机器上，例如你的笔记本电脑、远程开发机或 [Docker](/docs/server/docker) 主机。它管理你的工作区、Agent 会话、终端和工作区脚本，因此关闭客户端或切换设备后，正在运行的工作仍会继续。

**Paseo 桌面应用**将本地服务器和桌面客户端打包成一个开箱即用的应用，会自动启动并管理 daemon，让你无需手动运行服务器。

任意**客户端**都可以同时连接一台或多台服务器：

- **桌面应用**：运行内置的本地服务器，也可以连接远程服务器。
- **移动应用**：原生 iOS 和 Android 客户端，让你在手机或平板上继续处理工作。
- **网页应用**：在浏览器中运行，支持托管访问或由你的服务器直接作为[自托管 Web UI](/docs/server/web-ui) 提供。
- **[CLI](/docs/cli)**（`paseo`）：在任意 shell 或脚本中控制服务器、工作区和 Agent 会话。

客户端可以在本机直接连接，也可以通过 TCP、[SSH 或 Tailscale](/docs/server/remote-access) 直接连接，或通过可选的[端到端加密中继](/docs/security/relay-encryption)连接。

## 核心概念 {#core-concepts}

Paseo 通过四个核心概念组织工作与扩展能力：

- **项目**：注册在服务器上的目录或 Git 仓库。
- **工作区**：项目内一个具体的工作目录，可以指向项目目录本身，也可以指向一个 Git worktree。
- **Agent 会话**：工作区内与编程 Agent 的一次对话，与该工作区的终端、文件、diff 和浏览器标签页共享同一个工作目录。
- **插件**：安装在服务器上的扩展，可为桌面端、网页端和移动端客户端添加 Provider、生命周期 hook、工具、主题或界面视图。

多个 Agent 会话可以在同一个工作区中并排运行，例如一个负责实现改动，另一个负责审查 diff。[工作区](/docs/workspaces)介绍了隔离模式与并行任务流程，[插件快速上手](/docs/plugins)介绍了如何构建与安装插件。
