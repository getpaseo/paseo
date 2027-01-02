---
title: 远程访问
description: 通过 SSH、Paseo 中继或 Tailscale 把 Paseo 客户端连接到你的 daemon。
nav: 远程访问
---

# 远程访问 {#remote-access}

Paseo 客户端连接到运行在你电脑或服务器上的 daemon。Paseo 桌面端和 CLI 可以通过 SSH 隧道连接，移动端、桌面端和网页客户端则可以通过 Paseo 中继连接或通过 Tailscale 直接连接。

如需建立 daemon 到 daemon 的连接以跨主机运行 Agent，请使用[互联主机](/docs/server/connected-hosts)。如需由 GitHub、Slack 或 Discord 事件触发 Agent，请使用 [Hub](/docs/hub)。

| 传输方式                   | 适用场景                           | 是否需要开放端口 | 端到端加密                                        |
| -------------------------- | ---------------------------------- | ---------------- | ------------------------------------------------- |
| [SSH](#ssh)                | 桌面端和 CLI 连接 Linux/macOS 主机 | 仅 SSH 端口      | SSH 传输                                          |
| [Paseo 中继](#paseo-relay) | 手机和桌面端从任意网络访问         | 无需开放（出站） | [端到端加密中继](/docs/security/relay-encryption) |
| [Tailscale](#tailscale)    | 局域网或 tailnet 直连              | 仅 tailnet       | Tailscale WireGuard                               |

## SSH {#ssh}

SSH 传输通过你本地的 OpenSSH 客户端连接到已有的 daemon。它不会在远程主机上安装、启动或配置 Paseo。

连接之前：

1. 在远程主机上启动 Paseo daemon。
2. 确认 `ssh user@host` 可以通过 SSH 密钥或 SSH agent 登录。Paseo 使用非交互式 SSH，并遵循你的 OpenSSH 配置。

在 CLI 中向 `--host` 传入 `ssh://` URI：

```bash
paseo --host ssh://user@host ls -a
```

Paseo 默认连接远程主机上的 `127.0.0.1:6767`。SSH URL 中的端口是 SSH 服务器端口：

```bash
paseo --host ssh://user@host:2222 ls -a
```

使用 `daemonPort` 指定非默认的远程 daemon 端口：

```bash
paseo --host 'ssh://user@host?daemonPort=7777' ls -a
```

请把 `--host` 放在子命令之前。`paseo daemon status` 查看的是本地 home；要查询远程 daemon，请运行 `paseo --host ssh://user@host daemon status`。像 `paseo --host ssh://user@host run --cwd /path/on/remote ...` 这样的命令需要一个在远程主机上存在的工作目录。

在 Paseo 桌面端中，打开 **设置 → 添加主机 → 远程 SSH**，输入相同的 `ssh://` 目标地址；如果端口与默认值不同，请带上 `:port` 或 `?daemonPort=`。

如果远程 daemon 设置了密码，请在 **守护进程密码** 中输入。Paseo 会把它保存在主机配置中并在每次连接时发送，与直连 TCP 相同。SSH 认证仍然基于密钥，Paseo 从不提示输入 SSH 密码。

## Paseo 中继 {#paseo-relay}

Paseo 中继让手机和桌面端可以访问位于 NAT 或防火墙后面的 daemon，无需配置 VPN 或端口转发。daemon 通过[端到端加密中继](/docs/security/relay-encryption)发起出站连接，中继服务器无法读取或篡改流量。

新安装默认关闭中继，直到你显式启用它。

### 在 Paseo 桌面端启用中继 {#enable-relay-from-paseo-desktop}

1. 打开 **设置 → 你的主机 → 设备**。
2. 在 **连接方式** 下打开 **中继**。
3. 选择 **连接其他设备**。
4. 用手机上的 Paseo 扫描二维码，或者复制配对链接并粘贴到手机应用中。

关闭 **中继** 会断开使用它的设备。Paseo 会先列出这些设备并请你确认。

### 在 CLI 中启用中继 {#enable-relay-from-the-cli}

启用中继并打印配对二维码和链接：

```bash
paseo daemon pair --relay
```

启用中继后，随时可以再次运行 `paseo daemon pair` 打印二维码和配对链接。用手机上的 Paseo 扫描二维码，或在手机应用中选择 **粘贴配对链接**。

请像对待密钥一样保管配对链接和二维码。如果希望在持有配对链接之外要求额外认证，请配置 [daemon 密码](/docs/server/access-and-permissions#daemon-password)或启用[访问控制](/docs/server/access-and-permissions#access-control)。

### 使用自己的中继 {#use-your-own-relay}

如果你运行自己的 Paseo 中继，让 daemon 指向它：

```bash
paseo daemon config set daemon.relay.endpoint wss://relay.example.com
paseo daemon pair --relay
```

daemon 无需重启即可应用新地址，并断开通过旧中继连接的客户端。用旧地址配对的设备无法跟随 daemon 切换到新地址，请用新链接重新配对。中继必须在其主机根路径下的 `/ws` 提供服务；带有其他路径的地址会被拒绝。

`paseo daemon status` 会显示 daemon 是否已连接到中继，连接失败时显示错误原因。

如果想自己编辑 `config.json`，设置地址后运行 `paseo daemon reload`：

```json
{
  "daemon": {
    "relay": {
      "enabled": true,
      "endpoint": "relay.example.com:443"
    }
  }
}
```

对于通过环境变量配置的容器或服务，为 `paseo daemon run` 设置 `PASEO_RELAY_ENDPOINT=wss://relay.example.com`。来自环境变量的设置优先于 `config.json`，daemon 运行时 `paseo daemon config` 会拒绝修改它。

#### TLS {#tls}

`wss://` 或 `https://` 地址使用 TLS，`ws://` 或 `http://` 地址不使用。没有协议前缀时，443 端口使用 TLS，其他端口不使用；例外是其他端口上的公开地址会沿用 daemon 的 TLS 设置。

请使用 `wss://`，并配置你的设备信任的证书。`https://app.paseo.sh` 上的 Web 应用无法连接明文 `ws://` 中继，因此 `ws://` 仅用于测试。

`PASEO_RELAY_USE_TLS` 以及其次的 `config.json` 中的 `daemon.relay.useTls` 会覆盖地址所隐含的设置。如果 `PASEO_RELAY_ENDPOINT` 的 TLS 行为不符合预期，请检查它们。

#### 为其他设备设置不同的地址 {#a-different-address-for-other-devices}

在 Docker 或反向代理之后，daemon 和你的手机可能通过不同的地址访问同一个中继。把手机使用的地址设为公开地址：

```bash
paseo daemon config set daemon.relay.endpoint ws://relay:8787
paseo daemon config set daemon.relay.publicEndpoint wss://relay.example.com
```

对应的环境变量是 `PASEO_RELAY_PUBLIC_ENDPOINT`。配对链接携带公开地址。全部选项见 [`daemon.relay` 设置](/docs/reference/configuration)。

#### 改回官方托管的中继 {#return-to-the-hosted-relay}

```bash
paseo daemon config unset daemon.relay.endpoint
```

该命令同时移除公开地址和两项 TLS 设置，daemon 重新使用 `relay.paseo.sh:443`。请重新配对你的设备。

## Tailscale {#tailscale}

在 daemon 所在的机器和你的手机上安装 [Tailscale](https://tailscale.com/download)，并在两台设备上登录同一个 tailnet。

1. 在已连接到主机的设备上，打开 **设置 → 你的主机 → 设备**。
2. 打开 **Tailscale** 并复制地址。
3. 在手机上的 Paseo 中，打开 **设置 → 添加主机 → 直接连接**。
4. 在 **Host** 中输入 IP 地址，在 **端口** 中输入端口号。保持 **使用 SSL** 关闭，然后选择 **连接**。

如果该主机已通过中继配对，Paseo 会把 Tailscale 直连添加到同一主机配置中。

> **iOS 文件下载需要 HTTPS。** 关闭 **使用 SSL** 的 Tailscale 直连使用明文 `http://`，iOS 会因 App Transport Security 策略拦截此类文件下载并报 `NSURLErrorDomain Code=-1022`（Android 允许明文 HTTP）。要在 iOS 上下载文件，或在 tailnet 内通过 HTTPS 使用浏览器访问 Paseo，请让 daemon 继续监听 `127.0.0.1:6767`，通过 [Tailscale Serve](/docs/server/web-ui#tunnels) 提供代理，并在客户端使用 `*.ts.net` 主机名、端口 `443` 且开启 **使用 SSL** 进行连接。请同时从该主机配置中移除明文 HTTP 直连；否则 Paseo 会选择延迟更低的网络连接，可能继续走 `http://`。

如需在公网域名或通过其他反向代理以 HTTPS 暴露 Paseo，请配置[自托管 Web UI](/docs/server/web-ui)。

## 故障排查 {#troubleshooting}

- **SSH 认证失败**：在终端中运行 `ssh user@host`，在那里修复密钥、SSH agent、主机密钥或 `~/.ssh/config` 条目。Paseo 不会提示输入 SSH 密码。
- **SSH 能连上，但 Paseo 被拒绝**：在远程主机上运行 `paseo daemon status`。SSH 传输不会自动启动 daemon。
- **SSH 能连上，但 Paseo 报告 “Password required”**：远程 daemon 需要密码。从主机中移除该 SSH 连接，然后重新添加并在 **守护进程密码** 中输入密码。
- **连接超时**：确认两台设备上的 Tailscale 都已连接，且输入的是 daemon 机器的 Tailscale IP 地址。
- **连接被拒绝**：在主机上运行 `paseo daemon status`，确认 daemon 正在预期的 IP 地址和端口上监听。
- **配置修改没有生效**：运行 `paseo daemon reload`。如果命令报告某个修改需要重启（例如 `daemon.listen`），请运行 `paseo daemon restart`。
