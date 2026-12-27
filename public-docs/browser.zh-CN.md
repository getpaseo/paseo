---
title: 浏览器
description: 让 Agent 访问 Paseo 桌面应用中的真实浏览器标签页，用于导航、交互、查看日志并验证网页改动。
nav: 浏览器
---

# 浏览器 {#browser}

Paseo 中的 Agent 可以操作 Paseo 桌面应用里的真实浏览器标签页。Agent 可以打开你的本地开发服务器、读取页面内容、点击走完流程、填写表单、查看控制台与网络日志并截图，同时你可以实时观察并在任意时刻介入。

典型用途：

- **验证 UI 改动**：修改组件后，Agent 打开开发服务器并对页面做快照，确认新的文案或布局已经生效。
- **复现并诊断 bug**：按 bug 报告中的点击步骤重放操作，再检查控制台消息与网络耗时。
- **测试多步流程**：验证表单、多步向导、悬停菜单、拖放以及文件上传。
- **在已登录会话中工作**：你自己登录一次后，Agent 就能在同一个标签页会话里验证登录后的页面。

## 启用 {#enabling}

浏览器工具允许 Agent 读取并控制 Paseo 浏览器标签页，包括已登录的会话状态。仅为你信任的 Agent 启用此功能。

浏览器工具默认关闭，按主机配置：

- **在应用中**：打开 **设置 → 主机 → 工具与提示词**，开启 **启用工具**，展开后开启 **浏览器**。
- **在 `config.json` 中**（`~/.paseo/config.json`）：

```json
{
  "daemon": {
    "tools": {
      "enabled": true,
      "groups": {
        "browser": true
      }
    }
  }
}
```

直接编辑 `config.json` 后请运行 `paseo reload`。启动新的 Agent 会话或重新加载已有会话即可获得新启用的工具。

## 仅限桌面端的架构 {#desktop-only-architecture}

浏览器标签页运行在 Paseo 桌面应用内置的 webview 中。当 Agent 通过 MCP 调用浏览器工具时，daemon 会将该调用转发给已连接的桌面应用并交由目标 webview 执行。daemon 本身不运行浏览器，在没有已连接的桌面浏览器宿主时返回错误。协议本身与宿主无关，未来其他宿主也可以支持同一套工具。

关键运行行为：

- **按工作区隔离的标签页**：Agent 只能看到并控制所属工作区内的标签页。新标签页在后台打开，不会抢占你的焦点。
- **标签页到宿主的路由**：daemon 会记录每个标签页归属的桌面宿主，并将标签页级命令路由过去。`browser_list_tabs` 会汇总所有已连接宿主的标签页。
- **可信输入**：点击、按键、悬停和拖动都以真实浏览器输入事件派发，会触发 CSS `:hover`，页面收到的事件与真实用户一致。每次操作前都会等待目标元素可见、可用且位置稳定。
- **非阻塞对话框**：`alert` 会自动确认，`confirm`、`prompt` 和 `beforeunload` 会自动取消。所有被处理的对话框都会记录在工具结果中。

## Agent 如何检查与操作页面 {#how-an-agent-inspects-and-drives-a-page}

主要检查工具是 `browser_snapshot`，它以无障碍树形式返回页面标题、文本、表单状态和层级结构，而不是原始 HTML：

```yaml
- document "Settings"
  - heading "Workspace" [level=1]
  - text: "Connected as Maya"
  - textbox "Display name" [ref=@e2]
  - button "Save changes" [ref=@e3]
```

可交互元素带有 `@e2`、`@e3` 这样的引用。Agent 将这些引用传给 `browser_click`、`browser_fill` 等交互工具。引用来自该标签页的最新快照，页面变化后即会失效；使用过期引用会返回错误，而不会误操作到其他元素。

对于无障碍树无法呈现的视觉细节，Agent 会调用 `browser_screenshot`。对于运行时诊断，`browser_logs` 会返回控制台消息和网络耗时。全部 23 个 `browser_*` 工具、参数及错误码均记录在 [MCP 浏览器工具参考](/docs/reference/mcp#browser-tools)中。

## 安全边界 {#security-boundaries}

- **允许的 URL**：导航支持 `http://` 和 `https://` URL，以及不带协议的主机 URL（如 `localhost:3000`、`example.com/path` 或 `[::1]:5173`），后者会自动规范化为 `http://`。`file://` 等非 HTTP 协议会被拒绝。
- **限于工作区的文件上传**：文件上传只能引用 Agent 所属工作区内的文件。
- **共享 Paseo 浏览器配置**：标签页共享你在 Paseo 中使用的浏览器配置文件，包括 cookie 和登录状态。这让需要登录的页面测试成为可能，也是该功能必须按主机显式开启的原因。

## Desktop 原生 DevTools API {#native-desktop-devtools-api}

浏览器插件可以检查 `paseoDesktop.browser.nativeBridgeVersion`（目前为 `1`），
并使用 `sendNativeCommand`、`readNativeEvents` 和 `captureNativeFrame`。
请求需指定浏览器标签页和工作区。Desktop 会确认标签页属于调用方的窗口和工作区。
要新建、关闭或移动标签页，请使用常规的浏览器标签页 API。

请先启用相应的 CDP 域，再读取事件，并定期清空事件缓冲区。缓冲区会报告丢弃的事件数。
当另一条命令正在等待 JavaScript 时，你仍可检查或恢复已暂停的执行。
投屏没有新画面时，静态截图会刷新未发生变化的标签页。

## 何时使用 Paseo 浏览器 {#when-to-use-the-paseo-browser}

以下场景适合使用 Paseo 内置浏览器：

- **希望实时观察本地或远程 Agent 的操作**：你可以直接在 Paseo 桌面应用的标签页中看到页面变化，而不是面对另一台机器上看不见的无头浏览器。
- **希望浏览器留在工作区内**：浏览器标签页与 Agent 会话、终端和 diff 位于同一个工作区中。
- **不想额外安装配置**：浏览器工具内置在 Paseo 中，无需单独安装 MCP 服务器或 CLI。

当浏览器自动化需要独立运行时（例如无头 CI 流水线、已有的自动化测试套件，或不依赖 Paseo 桌面会话的浏览器脚本），请选择 Playwright 或 `agent-browser` 等独立工具。
