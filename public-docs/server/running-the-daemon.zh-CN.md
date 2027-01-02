---
title: 运行 daemon
description: 在工作站或服务器上启动、停止、重载并托管 Paseo daemon。
nav: 运行 daemon
---

# 运行 daemon {#running-the-daemon}

Paseo daemon 运行在存放你的代码仓库和编程 Agent 的机器上。客户端可以通过 Paseo 桌面端、移动应用、浏览器界面或 CLI 连接到它。

在个人电脑上，使用托管后台模式启动 daemon，由 `config.json` 控制配置。在由 systemd 或 [Docker](/docs/server/docker) 管理的服务器、虚拟机或容器中，使用前台模式运行，由进程管理器接管进程生命周期和环境变量。

## 后台模式与前台模式 {#background-mode-and-foreground-mode}

Paseo 提供两条启动命令，两者在进程归属以及环境变量生效方式上不同。

| 模式 | 命令                           | 进程模型             | daemon `PASEO_*` 环境变量覆盖   |
| ---- | ------------------------------ | -------------------- | ------------------------------- |
| 后台 | `paseo daemon start` (`start`) | 托管后台 supervisor  | 会被剥离，以 `config.json` 为准 |
| 前台 | `paseo daemon run`             | 附着于调用方进程管理 | 作为部署覆盖项生效              |

### 托管后台模式 {#managed-background-mode}

在工作站和由 Paseo 自行管理后台进程的长期运行主机上，使用 `paseo daemon start`（简写为 `paseo start`）：

```bash
paseo daemon start
```

后台模式会从启动环境中剥离继承的 `PASEO_*` daemon 配置覆盖项，使 `config.json` 保持唯一事实来源。请通过 `paseo daemon config set` 或编辑 `$PASEO_HOME/config.json` 更新 [daemon 配置](/docs/configuration)。

### 前台部署模式 {#foreground-deployment-mode}

当由 systemd、Docker 或其他进程管理器托管 daemon 时，使用 `paseo daemon run`：

```bash
PASEO_LISTEN=0.0.0.0:6767 \
PASEO_PASSWORD=change-me \
PASEO_WEB_UI_ENABLED=true \
paseo daemon run
```

前台模式会在 supervisor 生命周期内保留部署环境变量，包括 `PASEO_LISTEN`、`PORT`、`PASEO_PASSWORD`、`PASEO_RELAY_ENABLED`、`PASEO_WEB_UI_ENABLED`、`PASEO_HOSTNAMES` 和 `PASEO_TRUSTED_PROXIES`。重启 worker 会保留这些启动覆盖项。要修改某个覆盖项，请更新进程管理器的环境变量并重启服务。

## 管理 daemon 生命周期 {#managing-the-daemon-lifecycle}

使用 [`paseo daemon`](/docs/reference/cli#paseo-daemon) 命令查看状态、停止、重启和重载 daemon。

### 查看状态 {#check-status}

查看正在运行的 daemon、其 PID、监听地址和 Provider 状态：

```bash
paseo daemon status
```

要通过 SSH 或 TCP 查看远程 daemon，请把 `--host` 放在子命令之前：

```bash
paseo --host ssh://user@server daemon status
```

### 停止 daemon {#stop-the-daemon}

平滑停止正在运行的 daemon：

```bash
paseo daemon stop
```

可用参数：

- `--keep-terminals`：保留工作区终端继续运行，下次为同一 home 启动 daemon 时会重新接管它们。
- `--force`：在平滑关闭失败时强制结束本地 daemon 进程。要求目标为本地 home，且不能与 `--keep-terminals` 同时使用。
- `--timeout <seconds>`：平滑退出超时时间（默认 `15`）。

### 重启 daemon {#restart-the-daemon}

重启 daemon worker，同时保留其 supervisor 进程和启动环境：

```bash
paseo daemon restart
```

运行中的终端默认会在重启后保留。传入 `--kill-terminals` 可以在重启时关闭所有终端：

```bash
paseo daemon restart --kill-terminals
```

### 不重启重载配置 {#reload-configuration-without-restarting}

在不重启 daemon 或中断 Agent 会话的情况下应用 `config.json` 的变更：

```bash
paseo daemon reload
```

daemon 支持对运行时安全配置项（例如 `daemon.auth.password`、`daemon.tools` 和 `agents.metadataGeneration`）在线生效。大多数在线变更会保持现有连接不断开；设置、更换或移除 `daemon.auth.password` 后重载会断开其他活动远程会话，有已保存登录的设备除外。完整列表见配置参考中的[可重载与需重启配置项](/docs/reference/configuration#reloadable-settings)。

如果某个已修改的配置项需要重启（例如 `daemon.listen`），或受 `paseo daemon run` 的启动环境变量覆盖控制，该命令会列出受影响的路径并打印重启命令。

## 在 systemd 下运行 {#running-under-systemd}

在 Linux 服务器上，请通过 `paseo daemon run` 在 systemd 下运行 Paseo，由 systemd 处理重启与日志：

```ini
[Unit]
Description=Paseo Daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=dev
WorkingDirectory=/home/dev
Environment=PASEO_HOME=/home/dev/.paseo
Environment=PASEO_LISTEN=127.0.0.1:6767
ExecStart=/usr/local/bin/paseo daemon run
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
```

启用并启动服务：

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now paseo
```

除非需要直接网络访问，否则请让 `PASEO_LISTEN` 保持在 `127.0.0.1:6767`。如果绑定到 localhost 之外，请使用 [daemon 密码](/docs/server/access-and-permissions#daemon-password)或基于设备的[访问与权限](/docs/server/access-and-permissions)保护 daemon，并通过 SSH、Tailscale 或 Paseo 中继配置[远程访问](/docs/server/remote-access)。

## 状态目录与日志 {#state-directory-and-logs}

daemon 默认将所有状态保存在 `~/.paseo`。通过 `PASEO_HOME` 或 `--home <path>` 可以覆盖该目录，从而在同一台机器上运行多个相互隔离的 daemon。

| 路径                          | 用途                                                                                                   |
| ----------------------------- | ------------------------------------------------------------------------------------------------------ |
| `config.json`                 | 持久化的 daemon 配置                                                                                   |
| `paseo.db`                    | 存放工作区、Agent、时间线、访问账号、设备凭据、已保存的互联主机、MCP 令牌及已保存密钥的 SQLite 数据库  |
| `server-id`                   | 供已配对客户端和中继路由使用的稳定 daemon 标识（`srv_...`）                                            |
| `daemon-keypair.json`         | 用于中继加密的持久 X25519 密钥对（权限 `0600`）                                                        |
| `daemon-signing-keypair.json` | 向其他 Paseo 主机证明 daemon 身份的持久 Ed25519 密钥对（权限 `0600`）                                  |
| `hosts.json`                  | 0.24 之前版本保存的互联主机与凭据。daemon 会将其一次性导入 `paseo.db`，并保留原文件不变（权限 `0600`） |
| `hub-relationship.json`       | 连接到 Paseo Hub 时的注册信息与凭据（权限 `0600`）                                                     |
| `providers/`                  | 托管的 Provider 目录，例如独立的 Claude Code 或 Codex 配置目录（权限 `0700`）                          |
| `projects/`                   | 已注册的项目定义与工作区标签                                                                           |
| `schedules/`                  | 已保存的 daemon 定时任务                                                                               |
| `plugin-settings/`            | 插件设置文件                                                                                           |
| `plugin-data/`                | 插件状态与数据目录                                                                                     |
| `worktrees/`                  | 由 Paseo 管理的 git worktree                                                                           |
| `daemon.log`                  | daemon 运行时日志文件                                                                                  |

客户端回读的用户内容（例如 `uploads/`、`plans/` 和无项目托管的 `workspaces/`）同样存放在 `$PASEO_HOME` 下。

请将 `$PASEO_HOME` 视为敏感的本地状态，不要把私钥和凭据文件放进备份或排障包中。

Paseo 没有 `paseo daemon logs` 命令。请直接读取 `$PASEO_HOME/daemon.log`：

```bash
tail -f ~/.paseo/daemon.log
```

## 将 daemon 迁移到新机器 {#moving-the-daemon-to-a-new-machine}

将旧机器上的 `$PASEO_HOME`（默认 `~/.paseo`）复制到新机器（例如 Mac Mini 或家庭服务器），即可迁移 daemon 配置、Agent 历史、已配对设备和托管 Provider 目录。

### 哪些数据会迁移，哪些需要重新配置 {#what-transfers-and-what-needs-setup}

- **随 `$PASEO_HOME` 迁移的数据**：`config.json`、`paseo.db`（工作区、Agent 时间线、访问账号、已保存的设备登录、互联主机、MCP 令牌及设置中保存的 Provider 密钥）、`projects/`、`schedules/`、`plugin-settings/`、`plugin-data/`、`uploads/`、`plans/`、`workspaces/`、`hosts.json`（如存在）和 `providers/`。
- **daemon 身份（`server-id`、`daemon-keypair.json`、`daemon-signing-keypair.json`、`hub-relationship.json`）**：复制这些文件可以保留原主机身份，已通过中继配对的设备和 Paseo Hub 无需重新配对即可重连。不要在两台机器上同时运行同一身份，因为新的中继连接会顶掉旧连接。如需把两台机器作为独立主机同时保留，请在启动新机器前删除新机器上的 `server-id`、`daemon-keypair.json`、`daemon-signing-keypair.json` 和 `hub-relationship.json`，禁用或移除 `schedules/` 下不希望重复执行的定时任务，再将其作为新主机配对。
- **仓库路径与 git worktree**：`projects/projects.json`、`paseo.db` 和 `worktrees/`（或自定义的 `worktrees.root`）记录的都是本地绝对路径。链接 worktree 在 `<repo>/.git/worktrees/<name>` 与 worktree 检出目录之间双向引用，因此重新 `git clone`，或用户名、`$PASEO_HOME` 路径发生变化，都会让原有链接失效。要保留现有 worktree，请保持源仓库绝对路径完全一致（连同 `.git` 目录一起复制），并保持 worktree 根目录路径（`$PASEO_HOME/worktrees/` 或 `worktrees.root`）一致。如果选择重新克隆或更改路径，请先提交并推送每个分支，并备份所有 stash、游离 HEAD 提交以及未提交和未跟踪的文件，复制时跳过 `worktrees/`，再在新机器上重新创建 worktree。
- **Provider CLI、会话文件与 `$PASEO_HOME` 之外的凭据**：请在新机器上安装所需的编程 Agent CLI 和 `gh`。存放在 `$PASEO_HOME` 之外的凭据和会话数据不会一起迁移，包括 `~/.claude`、`~/.codex`、SSH 密钥、`gh` 认证以及 macOS 钥匙串登录项。复制 `paseo.db` 会保留可读的 Paseo 对话历史，但继续已有 Claude 或 Codex 对话还需要它们在 `~/.claude`、`~/.codex` 或自定义配置目录中的 CLI 会话文件（`$PASEO_HOME/providers/` 下的托管目录会随 `$PASEO_HOME` 一起迁移）。在 macOS 上，Claude Code 的 OAuth 登录保存在钥匙串中（包括托管 Claude 目录的登录），迁移后需要重新登录。如果主目录路径发生变化，请替换 `$PASEO_HOME/providers/<id>/` 下失效的 **Share instructions and skills** 符号链接，使其指向新的 `~/.claude` 或 `~/.codex` 路径。托管 Codex 目录默认把登录保存在 `~/.paseo/providers/<id>/` 下的 `auth.json` 中，在 Paseo 设置中填写的 API key 保存在 `paseo.db` 中。
- **直连网络地址**：通过中继配对的设备会自动跟随迁移后的 `server-id`。通过直接 TCP、SSH 或 Tailscale 连接的客户端需要更新为新机器地址。
- **无需复制的临时文件**：请跳过 `paseo.pid`、`run/`、`cache/`、`runtime/`、`terminal-worker/` 和 `daemon.log`。

### 迁移步骤 {#migration-steps}

复制 `$PASEO_HOME` 前务必先停止旧机器上的 daemon。`paseo.db` 使用 SQLite WAL 模式，停止 daemon 可确保待写日志刷盘并避免数据库损坏。如果旧 daemon 使用了非默认的 `--home` 或 `PASEO_HOME`，请在下方所有 CLI 命令中指定相同的路径。

1. 如果计划在新机器上重新克隆仓库或使用不同的路径，请先将 `$PASEO_HOME/worktrees/`（或 `worktrees.root`）中的每个分支提交并推送，并备份所有 stash、游离 HEAD 提交以及未提交和未跟踪的文件，在退役旧机器前先在新机器上确认这些更改完整可用。
2. 停止旧机器上的 Paseo（运行 `paseo daemon stop`，或停止相关进程管理器）。如果使用 Paseo 桌面应用，请先在 **设置** 中关闭 **退出后保持守护进程运行** 再退出，并在复制前确认 daemon 已停止（例如 `paseo.pid` 已消失或不再有 Paseo daemon 进程运行）。
3. 在新机器上安装 Paseo（桌面应用或 `@getpaseo/cli`）与所需的编程 Agent CLI。如需保留现有 worktree，请将完整仓库（含 `.git` 目录）复制到相同的绝对路径，并保持 `$PASEO_HOME` 或 `worktrees.root` 路径不变；否则重新克隆仓库。
4. 通过私有通道（例如基于 SSH 的 `rsync`）将 `$PASEO_HOME` 复制到新机器，保留文件权限（密钥和凭据文件为 `0600`），并跳过 `paseo.pid`、`run/`、`cache/`、`runtime/`、`terminal-worker/` 和 `daemon.log`。除非已将包含 `.git` 的完整源仓库复制到相同路径且 worktree 路径未变，否则也应跳过 `worktrees/`。
5. 在新机器上启动 Paseo：启动 Paseo 桌面应用并在 **设置** 中确认主机状态，或运行 `paseo daemon start` 并用 `paseo daemon status` 检查状态；如果使用 `paseo daemon run`，请同时重建进程管理器配置及 `PASEO_*` 启动环境变量。
6. 保持旧机器上的 daemon 处于停止状态，避免两台机器共用同一个中继身份。
7. 为凭据位于 `$PASEO_HOME` 之外的 CLI 重新登录（例如 `claude auth login`、`gh auth login`，或在 **设置 → 你的主机 → 提供商** 中运行托管 Claude Code 实例的 **在终端中登录** 命令）；如果路径有变化请重新添加项目，并更新客户端上的直接 TCP、SSH 或 Tailscale 主机地址。
