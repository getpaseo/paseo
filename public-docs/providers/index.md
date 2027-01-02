---
title: Providers
description: Run installed coding agents in Paseo with native integrations, the ACP catalog, custom providers, and provider plugins.
nav: Providers
order: 12
category: Features
---

# Providers

Paseo runs coding agents that you install and sign in to on your daemon host. You can [run parallel tasks](/docs/workspaces#run-parallel-tasks) across workspaces, choose a provider for each session, and review their changes in one app while keeping your existing accounts, subscriptions, API keys, configuration, skills, and MCP servers intact.

## How providers work

A provider is the contract between Paseo and an external agent CLI: how the daemon launches the binary, streams output, sends follow-ups, and exposes permission modes and models. The CLI lives on your daemon host and runs as a local subprocess.

Paseo connects to coding agents in three ways:

- **Native providers**: Paseo ships structured integrations for 12 agents, including permission mode metadata, session import, and usage reporting where the CLI supports them.
- **ACP catalog agents**: Paseo runs any agent that speaks the [Agent Client Protocol](https://agentclientprotocol.com) (ACP) through a generic adapter. The in-app catalog lists 37+ ACP agents that you can add from Settings.
- **Custom providers and provider plugins**: Configure extra provider entries, alternative API endpoints, custom binaries, or unlisted ACP agents in [Custom providers](/docs/providers/custom), or build and install [provider plugins](/docs/plugins/providers).

In every case, you install and authenticate the underlying CLI on your daemon host, and Paseo launches it. Save reusable provider, model, and permission presets with [agent profiles](/docs/agent-profiles). If an installed CLI does not appear, inspect the daemon `PATH` and diagnostic output under [troubleshooting missing providers](/docs/troubleshooting#paseo-cannot-find-a-provider).

## Native providers

Most native providers appear in Paseo automatically after you install and sign in to the CLI on your daemon host. Open a provider page for setup steps, permission modes, and defaults.

| Provider                                         | CLI                                                      | Availability       | Summary                                                           |
| ------------------------------------------------ | -------------------------------------------------------- | ------------------ | ----------------------------------------------------------------- |
| [Antigravity](/docs/providers/antigravity)       | `agy` (`agy acp`)                                        | Enabled by default | Google's Antigravity CLI over ACP.                                |
| [Claude Code](/docs/providers/claude-code)       | `claude`                                                 | Enabled by default | Anthropic's coding agent through the Claude Agent SDK.            |
| [Codex](/docs/providers/codex)                   | `codex`                                                  | Enabled by default | OpenAI's workspace agent through its app-server interface.        |
| [fx](/docs/providers/fx)                         | `fx` (`fx acp`)                                          | Add from Settings  | Vercel Labs' coding agent over ACP.                               |
| [GitHub Copilot](/docs/providers/github-copilot) | `copilot` (`copilot --acp`)                              | Enabled by default | GitHub's AI pair programmer over ACP.                             |
| [Grok Build](/docs/providers/grok)               | `grok` (`grok --no-auto-update agent --no-leader stdio`) | Enabled by default | xAI's unified Grok Build coding CLI over ACP.                     |
| [Hoplite](/docs/providers/hoplite)               | `hoplite` (`hoplite acp`)                                | Add from Settings  | Cloud coding agent over ACP.                                      |
| [Mistral Vibe](/docs/providers/mistral-vibe)     | `vibe-acp`                                               | Enabled by default | Mistral's coding agent over ACP.                                  |
| [Muse Code](/docs/providers/muse-code)           | `muse` (`muse serve`)                                    | Enabled by default | Meta's terminal coding agent over MSP.                            |
| [Oh My Pi](/docs/providers/omp)                  | `omp`                                                    | Off by default     | Multi-provider coding agent. Enable in Settings or `config.json`. |
| [OpenCode](/docs/providers/opencode)             | `opencode`                                               | Enabled by default | Open-source coding assistant.                                     |
| [Pi](/docs/providers/pi)                         | `pi`                                                     | Enabled by default | Minimal terminal coding agent.                                    |

## ACP catalog agents

Paseo runs any agent that speaks the [Agent Client Protocol](https://agentclientprotocol.com) (ACP). The in-app catalog lists 37+ agents ready to add.

To add one from the catalog:

1. If the agent does not launch through `npx` or `uvx`, install its CLI on your daemon host.
2. Open **Settings → Host → Providers** in Paseo.
3. Select **+ Provider**, find the agent, and select **Add**.

Entries that launch through `npx` or `uvx` need only that tool on your daemon host. If a CLI is missing, the provider page shows **Not installed**, and **Install** opens its install instructions.

- [Amp](https://github.com/tao12345666333/amp-acp), frontier coding agent.
- [Auggie CLI](https://www.augmentcode.com/), Augment Code's agent backed by their context engine.
- [Autohand Code](https://www.autohand.ai/cli/), Autohand AI's coding agent.
- [Cline](https://cline.bot/cli), autonomous coding agent.
- [Codebuddy Code](https://www.codebuddy.cn/cli/), Tencent Cloud's coding tool.
- [CodeWhale](https://codewhale.net/), terminal coding agent for DeepSeek V4 and open models.
- [Cortex Code](https://docs.snowflake.com/en/user-guide/cortex-code/cortex-code-cli), Snowflake's coding agent.
- [Corust Agent](https://github.com/Corust-ai/corust-agent-release/releases), Rust-focused coding partner.
- [crow-cli](https://crow-ai.dev/), minimal ACP-native coding agent.
- [Cursor](https://cursor.com/docs/cli/overview), Cursor's coding agent.
- [DeepAgents](https://docs.langchain.com/oss/javascript/deepagents/overview), LangChain-powered coding agent.
- [Devin CLI](https://cli.devin.ai/docs), Cognition's Devin for the terminal.
- [DimCode](https://dimcode.dev/docs/acp.html), multi-model coding agent.
- [Dirac](https://dirac.run), open-source agent with hash-anchored parallel edits.
- [Factory Droid](https://factory.ai/product/cli), Factory AI's coding agent.
- [fast-agent](https://fast-agent.ai/acp/), multi-provider coding agent.
- [Gajae Code](https://gajae-code.com), subscription-based coding agent with plan-before-mutation workflows.
- [Gemini CLI](https://geminicli.com), Google's official Gemini CLI.
- [GLM Agent](https://github.com/stefandevo/glm-acp-agent), Zhipu AI's GLM coding agent.
- [goose](https://block.github.io/goose/), Block's local open-source AI agent. Paseo lists models from all providers configured in goose when goose supports model inventory discovery.
- [Hermes Agent](https://hermes-agent.nousresearch.com/docs/user-guide/features/acp), Nous Research's self-improving agent. Paseo shows the full command of each terminal call.
- [Junie](https://junie.jetbrains.com/docs/junie-cli-acp.html), JetBrains' coding agent.
- [Kilo Code](https://kilo.ai/docs/code-with-ai/platforms/cli), open-source coding agent.
- [Kimi Code CLI](https://github.com/MoonshotAI/kimi-code), Moonshot AI's coding assistant.
- [Kiro CLI](https://kiro.dev/docs/cli/acp/), Amazon's coding agent.
- [MiniMax Code](https://agent.minimax.io), MiniMax's terminal coding agent.
- [Minion Code](https://github.com/femto/minion-code), Minion-framework coding agent.
- [Nova](https://www.compassap.ai/portfolio/nova.html), Compass AI's software engineer.
- [Poolside](https://docs.poolside.ai/cli/pool), Poolside's coding agent.
- [Qoder](https://qoder.com), agentic coding assistant.
- [Qwen Code](https://qwenlm.github.io/qwen-code-docs/en/users/overview), Alibaba's Qwen coding assistant.
- [siGit Code](https://github.com/getsigit/sigit), local-first coding agent with optional on-device LLM.
- [Stakpak](https://stakpak.dev/), Rust-based DevOps agent.
- [TRAE CLI](https://docs.trae.cn/cli_get-started-with-trae-cli), ByteDance's official TRAE coding agent.
- [VT Code](https://github.com/vinhnx/VTCode/blob/main/docs/guides/zed-acp.md), open-source multi-provider coding agent.

The in-app catalog is the version-pinned source of this list, and [paseo.sh/agents](/agents) provides dedicated pages for supported coding agents. Add an unlisted ACP agent through [custom ACP providers](/docs/providers/custom#acp-providers).
