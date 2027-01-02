---
title: Provider
description: 通过原生集成、ACP 目录、自定义 Provider 和 Provider 插件在 Paseo 中运行已安装的编程 Agent。
nav: Provider
---

# Provider {#providers}

Paseo 运行你在 daemon 主机上安装并登录的编程 Agent。你可以在多个工作区中[并行运行任务](/docs/workspaces#run-parallel-tasks)，为每个会话选择不同的 Provider，并在同一个应用中审查它们的改动，同时保留你现有的账号、订阅、API 密钥、配置、技能和 MCP 服务器。

## Provider 的工作原理 {#how-providers-work}

Provider 是 Paseo 与外部 Agent CLI 之间的约定：daemon 如何启动二进制文件、流式读取输出、发送后续消息，以及暴露权限模式和模型。CLI 位于你的 daemon 主机上，作为本地子进程运行。

Paseo 通过三种方式连接编程 Agent：

- **原生 Provider**：Paseo 为 12 个 Agent 提供了结构化集成，在 CLI 支持的情况下包含权限模式元数据、会话导入和用量报告。
- **ACP 目录中的 Agent**：Paseo 通过通用适配器运行任何使用 [Agent Client Protocol](https://agentclientprotocol.com)（ACP）的 Agent。应用内目录列出了 37 个以上的 ACP Agent，你可以直接从设置中添加。
- **自定义 Provider 和 Provider 插件**：在[自定义 Provider](/docs/providers/custom) 中配置额外的 Provider 条目、替代 API 端点、自定义二进制文件或未列入目录的 ACP Agent，也可以构建或安装 [Provider 插件](/docs/plugins/providers)。

无论哪种方式，底层 CLI 都由你在 daemon 主机上安装并完成认证，Paseo 负责启动它。你可以使用 [Agent 配置](/docs/agent-profiles)保存可复用的 Provider、模型和权限预设。如果已安装的 CLI 未显示，可以在[排查找不到 Provider 的问题](/docs/troubleshooting#paseo-cannot-find-a-provider)中检查 daemon 的 `PATH` 和诊断输出。

## 原生 Provider {#native-providers}

大多数原生 Provider 在你在 daemon 主机上安装并登录 CLI 后会自动出现在 Paseo 中。打开对应 Provider 的页面可查看安装步骤、权限模式和默认设置。

| Provider                                         | CLI                                                       | 可用状态     | 简介                                                              |
| ------------------------------------------------ | --------------------------------------------------------- | ------------ | ----------------------------------------------------------------- |
| [Antigravity](/docs/providers/antigravity)       | `agy`（`agy acp`）                                        | 默认启用     | 经由 ACP 运行 Google 的 Antigravity CLI。                         |
| [Claude Code](/docs/providers/claude-code)       | `claude`                                                  | 默认启用     | 通过 Claude Agent SDK 运行 Anthropic 的编程 Agent。               |
| [Codex](/docs/providers/codex)                   | `codex`                                                   | 默认启用     | 通过 app-server 接口运行 OpenAI 的工作区 Agent。                  |
| [fx](/docs/providers/fx)                         | `fx`（`fx acp`）                                          | 从设置中添加 | 经由 ACP 运行 Vercel Labs 的编程 Agent。                          |
| [GitHub Copilot](/docs/providers/github-copilot) | `copilot`（`copilot --acp`）                              | 默认启用     | 经由 ACP 运行 GitHub 的 AI 结对编程助手。                         |
| [Grok Build](/docs/providers/grok)               | `grok`（`grok --no-auto-update agent --no-leader stdio`） | 默认启用     | 经由 ACP 运行 xAI 的统一版 Grok Build 编程 CLI。                  |
| [Hoplite](/docs/providers/hoplite)               | `hoplite`（`hoplite acp`）                                | 从设置中添加 | 经由 ACP 运行云端编程 Agent。                                     |
| [Mistral Vibe](/docs/providers/mistral-vibe)     | `vibe-acp`                                                | 默认启用     | 经由 ACP 运行 Mistral 的编程 Agent。                              |
| [Muse Code](/docs/providers/muse-code)           | `muse`（`muse serve`）                                    | 默认启用     | 经由 MSP 运行 Meta 的终端编程 Agent。                             |
| [Oh My Pi](/docs/providers/omp)                  | `omp`                                                     | 默认关闭     | 支持多家 Provider 的编程 Agent，可在设置或 `config.json` 中启用。 |
| [OpenCode](/docs/providers/opencode)             | `opencode`                                                | 默认启用     | 开源编程助手。                                                    |
| [Pi](/docs/providers/pi)                         | `pi`                                                      | 默认启用     | 极简的终端编程 Agent。                                            |

## ACP 目录中的 Agent {#acp-catalog-agents}

Paseo 可以运行任何使用 [Agent Client Protocol](https://agentclientprotocol.com)（ACP）的 Agent。应用内目录列出了 37 个以上可直接添加的 Agent。

从目录添加其中一个：

1. 如果该 Agent 不是通过 `npx` 或 `uvx` 启动的，请先在 daemon 主机上安装它的 CLI。
2. 在 Paseo 中打开 **设置 → 主机 → Providers**。
3. 选择 **+ Provider**，找到该 Agent，然后选择 **添加**。

通过 `npx` 或 `uvx` 启动的条目只需要 daemon 主机上有该工具。如果缺少 CLI，Provider 页面会显示 **未安装**，选择 **安装** 会打开它的安装说明。

- [Amp](https://github.com/tao12345666333/amp-acp)：前沿的编程 Agent。
- [Auggie CLI](https://www.augmentcode.com/)：Augment Code 的 Agent，由其上下文引擎支撑。
- [Autohand Code](https://www.autohand.ai/cli/)：Autohand AI 的编程 Agent。
- [Cline](https://cline.bot/cli)：自主编程 Agent。
- [Codebuddy Code](https://www.codebuddy.cn/cli/)：腾讯云的编程工具。
- [CodeWhale](https://codewhale.net/)：面向 DeepSeek V4 和开放模型的终端编程 Agent。
- [Cortex Code](https://docs.snowflake.com/en/user-guide/cortex-code/cortex-code-cli)：Snowflake 的编程 Agent。
- [Corust Agent](https://github.com/Corust-ai/corust-agent-release/releases)：专注于 Rust 的编程伙伴。
- [crow-cli](https://crow-ai.dev/)：极简的原生 ACP 编程 Agent。
- [Cursor](https://cursor.com/docs/cli/overview)：Cursor 的编程 Agent。
- [DeepAgents](https://docs.langchain.com/oss/javascript/deepagents/overview)：基于 LangChain 的编程 Agent。
- [Devin CLI](https://cli.devin.ai/docs)：Cognition 面向终端的 Devin。
- [DimCode](https://dimcode.dev/docs/acp.html)：多模型编程 Agent。
- [Dirac](https://dirac.run)：开源 Agent，支持基于哈希锚点的并行编辑。
- [Factory Droid](https://factory.ai/product/cli)：Factory AI 的编程 Agent。
- [fast-agent](https://fast-agent.ai/acp/)：支持多家 Provider 的编程 Agent。
- [Gajae Code](https://gajae-code.com)：订阅制编程 Agent，采用先规划再修改的工作流。
- [Gemini CLI](https://geminicli.com)：Google 官方的 Gemini CLI。
- [GLM Agent](https://github.com/stefandevo/glm-acp-agent)：智谱 AI 的 GLM 编程 Agent。
- [goose](https://block.github.io/goose/)：Block 的本地开源 AI Agent。如果 goose 支持发现模型清单，Paseo 会列出 goose 中所有已配置 Provider 的模型。
- [Hermes Agent](https://hermes-agent.nousresearch.com/docs/user-guide/features/acp)：Nous Research 的自我改进型 Agent。Paseo 会显示每次终端调用的完整命令。
- [Junie](https://junie.jetbrains.com/docs/junie-cli-acp.html)：JetBrains 的编程 Agent。
- [Kilo Code](https://kilo.ai/docs/code-with-ai/platforms/cli)：开源编程 Agent。
- [Kimi Code CLI](https://github.com/MoonshotAI/kimi-code)：月之暗面的编程助手。
- [Kiro CLI](https://kiro.dev/docs/cli/acp/)：Amazon 的编程 Agent。
- [MiniMax Code](https://agent.minimax.io)：MiniMax 的终端编程 Agent。
- [Minion Code](https://github.com/femto/minion-code)：基于 Minion 框架的编程 Agent。
- [Nova](https://www.compassap.ai/portfolio/nova.html)：Compass AI 的软件工程师。
- [Poolside](https://docs.poolside.ai/cli/pool)：Poolside 的编程 Agent。
- [Qoder](https://qoder.com)：Agent 式编程助手。
- [Qwen Code](https://qwenlm.github.io/qwen-code-docs/en/users/overview)：阿里巴巴的通义千问编程助手。
- [siGit Code](https://github.com/getsigit/sigit)：本地优先的编程 Agent，可选使用设备端 LLM。
- [Stakpak](https://stakpak.dev/)：基于 Rust 的 DevOps Agent。
- [TRAE CLI](https://docs.trae.cn/cli_get-started-with-trae-cli)：字节跳动官方的 TRAE 编程 Agent。
- [VT Code](https://github.com/vinhnx/VTCode/blob/main/docs/guides/zed-acp.md)：开源的多 Provider 编程 Agent。

应用内目录是此列表的固定版本来源，[paseo.sh/agents](/agents) 提供了各个受支持编程 Agent 的独立页面。要添加未列入目录的 ACP Agent，请配置[自定义 ACP Provider](/docs/providers/custom#acp-providers)。
