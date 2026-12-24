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

daemon 支持对运行时安全配置项（例如 `daemon.auth.password`、`daemon.tools` 和 `agents.metadataGeneration`）在线生效。大多数在线变更会保持现有连接不断开；设置、更换或移除 `daemon.auth.password` 后重载会断开其他活动远程会话，持有自己设备密钥的设备除外。完整列表见配置参考中的[可重载与需重启配置项](/docs/reference/configuration#reloadable-settings)。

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

| 路径                  | 用途                                                        |
| --------------------- | ----------------------------------------------------------- |
| `config.json`         | 持久化的 daemon 配置                                        |
| `paseo.db`            | 存放工作区、Agent 状态、访问账号和 MCP 令牌的 SQLite 数据库 |
| `daemon.log`          | daemon 运行时日志文件                                       |
| `daemon-keypair.json` | 用于中继加密的持久 X25519 密钥对（权限 `0600`）             |
| `hosts.json`          | 已保存的互联主机注册记录与凭据（权限 `0600`）               |
| `worktrees/`          | 由 Paseo 管理的 git worktree                                |

请将 `$PASEO_HOME` 视为敏感的本地状态，不要把私钥和凭据文件放进备份或排障包中。

Paseo 没有 `paseo daemon logs` 命令。请直接读取 `$PASEO_HOME/daemon.log`：

```bash
tail -f ~/.paseo/daemon.log
```
