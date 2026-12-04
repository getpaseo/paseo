---
title: DeepSeek Harness
description: 为 Paseo 安装并添加 DeepSeek Harness。
nav: DeepSeek Harness
---

# DeepSeek Harness {#deepseek-harness}

Paseo 在 daemon 主机上通过 Agent Client Protocol（ACP）运行 DeepSeek Harness（`dsh`）。

## 开始使用 {#getting-started}

1. 在 daemon 主机上[安装 DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)，确保 daemon 能通过 PATH 找到 `dsh`。
2. 为 ACP 配置文件[设置模型 Provider 和凭据](https://deepseek-harness.github.io/deepseek-harness/en/guide/providers)。如果使用 `DEEPSEEK_API_KEY`，请确保 daemon 进程能读取该变量。
3. 在 Paseo 中打开 **设置 → 主机 → Providers**，选择 **+ Provider**，找到 **DeepSeek Harness**，然后选择 **添加**。

Paseo 默认运行 `dsh --profile acp`。你可以通过[命令覆盖](/docs/custom-providers#custom-binary)使用 `--profile <name>` 选择自定义 ACP 配置文件，使用 `--patch <path>` 应用配置补丁，或指定 `dsh` 的路径。

## 模型和会话 {#models-and-sessions}

你可以从 DSH 当前配置中的模型里选择。Paseo 会显示每个模型的 Provider，并在模型支持时提供推理强度选项。

[DSH ACP 桥接](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/acp/acp/README.md)支持 MCP 工具，也可以恢复已保存的会话。
