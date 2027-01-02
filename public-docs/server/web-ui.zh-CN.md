---
title: 自托管 Web UI
description: 从你自己的 daemon 提供 Paseo 网页应用，并通过局域网、VPN、反向代理或隧道访问它。
nav: 自托管 Web UI
---

# 自托管 Web UI {#self-hosted-web-ui}

Paseo daemon 可以从用于 API 的同一地址提供浏览器网页应用。你不需要使用托管在 [app.paseo.sh](https://app.paseo.sh) 的应用。让浏览器指向你的 daemon，即可在你掌控的基础设施上获得完整的界面并连接到你的 Agent。

网页应用随 daemon 软件包一起发布，因此提供的界面版本始终与 daemon 一致，不需要单独构建，也不会出现版本偏差。

## 启用 Web UI {#enable-the-web-ui}

内置 Web UI 默认关闭。在 `config.json` 中启用它，如果 daemon 已在运行则重启它（若未运行则启动）：

```bash
paseo daemon config set features.webUi.enabled true
paseo daemon restart   # 如果 daemon 未运行，则执行 `paseo daemon start`
```

对于由 systemd 或容器管理器托管的前台部署，向 `paseo daemon run` 传入 `PASEO_WEB_UI_ENABLED=true`：

```bash
PASEO_WEB_UI_ENABLED=true paseo daemon run
```

你也可以直接在 `$PASEO_HOME/config.json` 中设置：

```json
{
  "features": {
    "webUi": {
      "enabled": true
    }
  }
}
```

然后在浏览器中打开 daemon 地址：

```text
http://localhost:6767/
```

## 连接的工作方式 {#how-the-connection-works}

daemon 在与其 API（`/api/*`）、MCP 端点（`/mcp/*`）和 WebSocket 升级（`/ws`）相同的 HTTP 源上提供 Web UI。打开页面时，应用会自动连接回该源，你可以立即查看自己的 Agent，无需手动添加主机。

要在同一浏览器会话中访问另一台 daemon，照常在应用中将该 daemon 添加为主机即可。

## 部署拓扑 {#topologies}

按暴露程度从低到高，有三种常见方式运行自托管界面：

- **同一台机器**：daemon 和浏览器运行在同一主机上。打开 `http://localhost:6767/`，无需额外配置。
- **私有网络（局域网或 VPN）**：从受信任局域网或 [Tailscale](https://tailscale.com) tailnet 中的其他设备访问 daemon。Tailscale 明文 HTTP 直连配置见[远程访问](/docs/server/remote-access#tailscale)；如需让 daemon 保持在 localhost 并通过 HTTPS 访问（在 iOS 上下载文件时推荐），请使用下方的 [Tailscale Serve](#tunnels)。
- **公开的反向代理或隧道**：在域名上通过 HTTPS 提供界面，在反向代理或隧道处终止 TLS，同时保持 daemon 绑定在 localhost 上。

在 daemon 前面加代理之前，先确认本地直连正常工作，这样可以将 daemon 问题与代理配置问题区分开。

## 在 localhost 之外暴露 {#exposing-beyond-localhost}

daemon 默认监听 `127.0.0.1:6767`，仅可从本机访问。要从其他设备直接连接，请绑定到网络接口：

```bash
paseo daemon config set daemon.listen 0.0.0.0:6767
paseo daemon restart
```

> **任何能访问该监听地址的人都可以控制你的 Agent**。在绑定到 localhost 之外之前，请设置 daemon 密码并检查主机白名单。使用 [Paseo 中继](/docs/server/remote-access#paseo-relay)或让 daemon 保持在 localhost 并置于代理之后，可以避免直接暴露。

直接暴露 daemon 之前，请配置两项控制：

1. **设置 daemon 密码**，只让获得授权的客户端连接：

   ```bash
   paseo daemon set-password
   ```

   密码行为与速率限制见[访问与权限](/docs/server/access-and-permissions#daemon-password)。密码验证控制访问但不加密流量，因此在不受信任的网络上请在 daemon 前面终止 TLS。

2. **允许你的主机名**，让 DNS 重绑定防护接受发往你域名的请求：

   ```bash
   paseo daemon config set daemon.hostnames '[".example.com"]'
   paseo daemon restart
   ```

   白名单规则见 [DNS 重绑定防护](/docs/security#dns-rebinding-protection)。

> **静态界面在身份验证之前加载，这是有意设计的**。静态资源无需 daemon 密码即可返回，以便渲染登录界面。API 和 WebSocket 在返回 Agent 数据或执行命令之前仍然要求身份验证。

## 反向代理 {#reverse-proxy}

要在自定义域名上通过 HTTPS 提供 Web UI，请在反向代理处终止 TLS，并将流量转发到 `127.0.0.1:6767` 上的 daemon。

反向代理必须满足以下条件：

- **转发 WebSocket 升级**：应用通过 `/ws` 流式传输 Agent 活动。不支持升级时，页面会加载但无法连接。
- **关闭响应缓冲**：终端和 Agent 流是长连接，开启缓冲会让输出看起来卡住。
- **配置较长的读写超时**：WebSocket 连接在整个会话期间保持打开。
- **允许较大的请求体**：提示词和文件上传可能超过代理较小的默认限制。
- **保留 `Host` 并传递 `X-Forwarded-Proto`**：daemon 依据这些请求头告知浏览器应使用哪个源与协议（`wss://` 或 `ws://`）回连。

### Nginx {#nginx}

```nginx
map $http_upgrade $connection_upgrade {
  default upgrade;
  ''      close;
}

server {
  listen 443 ssl;
  server_name paseo.example.com;

  ssl_certificate     /etc/letsencrypt/live/paseo.example.com/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/paseo.example.com/privkey.pem;

  client_max_body_size 100m;

  location / {
    proxy_pass http://127.0.0.1:6767;
    proxy_http_version 1.1;

    # WebSocket upgrade
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;

    # Preserve origin (including non-default ports) and scheme so the UI connects back over wss://
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;

    # Long-lived, unbuffered streams
    proxy_buffering off;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
  }
}
```

### Caddy {#caddy}

Caddy 会自动处理 TLS 证书、WebSocket 升级、请求头转发和无缓冲流式传输：

```caddy
paseo.example.com {
  reverse_proxy 127.0.0.1:6767
}
```

## HTTPS 与 TLS {#https-and-tls}

在反向代理或隧道处终止 TLS，并以普通 HTTP 转发到 `127.0.0.1:6767`。当代理传递 `X-Forwarded-Proto: https` 时，网页应用会自动通过 `wss://` 回连。

daemon 默认信任来自回环地址代理的 `X-Forwarded-*` 请求头。如果你的代理从非回环地址访问 daemon（例如另一个 Docker 容器、局域网主机或负载均衡器），请在 `config.json` 中列出受信任的代理范围：

```json
{
  "daemon": {
    "trustedProxies": ["loopback", "172.16.0.0/12"]
  }
}
```

在前台部署中，`PASEO_TRUSTED_PROXIES` 接受相同的逗号分隔值：

```bash
PASEO_TRUSTED_PROXIES=loopback,172.16.0.0/12 PASEO_WEB_UI_ENABLED=true paseo daemon run
```

只有当最后一层受信任的代理会覆盖客户端提供的 `X-Forwarded-*` 请求头时，才将 `trustedProxies` 设为 `true`。否则客户端可以伪造转发请求头。

如果界面通过 HTTPS 加载，但浏览器的 WebSocket 连接因 `ws://` 混合内容被拦截，说明代理没有发送 `X-Forwarded-Proto: https`，或者 daemon 不信任该代理的 IP 地址。

## 隧道 {#tunnels}

使用隧道可以获得转发到本地 daemon 的 HTTPS URL，无需管理反向代理或开放入站端口。

- **Tailscale Serve** 让 daemon 保持监听 `127.0.0.1:6767`，将访问限制在你的 tailnet 内，并自动管理 TLS：

  ```bash
  tailscale serve --bg http://127.0.0.1:6767
  ```

  请在 `daemon.hostnames`（或 `PASEO_HOSTNAMES`）中允许你的 MagicDNS 主机名（或 `.ts.net`），以免 daemon 返回 `403` 拒绝请求——见 [DNS 重绑定防护](/docs/security#dns-rebinding-protection)。然后访问 `https://<your-machine>.<tailnet>.ts.net/`。只有你 tailnet 中的设备可以连接，移动端和桌面端也可以通过同一主机名、端口 `443` 并开启 **使用 SSL** 进行连接。

- **Cloudflare Tunnel** 通过支持 TLS 和 WebSocket 的公开主机名暴露界面：

  ```bash
  cloudflared tunnel --url http://localhost:6767
  ```

  Cloudflare 会终止 TLS 并转发 `X-Forwarded-Proto: https`。由于隧道 URL 公开可访问，启动前请先设置 daemon 密码。

## 安全 {#security}

自托管 Web UI 时，由你控制网络暴露与身份验证：

- **在将 daemon 暴露到 localhost 之外之前设置 daemon 密码**。见[访问与权限](/docs/server/access-and-permissions#daemon-password)。
- **在任何不受信任的网络上使用 HTTPS**。密码验证限制访问，但不加密流量。
- **尽可能让 daemon 绑定在 `127.0.0.1:6767`**，只暴露反向代理或隧道。
- **为指向 daemon 的每个自定义域名配置 `daemon.hostnames`**。

完整威胁模型见[安全概览](/docs/security)和[中继加密](/docs/security/relay-encryption)。

## 故障排查 {#troubleshooting}

- **`/` 显示空白页或 404**：Web UI 未启用。将 `features.webUi.enabled` 设为 `true`（或以 `PASEO_WEB_UI_ENABLED=true` 运行），重启 daemon，并用 `paseo daemon status` 确认。
- **页面加载了但一直连不上**：代理未转发 WebSocket 升级或剥离了 `Host` 请求头。检查代理配置中的 `Upgrade` 和 `Connection` 请求头。
- **连上后输出卡住**：开启了响应缓冲或读取超时太短。关闭代理缓冲并调高超时时间。
- **HTTPS 下出现 “Mixed content” 或 WebSocket 被拦截**：应用回退到了 `ws://`。请转发 `X-Forwarded-Proto: https`；如果代理不在回环地址上，还需配置 `daemon.trustedProxies`。
- **`403 Host not allowed`**：将你的域名加入 `daemon.hostnames` 或 `PASEO_HOSTNAMES`。见 [DNS 重绑定防护](/docs/security#dns-rebinding-protection)。
- **较大的提示词或上传失败**：提高代理的请求体大小限制（Nginx 中的 `client_max_body_size`）。

## 另请参阅 {#see-also}

- [Docker](/docs/server/docker)：默认启用内置 Web UI 的官方容器镜像。
- [访问与权限](/docs/server/access-and-permissions)：daemon 密码、访问控制和设备邀请。
- [配置](/docs/configuration)：`config.json` 配置项和环境变量。
- [CLI 参考](/docs/reference/cli)：完整的 `paseo daemon` 命令。
- [社区项目](/docs/community)：社区构建的自托管工具。
