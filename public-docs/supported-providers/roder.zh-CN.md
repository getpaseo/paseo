---
title: Roder
description: 为 Paseo 安装并添加 Roder。
nav: Roder
---

# Roder {#roder}

Paseo 通过你已安装的 `roder` CLI 经由 stdio 上的 Agent Client Protocol（`roder acp`）运行 Roder。它需要 [Roder 0.3.25](https://github.com/RoderAI/roder/releases/tag/roder/v0.3.25) 或更新版本，并使用你现有的 Roder 凭据和持久化线程存储。

## 开始使用 {#getting-started}

启动 Agent 前，请先在 Paseo 设置中添加 Roder。

1. 在 daemon 主机上[安装 Roder](https://github.com/RoderAI/roder#quick-start)。
2. 为模型提供方完成认证，例如运行 `roder auth login codex`，或参考 [model providers guide](https://github.com/RoderAI/roder/blob/master/docs/model-providers.md)。
3. 在 Paseo 中打开 **设置 → 主机 → Providers**，选择 **+ Provider**，找到 **Roder**，然后选择 **添加**。

如果 `roder` 不在 daemon 的 PATH 中，请使用[命令覆盖](/docs/custom-providers#custom-binary)，并在参数中保留 `acp`。

## 模型、权限与限制 {#models-permissions-and-limits}

- 模型列表来自 Roder 中已注册的提供方，所选模型会保存在对应线程上。
- 权限模式包括 `default`、`accept_all`（自动批准内置编程工具，注入的 MCP 调用仍会请求权限）和 `bypass`（不发起 ACP 权限请求直接执行）。
- Roder 支持文本和图片提示词（PNG、JPEG、WebP 和 GIF，取决于所选模型）、流式输出、取消、stdio 与 streamable HTTP MCP 服务器（因此可保持 Paseo 工具启用）、`session/list` 以及跨进程重启恢复已保存会话。恢复会话时需保留 Roder 数据目录和会话工作区目录，并重新提供匹配的 MCP 工具定义。
- Paseo 的系统提示词会作为持久化线程开发者指令与工作区 `AGENTS.md` 一同生效。更改系统提示词需要新建会话。
- 不支持的功能包括 SSE MCP、MCP 资源和提示词、会话删除、额外工作区根目录、音频提示词、内嵌资源内容，以及其他 Paseo 元数据（`persist`、`providerOptions` 和 `toolPolicy`）。

协议细节见 [Roder's ACP guide](https://github.com/RoderAI/roder/blob/master/docs/roder-acp.md)。
