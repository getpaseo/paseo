---
title: 连接
description: 通过 SSH、中继或 Tailscale 把 Paseo 客户端连接到你的 daemon。
nav: 连接
---

# 连接 {#connectivity}

你的 Paseo 应用连接的是运行在你电脑或服务器上的 daemon。Paseo 桌面端、CLI 和 Android 应用可以通过 SSH 隧道连接。移动客户端也可以通过 Paseo 中继连接，或者用 Tailscale 直接连接。

这里说的是客户端到 daemon 的传输。如果你要找的是由 GitHub、Slack 和 Discord 事件启动 Agent 的服务，那是 [Hub](/docs/hub)。

- [SSH](#ssh)
- [Paseo 中继](#paseo-relay)
- [Tailscale](#tailscale)

## SSH {#ssh}

SSH 传输连接到一个已有的 daemon。它不会在远程主机上安装、启动或配置 Paseo。Paseo 桌面端和 CLI 使用你本地的 OpenSSH 客户端；Android 应用自带 SSH 客户端，设置方法见[从 Android 应用连接](#from-the-android-app)。

连接之前：

1. 在远程主机上启动 Paseo daemon。
2. 确认 `ssh user@host` 可以通过密钥或 SSH agent 登录。Paseo 使用非交互式 SSH，并遵循你的 OpenSSH 配置。

CLI 接受 SSH URI 作为主机：

```bash
paseo --host ssh://user@host ls -a
```

daemon 应位于远程主机的 `127.0.0.1:6767`。SSH URL 中的端口是 SSH 服务器的端口：

```bash
paseo --host ssh://user@host:2222 ls -a
```

用 `daemonPort` 设置不同的远程 daemon 端口：

```bash
paseo --host 'ssh://user@host?daemonPort=7777' ls -a
```

用 `identityFile` 只使用一个密钥登录、不使用其他密钥。它是运行 `ssh` 的机器上的路径，必须是绝对路径或以 `~/` 开头。Paseo 会传入 `-o IdentitiesOnly=yes -i <file>`，因此不会提供 SSH agent 和 SSH 配置中的密钥。这样，只能连接 daemon 端口的受限密钥（例如[从 Android 应用连接](#from-the-android-app)中的 `authorized_keys` 行）不会与你平常的登录混用：

```bash
paseo --host 'ssh://user@host?identityFile=~/.ssh/paseo_ed25519' ls -a
```

要在 daemon 上保存这类主机，该 daemon 必须支持密钥文件；较旧的 daemon 会提示你更新。

请把 `--host` 放在命令之前。`paseo daemon status` 查看的是默认的本地 home；要查询远程 daemon，请使用 `paseo --host ssh://user@host daemon status`。`paseo --host ssh://user@host run --cwd /path/on/remote ...` 需要一个在远程主机上存在的工作目录。

在 Paseo 桌面端中，打开 **设置 → 添加主机 → 远程 SSH**，输入同样的 `ssh://` 目标地址；需要时带上 `:port`、`?daemonPort=` 或 `identityFile=`。

如果远程 daemon 设置了密码，请在 **守护进程密码** 中输入；它会随主机一起保存，并在每次连接时发送，与直连的密码一样。SSH 登录本身仍然基于密钥，Paseo 从不提示输入 SSH 密码。

### 从 Android 应用连接 {#from-the-android-app}

Android 应用使用它为本设备创建的密钥登录，并在第一次连接某台主机时请你核对该主机的密钥。

1. 在远程主机上启动 Paseo daemon。
2. 在 Paseo 中打开 **设置 → 添加主机 → 远程 SSH**。
3. 复制 **此设备的密钥**，把它添加到主机上该 SSH 用户的 `~/.ssh/authorized_keys`。
4. 输入带用户名的目标地址，例如 `ssh://user@host`。应用没有 OpenSSH 配置可以补全用户名。
5. 应用显示主机密钥指纹时，把它与主机自己的指纹比较，例如在主机上运行 `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` 的输出，然后选择 **信任并连接**。

已经能访问该主机的工具可以用二维码或链接代替这些步骤。扫描它，或在 **添加主机 → 粘贴配对链接** 中粘贴它，应用只询问一次就会连接。链接是 `https://app.paseo.sh/#ssh=` 加上以下内容经 URL 编码后的形式：

```text
ssh://user@host[:port]?daemonPort=<port>&hostKey=<host key>&password=<daemon password>&key=ssh-ed25519:<seed>
```

- `hostKey` 为必填：主机公钥，格式为 `type base64`，例如 `/etc/ssh/ssh_host_ed25519_key.pub` 的前两个字段。应用会直接信任它，不再询问。
- `password` 是 daemon 密码，可选。
- `key` 可选：仅用于此主机的登录密钥，即 Ed25519 私钥 32 字节种子的 base64url 编码（JWK 的 `d`）。把它的公钥添加到 `authorized_keys`，并限制为只能连接 daemon 的端口，这样该密钥不能做其他任何事：

  ```text
  restrict,port-forwarding,permitopen="127.0.0.1:6767",command="/bin/false" ssh-ed25519 AAAA… paseo-phone
  ```

- 每个值都要做 URL 编码：主机公钥中含有 `+` 和 `/`。

包含密码或密钥的链接就是该 daemon 的凭据。只在屏幕上显示它，不要保存或发送。

应用使用设备密钥或链接中的登录密钥登录。它不会询问 SSH 密码或一次性密码，也不支持 SSH agent 或跳板机。SSH 服务器必须允许 TCP 转发（`AllowTcpForwarding`，默认开启）。如果主机密钥发生变化，应用会拒绝连接，直到你重新添加该主机并替换受信任的密钥。iOS 应用暂不提供远程 SSH。

## Paseo 中继 {#paseo-relay}

中继无需 Tailscale、端口转发或网络配置即可工作。流量经过[端到端加密](/docs/security)。

在你启用之前，中继是关闭的。

### 在 Paseo 桌面端启用中继 {#enable-relay-from-paseo-desktop}

1. 打开 **设置 → 你的主机 → 设备 → 中继**。
2. 选择 **启用中继**。
3. 用手机上的 Paseo 扫描二维码，或者复制配对链接并粘贴到手机应用中。

### 在 CLI 中启用中继 {#enable-relay-from-the-cli}

运行：

```bash
paseo daemon pair
```

在提示时确认。Paseo 会打印二维码和配对链接。用手机上的 Paseo 扫描二维码，或在手机应用中选择 **粘贴配对链接**。

## Tailscale {#tailscale}

在 daemon 所在的机器和你的手机上安装 [Tailscale](https://tailscale.com/download)，并在两台设备上登录同一个 tailnet。

1. 在已连接到主机的设备上，打开 **设置 → 你的主机 → 设备**。你也可以在初始设置的手机步骤中操作。
2. 打开 **Tailscale** 并复制地址。
3. 在手机上的 Paseo 中，打开 **设置 → 添加主机 → 直接连接**。
4. 在 **Host** 中输入 IP，在 **端口** 中输入端口号。保持 **使用 SSL** 关闭，然后选择 **连接**。

如果你已通过中继配对此主机，Paseo 会将直连添加到同一主机。

## 故障排查 {#troubleshooting}

- **SSH 认证失败**：在终端中运行 `ssh user@host`，在那里修复密钥、agent、主机密钥或 `~/.ssh/config` 条目。Paseo 不会提示输入 SSH 密码。
- **SSH 能连上但 Paseo 被拒绝**：在远程主机上运行 `paseo daemon status`。SSH 传输不会启动 daemon。
- **SSH 能连上但 Paseo 报告 “Password required”**：远程 daemon 受密码保护。从主机中移除这个 SSH 连接并重新添加，这次在 **守护进程密码** 中输入 daemon 密码。
- **连接超时**：检查两台设备上的 Tailscale 是否都已连接，以及你使用的是否是 daemon 机器的 Tailscale IP。
- **连接被拒绝**：运行 `paseo daemon status`，确认 daemon 正在配置的 IP 和端口上运行。
- **配置修改没有生效**：运行 `paseo reload`。如果命令报告主监听地址发生变化，请重启。
