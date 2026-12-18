<p align="center">
  <img src="assets/brand/marks/paseo-green.svg" width="64" height="64" alt="Paseo Video 标志">
</p>

<h1 align="center">Paseo Video</h1>

<p align="center">
  <a href="README.md">English</a> ·
  <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://github.com/gongstudent/paseo-video/stargazers">
    <img src="https://img.shields.io/github/stars/gongstudent/paseo-video?style=flat&logo=github" alt="GitHub stars">
  </a>
  <a href="https://github.com/gongstudent/paseo-video/releases">
    <img src="https://img.shields.io/github/v/release/gongstudent/paseo-video?style=flat&logo=github" alt="最新版本">
  </a>
</p>

<p align="center">
  <strong><a href="https://github.com/gongstudent/paseo-video/releases">Windows 桌面版下载</a></strong><br>
  <code>Paseo-Setup-&lt;version&gt;-x64.exe</code> ·
  <code>Paseo-Setup-&lt;version&gt;-arm64.exe</code><br>
  免安装 ZIP：<code>Paseo-Setup-&lt;version&gt;-x64.zip</code> ·
  <code>Paseo-Setup-&lt;version&gt;-arm64.zip</code>
</p>

Paseo Video 是基于 Paseo 构建的、面向项目视频制作的环境。它在本地运行编码智能体，让 Bot 协调专业 worker 完成脚本、动态设计、TTS、渲染、帧检查和最终合成。

智能体和渲染文件都保留在你的机器上。桌面版会自动启动本地 daemon，移动端、Web 和 CLI 客户端可以连接到同一台主机。

## 功能

- **纵向 Bot 侧栏：** 按 `Bot -> Project -> Main Agent -> Subagent` 组织智能体。一个侧栏即可启动专用 Bot、切换项目并跟踪委派工作。
- **Bot Builder：** 锁定的 `bot-builder` 使用 `list_bots`、`create_bot`、`update_bot` 和 `delete_bot` 检查、创建、更新或删除自定义纵向 Bot。自定义 Bot 可以包含提供方、模型、工具组、内置技能、SOP、输入提示和说明。
- **协调者与 worker 规则：** 启用 `orchestration` 工具组的 Bot 可以通过 `create_agent`、`send_agent_prompt` 和 `subscribe_agent` 委派工作。worker 只处理分配的范围，不再创建嵌套子智能体，并在报告前完成验证。
- **Video Studio：** 内置 `video-studio` Bot 组合 `video-studio`、`huashu-art-motion` 和 `video-talkcraft` 三个工作手册。它可以直接制作场景，也可以把独立场景分派给 Studio worker。
- **Chromium 与 FFmpeg 管线：** `video_*` 工具可以检查 HTML 场景、提取关键帧、把 HTML 场景渲染为 MP4，并合成带有音频和字幕的片段。
- **Breezeblue TTS：** `video_tts_breezeblue` 生成带词级时间戳的旁白，`video_tts_list_voices` 查询可用声音和模型。可在 **Settings → Tools → Breezeblue TTS** 设置 API 密钥，也可使用 `BREEZE_API_KEY`。
- **内置视频播放器：** `builtin:video` 文件面板支持 `.mp4`、`.m4v`、`.webm`、`.mov`、`.mkv` 和 `.ogv`。Web 与 Electron 使用带原生控件的 HTML5 播放器；可解码的文件直接内嵌播放，不支持的编码会显示明确状态。聊天中的视频链接会打开同一面板。
- **并行工作区：** 在不同的 worktree 中运行智能体，在同一个应用中编辑文件、查看 diff、使用终端、浏览器面板和拉取请求。

内置播放器识别上述容器，具体 `.mov` 或 `.mkv` 能否播放仍取决于 Chromium 是否支持其中的编码。不支持的编码会显示提示，避免出现空白画面。

## 支持的提供方

这个分支提供三种编码智能体：

| 提供方      | 本地配置                                                                                                                                                                                                       |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code | 使用 Claude Code CLI 登录；需要时设置 `CLAUDE_CONFIG_DIR`。Paseo 会转发 `$CLAUDE_CONFIG_DIR/settings.json` 中 `env` 块的字符串值，包括 `ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN` 等 `ccswitch` 提供方配置。 |
| Codex       | 安装并登录 [Codex CLI](https://github.com/openai/codex)。                                                                                                                                                      |
| Antigravity | 安装 Antigravity CLI `agy` 并完成登录。Paseo 通过 `agy acp` 连接，要求 CLI `1.5.1` 或更高版本。                                                                                                                |

Paseo Video 不声明支持 OpenCode、Pi、GitHub Copilot、Muse Code 或其他上游 Paseo 提供方。

## 快速开始

### Windows 桌面版

1. 打开 [GitHub Releases](https://github.com/gongstudent/paseo-video/releases)。
2. Intel 或 AMD Windows 电脑下载 `Paseo-Setup-<version>-x64.exe`，Windows on Arm 下载 `Paseo-Setup-<version>-arm64.exe`。
3. 如不想安装，可下载对应的 `Paseo-Setup-<version>-x64.zip` 或 `Paseo-Setup-<version>-arm64.zip` 并解压。
4. 安装至少一种受支持的智能体 CLI 并登录，然后打开 Paseo Video，选择一个 Bot。

桌面版会自动启动本地 daemon。需要旁白时，在 **Settings → Tools → Breezeblue TTS** 添加语音密钥。视频工具会查找 Chrome、Chromium 或 Edge，也可使用 `PASEO_VIDEO_CHROMIUM`。FFmpeg 和 ffprobe 必须位于 `PATH`，或通过 `PASEO_FFMPEG` 和 `PASEO_FFPROBE` 设置。

要从手机连接桌面主机，打开 **Settings → 当前主机 → Pair Device** 并扫描二维码。

### 从源码运行

Paseo Video 需要 Node.js `22.16.0` 或更高版本。

```bash
npm ci
npm run dev
```

`npm run dev` 在 `127.0.0.1:6788` 启动本地 daemon，并把开发状态放在 `.dev/paseo-home`。在另一个终端运行：

```bash
npm run dev:app
```

开发 Electron 时，请在单独终端运行 `npm run dev:desktop`。

## CLI

仓库内 CLI 与开发服务脚本使用同一个开发主目录：

```bash
npm run cli -- ls
npm run cli -- run --provider claude "规划一个三段式产品视频"
npm run cli -- logs <agent-id>
```

运行 `npm run cli -- --help` 查看当前 checkout 中的命令和 daemon 选项。

## 内置 Bot

### Video Studio

当没有任何 Bot 配置时，`video-studio` 会作为可编辑 Bot 预置。它加载三个 Studio 工作手册，并且只启用 `video` 和 `orchestration` 工具组。Director 可以：

- 编写创意方案、脚本和镜头计划。
- 用 `video-studio` 处理场景导演和 QA，用 `huashu-art-motion` 制作动态画面，用 `video-talkcraft` 处理旁白和 Remotion。
- 通过 `studio_dispatch_work_order` 创建 worker，用 `subscribe_agent` 跟踪进度，要求返工，并仅在 `video_check_scene` 通过后接受场景。
- 用 `video_assemble` 合成场景和音频，再把成片交给播放器。

### Bot Builder

`bot-builder` 是用于设计可复用工作流 Bot 的锁定 Bot。它会在修改任何内容前查询现有 ID、提供方、模型和工具。Bot 管理工具组只对它开放，其他 Bot 无法编辑或删除它的锁定定义。

从一个反复出现的工作开始，而不是宽泛的角色。例如：“创建一个 Bot，对照镜头清单审查视频剪辑，标出节奏问题，并返回按优先级排列的 QA 报告。”

## Monorepo

- `packages/server`：daemon、智能体生命周期、Bot runtime、WebSocket API、MCP server 和视频工具
- `packages/app`：桌面、Web、iOS 和 Android 的 Expo 客户端
- `packages/cli`：用于 daemon 和智能体工作流的 `paseo` 命令
- `packages/desktop`：Electron 桌面外壳
- `packages/relay`：中继传输与加密
- `packages/protocol`：共享协议 schema
- `packages/client`：TypeScript 客户端与 SDK
- `packages/plugin`：插件 SDK 与 host
- `plugins/`：内置 Antigravity、Studio 和 worktree 插件

## 开发命令

```bash
npm run dev            # 启动当前 checkout 的开发 daemon
npm run dev:app        # 启动连接开发 daemon 的 Expo
npm run dev:desktop    # 启动 Electron 桌面开发
npm run build:server   # 构建 daemon 和 CLI 依赖
npm run typecheck      # 检查所有 workspace 的类型
npm run lint           # 运行仓库 lint
npm run format         # 使用 Biome 格式化
```

干净安装由 `npm ci` 根据 `package-lock.json` 完成。需要只更新该锁文件而不安装包时，使用 `npm install`。

## 许可证

Apache-2.0
