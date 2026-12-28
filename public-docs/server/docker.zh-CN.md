---
title: Docker
description: 使用官方 Docker 镜像运行 Paseo daemon 和内置网页界面。
nav: Docker
---

# Docker {#docker}

官方 Paseo Docker 镜像运行 daemon，并在同一个 HTTP 源上提供内置的浏览器界面。它适用于服务器、开发机、NAS 设备和家庭实验室主机，适合不需要桌面应用的部署环境。

Docker 镜像跟随 Paseo 稳定版的发布节奏。`ghcr.io/getpaseo/paseo:latest` 指向最新的稳定版，而不是任意的 `main` 构建。

```bash
docker run -d --name paseo \
  -p 6767:6767 \
  -e PASEO_PASSWORD=change-me \
  -v "$PWD/paseo-home:/home/paseo" \
  -v "$PWD:/workspace" \
  ghcr.io/getpaseo/paseo:latest
```

然后打开：

```text
http://localhost:6767
```

如果设置了 `PASEO_PASSWORD`，在网页界面、移动应用或 CLI 中添加直连 daemon 时，请使用相同的密码。

## 镜像包含什么 {#what-the-image-includes}

官方镜像包含以下内容：

- 安装 Paseo daemon 和 CLI
- 通过 `PASEO_WEB_UI_ENABLED=true` 启用内置网页界面
- 在容器内监听 `0.0.0.0:6767`
- 把 daemon 状态保存在 `/home/paseo/.paseo` 下
- 以非 root 的 `paseo` 用户（uid/gid `1000:1000`）运行 daemon 和启动的 Agent

基础镜像不包含 Claude Code、Codex、OpenCode、GitHub Copilot、Pi 或 Muse Code 等 Agent CLI。请在子镜像中安装你需要使用的 Agent。

在宿主机上运行 CLI 命令时必须通过 TCP 显式指定容器，并在配置了密码时传入 `PASEO_PASSWORD`，例如 `PASEO_PASSWORD=change-me paseo --host 127.0.0.1:6767 project ls`。如果不指定端点，CLI 会查找本地 home 的 supervisor。容器的环境变量属于部署层面的覆盖，重启 worker 时会保留；完整替换 supervisor 由你的容器管理器负责。

## Docker Compose {#docker-compose}

```yaml
services:
  paseo:
    image: ghcr.io/getpaseo/paseo:latest
    container_name: paseo
    restart: unless-stopped
    ports:
      - "6767:6767"
    environment:
      PASEO_PASSWORD: "change-me"
      # PASEO_HOSTNAMES: "paseo.example.com,.lan"
    volumes:
      - ./paseo-home:/home/paseo
      - ./workspace:/workspace
```

启动服务：

```bash
docker compose up -d
```

## 安装 Agent CLI {#install-agent-clis}

为你想使用的 Provider 创建一个子镜像：

```Dockerfile
FROM ghcr.io/getpaseo/paseo:latest

USER root
RUN npm install -g @openai/codex @anthropic-ai/claude-code opencode-ai
```

构建镜像：

```bash
docker build -t paseo-with-agents .
```

然后在你的 Compose 文件中设置 `image: paseo-with-agents`。

保持子镜像的用户为 `root`。基础镜像的入口点只在首次运行配置挂载卷时使用 `root`，之后会以非 root 的 `paseo` 用户运行 daemon 和启动的 Agent。

你可以通过传入 Provider 环境变量（例如 `OPENAI_API_KEY` 或 `ANTHROPIC_API_KEY`）来认证 Agent，也可以在容器内运行各 Provider 的登录流程：

```bash
docker exec -it --user paseo paseo codex
docker exec -it --user paseo paseo claude
```

Agent 凭据会持久保存在 `/home/paseo` 中。

## 挂载卷 {#volumes}

大多数部署需要挂载两个路径：

| 挂载点        | 用途                                                                   |
| ------------- | ---------------------------------------------------------------------- |
| `/home/paseo` | `.paseo` 下的 Paseo 状态，以及 `.codex`、`.claude` 等 Agent 配置和凭据 |
| `/workspace`  | Paseo 和启动的 Agent 可以读写的代码仓库和文件                          |

在 Linux 上，内置的 `paseo` 用户使用 uid/gid `1000:1000`。请让挂载的目录对 `1000:1000` 可写，或者使用 Docker 的 `--user` 参数或 Compose 的 `user:` 选项以宿主机的 uid/gid 运行容器。

## 反向代理 {#reverse-proxy}

把普通 HTTP 流量和 WebSocket 升级请求转发到容器。

### Caddy {#caddy}

```caddy
paseo.example.com {
  reverse_proxy 127.0.0.1:6767
}
```

### Nginx {#nginx}

```nginx
server {
    listen 443 ssl;
    server_name paseo.example.com;

    ssl_certificate     /etc/letsencrypt/live/paseo.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/paseo.example.com/privkey.pem;

    client_max_body_size 100m;

    location / {
        proxy_pass http://127.0.0.1:6767;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_buffering off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
```

如果你通过 DNS 名称访问 Paseo，请把该主机名加入 `PASEO_HOSTNAMES`：

```yaml
environment:
  PASEO_HOSTNAMES: "paseo.example.com,.lan"
```

IP 地址和 `localhost` 默认是允许的。如果你的反向代理运行在另一个容器中而不是回环地址上，还需要设置 `PASEO_TRUSTED_PROXIES`，让 daemon 信任 `X-Forwarded-Proto`。详见[自托管 Web UI](/docs/server/web-ui#https-and-tls)。

## 安全 {#security}

对于任何发布的端口或可通过网络访问的部署，请设置 `PASEO_PASSWORD`。在 localhost 之外通过浏览器访问时，请在反向代理上终止 HTTPS。

静态网页界面文件无需 daemon 认证即可加载，以便渲染登录界面。配置密码后，daemon API 和 WebSocket 在返回任何数据或接受命令之前都要求验证密码。

容器本身是隔离边界。启动的 Agent 可以读写你挂载到 `/workspace` 的任何内容以及保存在 `/home/paseo` 中的任何凭据。请把这两个挂载限制在 Agent 应该访问的范围内。

完整的 daemon 信任模型见[安全概览](/docs/security)，密码和设备访问控制见[访问与权限](/docs/server/access-and-permissions)。

## 故障排查 {#troubleshooting}

- **界面能加载但无法连接**：如果设置了 `PASEO_PASSWORD`，请在添加直连时输入相同的密码。
- **403 Host not allowed**：把 `PASEO_HOSTNAMES` 设置为你使用的 DNS 名称。见 [DNS 重绑定防护](/docs/security#dns-rebinding-protection)。
- **Provider 不可用**：在子镜像中安装该 Agent CLI，或确保二进制文件在 `PATH` 中。
- **`/workspace` 中的权限错误**：让挂载的目录对 uid/gid `1000:1000` 可写，或以宿主机的 uid/gid 运行容器。
- **日志**：运行 `docker logs paseo`，或在容器内查看 `/home/paseo/.paseo/daemon.log`。
