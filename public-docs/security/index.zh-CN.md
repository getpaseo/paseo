---
title: 安全概览
description: Paseo 的信任边界、本地密钥保护、DNS 重绑定校验、Linux 桌面沙盒与凭据隔离。
nav: 安全概览
---

# 安全概览 {#security-overview}

Paseo 是本地优先的客户端-服务器系统。daemon 运行在你的机器上，在本地管理编程 Agent，不需要注册账号，也不收集任何遥测数据。你的代码始终留在你自己的电脑或服务器上。

远程会话由[中继加密](/docs/security/relay-encryption)保护，客户端准入由[访问与权限](/docs/server/access-and-permissions)控制。

## 信任边界 {#trust-boundary}

daemon 默认监听 `127.0.0.1:6767`，并以你的操作系统用户身份运行。未配置身份验证时，任何能访问该套接字的本地进程都可以控制 daemon。如果你将 daemon 暴露到 localhost 之外（例如绑定 `0.0.0.0`、发布 Docker 端口或置于反向代理后），请配置 [daemon 密码](/docs/server/access-and-permissions#daemon-password)或[访问控制](/docs/server/access-and-permissions#access-control)，并在直连前端终止 TLS。

本地 CLI 命令和 Paseo 桌面端通过独立的用户私有 IPC 套接字（`ownerEndpoint`）连接本地 daemon：Unix 下是位于 `0700` 用户目录中的 `0600` 套接字，Windows 下是仅限当前用户、`Administrators` 和 `SYSTEM` 访问的 128 位随机命名管道。能够访问 `ownerEndpoint` 的进程会以 owner 身份认证，无需输入 daemon 密码。请妥善保护 `$PASEO_HOME`，切勿转发该套接字。

### 直接连接 {#direct-connections}

关闭中继后，客户端可直接通过 localhost、局域网、Tailscale 或其他 VPN、SSH 隧道或 TLS 反向代理连接。直接 HTTP 与 WebSocket 连接本身不提供中继加密层，因此在不受信任的网络上请终止 TLS 或使用加密隧道，并在将 daemon 暴露到 localhost 之外前配置身份验证。直连、Tailscale、SSH 和反向代理的配置步骤见[远程访问](/docs/server/remote-access)。

### daemon 状态保护 {#daemon-state-protection}

已连接的客户端对 `$PASEO_HOME` 之外的普通文件拥有与 daemon 用户一致的文件系统访问能力。在 `$PASEO_HOME` 内部，daemon 文件 API 会在解析 `..` 路径段和符号链接（包括从工作区指向 `$PASEO_HOME` 的符号链接）之后执行两层保护：

- **对所有客户端（包括 owner）一律禁止**：拒绝任何对 `terminal-worker/`、`local-credential*`、`daemon-keypair.json*`、`client-keypair.json*`、`hub-relationship*`、`hub-credentials.json*` 和 `hosts.json*`（含原子写入临时文件）的读取、写入、目录列表、文件监听、下载和路径补全。
- **受限主体**：不同时拥有 `daemon.manage` 和 `access.manage` 的客户端，在 `$PASEO_HOME` 中仅能访问六个用户内容目录：`worktrees/`（或位于 `$PASEO_HOME` 内的 `worktrees.root`）、`uploads/`、`paseo-attachments/`、`desktop-attachments/`、`plans/` 和 `workspaces/`。owner 仍可读取 `config.json` 和 `daemon.log` 等非密钥文件。

该保护仅适用于客户端文件 API 请求。编程 Agent 和终端直接以 daemon 操作系统用户身份运行，除非通过独立的操作系统用户、容器或虚拟机隔离，否则仍可直接读取 `$PASEO_HOME`。

### 外部变更请求与 HTML 预览 {#external-change-requests-and-html-previews}

- **跨仓库变更请求**：当 Paseo 检出来自其他仓库的 PR 或 MR 时，会跳过 `paseo.json` 初始化命令、自动终端、命名脚本和清理脚本，直到你为该工作区显式执行初始化。
- **沙盒化 HTML 预览**：在文件面板中预览 `.html` 文件时，页面会在不透明源和严格的 Content Security Policy 下加载，阻止网络请求、Cookie、存储共享、弹窗和顶层导航。由于现代浏览器无法阻止沙盒文档导航自身，检查不受信任的 HTML 文件请切换到 **Source** 视图，该视图不执行任何代码。

## DNS 重绑定防护 {#dns-rebinding-protection}

CORS 决定哪些浏览器源可以读取响应，但无法阻止恶意网站将其域名解析到 `127.0.0.1`（DNS 重绑定）。

daemon 会根据白名单（`config.json` 中的 `daemon.hostnames`，或前台部署中的 `PASEO_HOSTNAMES`）校验每个 HTTP 请求和每个 WebSocket 升级请求的 `Host` 请求头。

- **默认值（`[]`）**：允许 `localhost`、`*.localhost` 以及任意字面 IPv4 或 IPv6 地址。
- **自定义域名**：添加精确主机名或以点号开头的条目（例如 `[".example.com"]`），在默认值之外允许 `example.com` 及其任意子域名。
- **无限制（`true`）**：完全关闭白名单（不推荐）。

`Host` 请求头不在白名单内的请求会收到 HTTP `403`（`403 Host not allowed`），WebSocket 升级同样会被以状态码 `403` 拒绝。

## Linux 桌面沙盒 {#linux-desktop-sandbox}

在 Linux 上，桌面启动脚本（`launcher.sh`）每次启动时都会按以下顺序检测 Chromium 沙盒可用性：

1. **用户命名空间**：非特权用户命名空间可用时，保持 Chromium 沙盒启用。
2. **SUID 沙盒辅助程序**：否则在存在由 `.deb` 或 `.rpm` 安装包配置的 root 所有 SUID `chrome-sandbox` 二进制时使用该辅助程序。
3. **`--no-sandbox` 回退**：两者均不可用时，以禁用 Chromium 沙盒的方式启动（常见于 AppImage 和解压后的 tar 包）。

如果你的环境需要 Chromium 进程隔离，请安装 `.deb` 或 `.rpm` 软件包。显式传入 `--no-sandbox` 会关闭沙盒。你可以在 **设置 → 关于 → App diagnostic** 查看当前沙盒状态与原因，或按[故障排查](/docs/troubleshooting)指南检查桌面日志。

## Agent 凭据 {#agent-credentials}

Paseo 在 daemon 用户上下文中封装本地 Agent [Provider](/docs/providers)（例如 Claude Code、Codex 和 OpenCode），但不接管它们的认证。

- Paseo 从不提取、存储或传输 Provider API 密钥或 OAuth 令牌。
- 每个 Provider 自行读取其凭据（例如 `~/.claude/`、`~/.codex/` 或 Provider 环境变量）。
- 启动的 Agent 会继承该操作系统用户的权限，能够读取该用户可访问的任意文件和环境变量。需要更严格的文件系统边界时，请使用独立的操作系统用户、Docker 容器或虚拟机。
- 对于 Git 托管平台，Paseo 仅与已知云端平台或相应 CLI 已完成认证的自托管端点通信。

## 移动推送通知 {#mobile-push-notifications}

移动推送通知会直接从你的 daemon 发送到 Expo (`exp.host`)，再由其通过 Apple APNs 或 Google FCM 转发。它们不经过端到端加密的[中继](/docs/security/relay-encryption)。

默认情况下，推送负载包含简短预览，例如权限工具详情、终端名称与路径、插件通知文本，以及（在启用时）助手消息片段。桌面端和网页端通知则保留在端到端加密的 WebSocket 上本地送达，F-Droid 构建版本不包含推送服务。

要为**所有设备**隐藏通知预览，防止预览文本和路径被发送到推送服务，请在主机上运行 `paseo daemon config set daemon.notifications.forceHidePreviews true`。此设置也适用于旧版应用。将配置值改为 `false` 后，daemon 会恢复使用每台设备原先的偏好设置。

如果只需在**一台设备**上隐藏预览，请在移动端开启 **设置 → 通知 → 隐藏通知预览**。如果连接的 daemon 版本过旧，无法应用设备的设置，应用会显示警告。

这两种方式都会让 daemon 在发送推送前移除预览和路径。Expo 仍会收到设备 token、通用提醒和路由标识符。插件通知还会包含 `pluginId` 和 `open` 指定的目标标识符。

## Docker 与 Hub {#docker-and-hub}

### Docker 隔离边界 {#docker-isolation-boundary}

官方 [Docker](/docs/server/docker) 镜像以非 root 的 `paseo` 用户（uid/gid `1000:1000`）运行 daemon 和启动的 Agent。容器本身构成隔离边界：Agent 可以访问挂载到 `/workspace` 的所有仓库，以及 `/home/paseo` 中的所有凭据和配置文件，因此在将容器端口暴露到 localhost 之外前请配置身份验证和 TLS。

### Hub 凭据边界 {#hub-credential-boundary}

Paseo Hub 将 CLI 登录与 daemon 注册拆分为 `$PASEO_HOME` 下的两个独立身份：

- **CLI 登录（`hub-credentials.json`）**：由 `paseo hub login [origin]` 创建的组织级 Bearer 凭据，严格绑定到该 HTTPS 地址（仅回环地址允许明文 HTTP）。
- **daemon 注册（`hub-relationship.json`）**：在 `paseo hub connect [origin]` 期间用短期一次性注册令牌换取的独立长期关系凭据。

退出 CLI 登录不会悄悄移除 daemon 注册，除非你显式传入 `--disconnect-daemon`。注册 daemon 也不会自动授予执行权限：`hub.execute` 需要主动开启，且随时可以在本机通过 `paseo hub permissions revoke hub.execute` 撤销。GitHub、Slack 和 Discord 集成令牌始终保存在 Hub 端，永远不会复制到 daemon。[Hub 安全](/docs/hub/security)涵盖了不受信任的触发器输入、白名单和 Provider 原生沙盒控制。

## 报告安全漏洞 {#reporting-vulnerabilities}

如果你发现 Paseo 的安全漏洞，请发送邮件至 `hello@moboudra.com` 私下报告，不要创建公开的 GitHub Issue。
