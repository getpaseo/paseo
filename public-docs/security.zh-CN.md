---
title: 安全
description: "Paseo 的安全模型：架构概览、连接方式、中继加密和最佳实践。"
nav: 安全
---

# 安全 {#security}

Paseo 采用客户端-服务器架构，与 Docker 类似。daemon 运行在你的机器上，管理你的编程 Agent。客户端（移动应用、CLI 或 Web 界面）连接到 daemon，用来监控和控制这些 Agent。

你的代码留在你的机器上。Paseo 不收集任何遥测数据，不需要账号，并直接连接到你的开发环境。

## 架构 {#architecture}

Paseo daemon 可以运行在任何你想运行 Agent 的地方：你的笔记本电脑、Mac Mini、VPS 或 Docker 容器。daemon 监听连接并管理 Agent 的生命周期。

客户端通过 WebSocket 连接到 daemon。建立这个连接有两种方式：

- **中继连接（推荐）**：daemon 主动向我们的中继服务器发起出站连接，客户端在那里与它会合。无需开放端口。
- **直接连接**：daemon 监听一个网络地址，客户端直接连接。

## 中继连接（推荐） {#relay-connections-recommended}

中继是从手机连接最简单的方式。它不需要设置 VPN、端口转发或防火墙。daemon 可以保持绑定在 localhost 或套接字文件上，它向中继发起*出站*连接，你的手机在那里与它会合。官方中继服务器是开源的 Elixir 服务 [getpaseo/paseo-relay](https://github.com/getpaseo/paseo-relay)。

新安装默认关闭中继。当你通过 `paseo`、`paseo daemon pair` 或 Paseo 桌面应用配对设备时，Paseo 会先询问再启用它。选择不启用中继时，daemon 仍可通过直接 TCP、Tailscale 或其他 VPN 连接访问，并且不会生成配对二维码。在 CLI 的配对或启动命令中使用 `--relay`，可以不经交互提示直接启用。

> **中继在设计上就是不受信任的**。你的手机与 daemon 之间的所有流量都经过端到端加密。中继服务器无法读取你的消息、看到你的代码，也无法在不被发现的情况下篡改流量。即使中继被攻破，你的数据仍然受到保护。

### 工作原理 {#how-it-works}

1. 首次运行时，daemon 会生成一个持久的 Curve25519 密钥对，并保存在 `$PASEO_HOME/daemon-keypair.json` 中（Unix 下权限为 `0600`）。
2. 当你扫描二维码或打开配对链接（`https://app.paseo.sh/#offer=...`）时，客户端会从 URL 片段中读取 daemon 的公钥。浏览器从不把 URL 片段发送到服务器，因此 `app.paseo.sh` 永远看不到该公钥。
3. 客户端通过中继连接时，双方都会生成新的临时密钥，并围绕 daemon 的公钥执行 Noise `NK` 握手。握手使用 `X25519`、`ChaCha20-Poly1305` 和 `SHA-256`。在握手完成之前，daemon 会忽略所有命令。
4. 握手完成后，每条消息都使用 `ChaCha20-Poly1305` 和递增计数器加密。当任意一方尚未支持 Noise 且 daemon 允许旧版连接（`daemon.relay.requireProtectedSecurity: false`）时，会话会回退到 NaCl `box`（`XSalsa20-Poly1305`）。

中继只能看到 IP 地址、连接时间、消息大小、会话 ID 和公开的握手帧。它无法读取消息内容、篡改消息，也无法推导出加密密钥。

### 为什么中继无法攻击你 {#why-the-relay-cant-attack-you}

daemon 在接受任何命令之前都要求一次有效的密码学握手。被攻破的中继无法做到以下任何一点：

- 冒充 daemon：没有 daemon 的私钥，中继无法完成握手，你的客户端会拒绝它注入的任何流量。
- 读取你的流量：只有你的客户端和 daemon 持有会话密钥。
- 伪造或修改消息：带认证的加密会拒绝被篡改的负载。
- 重放旧消息：每个 Noise 会话都会混入双方新生成的临时密钥并校验递增计数器。重放、重复或乱序的消息都会关闭连接。

受保护的 Noise 握手现已默认强制要求（`daemon.relay.requireProtectedSecurity: true`）。旧版 NaCl `box` 会话不具备防重放保护，除非你在升级旧客户端期间在 `config.json` 中显式将 `daemon.relay.requireProtectedSecurity` 设为 `false`，否则会被拒绝。

### 信任模型 {#trust-model}

二维码或配对链接是信任锚点。它包含 daemon 的公钥，客户端需要这个公钥才能建立加密会话，而这个公钥从不会发送给中继。请像对待密码一样对待配对链接，不要公开分享。

如果你还设置了 daemon 密码，中继客户端会在加密通道内发送该密码。daemon 会拒绝未提供正确密码的客户端，因此仅泄露配对链接不足以获得访问权限。

## 直接连接 {#direct-connections}

daemon 默认监听 `127.0.0.1:6767`（仅限 localhost）。这对本地 CLI 使用是安全的，但你的手机或其他设备无法访问。

中继和 Tailscale 的设置说明见[连接方式](/docs/connectivity)。

### 套接字文件（仅限 CLI） {#socket-file-cli-only}

为了获得最大程度的隔离，你可以把 daemon 配置为监听 Unix 套接字文件而不是 TCP 端口。这会完全阻止任何网络访问，只有同一台机器上的进程才能连接。CLI 支持这种模式，但移动应用和 Web 界面需要网络连接。

### 通过 VPN 访问 {#vpn-access}

当你需要在本地网络之外直接连接时，请使用 [Tailscale](https://tailscale.com) 之类的 VPN。VPN 会加密流量，并让 daemon 不暴露在公共互联网上。把 daemon 绑定到它的 VPN 地址，设置 Paseo 密码，然后在客户端中把该地址添加为直接连接。

### 绑定到 0.0.0.0 {#binding-to-0000}

> **警告**：绑定到 `0.0.0.0` 会让 daemon 在所有网络接口上都可被访问，包括公共 Wi-Fi 和本地网络。这可能让你的 daemon 遭到未经授权的访问。如果你必须绑定到所有接口，请确保配置了合适的防火墙规则，并检查你的 `hostnames` 配置。

## DNS 重绑定防护 {#dns-rebinding-protection}

**CORS 并不是完整的安全边界**。它控制哪些浏览器来源可以发起请求，但无法阻止恶意网站把它的域名解析到你的本地机器（DNS 重绑定）。

Paseo 使用主机白名单校验传入请求的 `Host` 请求头。主机无法识别的请求会被拒绝。

通过 `config.json` 中的 `daemon.hostnames` 配置：

- 默认（`[]`）：允许 `localhost`、`*.localhost` 以及所有 IP 地址
- `['.example.com']`：允许 `example.com` 及其任何子域名，外加默认值
- `true`：允许任何主机（不推荐）

## 密码验证 {#password-authentication}

默认情况下，任何能访问 daemon 监听地址的人都可以连接。在 localhost 上这没有问题，只有本地进程能访问。但如果你绑定到某个网络接口（例如你的局域网 IP 或 `0.0.0.0`），或者你不完全信任本地网络，可以要求提供密码。

配置密码后，所有 HTTP 请求都必须包含 `Authorization: Bearer <password>` 请求头，所有 WebSocket 客户端（包括中继客户端）都必须在连接时发送密码。中继客户端在端到端加密通道内发送密码，中继无法看到它。未经验证的 HTTP 请求会收到 `401 Unauthorized` 响应。只有 `/api/health` 存活检查端点例外，以便进程管理器和负载均衡器无需凭据即可探测。

如果你启用了[内置的 Web UI](/docs/web-ui)，它的静态文件同样无需密码即可提供，以便显示登录界面。这是有意设计的：API 和 WebSocket 在返回任何 Agent 数据或执行任何命令之前仍然需要验证。在把 daemon 绑定到网络之前请设置密码，让页面背后的数据受到保护。

密码以 bcrypt 哈希的形式保存在 `config.json` 中，daemon 从不以明文保存它。设置说明见[配置](/docs/configuration#password-authentication)。

### 密码验证能做什么、不能做什么 {#what-password-auth-does-and-does-not-do}

- **能**：阻止未经授权的客户端控制你的 Agent，即使它们能通过网络访问 daemon。
- **不能**：加密流量。密码验证保护的是访问，而不是机密性。如果你需要在不受信任的网络上建立加密连接，请使用中继（提供端到端加密）或 Tailscale 之类的 VPN。

### 何时使用 {#when-to-use-it}

- 你想把 daemon 绑定到局域网或 Tailscale 地址，并限制谁可以连接。
- 你不完全信任本地网络（共享办公室、通过 VPN 使用的公共 Wi-Fi 等）。
- 你通过反向代理暴露 daemon，并且想要额外一层身份验证。

对于移动端访问，我们仍然推荐使用中继，它开箱即用地把身份验证和端到端加密结合在一起。密码验证主要适用于直接的局域网或 VPN 连接，在不使用中继的情况下提供访问控制。

## 用 Docker 自托管 {#docker-self-hosting}

官方 Docker 镜像在一个容器中运行 daemon 和内置的 Web UI。它在容器内绑定 `0.0.0.0:6767`，以便 Docker 端口发布和反向代理可以正常工作。

对于 Docker 部署：

- 在把端口发布到局域网、VPN 或公网地址之前，设置 `PASEO_PASSWORD`。
- 在 localhost 之外通过浏览器访问时，在反向代理上使用 HTTPS。
- 为你用来访问容器的所有 DNS 名称设置 `PASEO_HOSTNAMES`。
- 让 `/workspace` 挂载只包含 Agent 应该能读写的仓库。
- 把 `/home/paseo` 视为敏感目录，它可能包含 daemon 状态和 Provider 凭据。

镜像以非 root 的 `paseo` 用户运行 daemon 和它启动的 Agent，但容器用户隔离不能替代谨慎的挂载。Agent 仍然可以访问你挂载到容器中的任何代码和凭据。

Compose 和反向代理的示例见 [Docker](/docs/docker)。

## Linux 桌面沙盒 {#linux-desktop-sandbox}

每次在 Linux 上启动桌面应用时，Paseo 都会检查 Chromium 沙盒是否可用。当用户命名空间可用，或已安装的沙盒辅助程序可用时，它会保持沙盒启用。`.deb` 和 `.rpm` 安装包会配置这个辅助程序。

当两者都不可用时，AppImage 和解压后的 tar 包会在禁用 Chromium 沙盒的情况下启动。如果你需要 Chromium 进程隔离，请使用 `.deb` 或 `.rpm` 软件包。显式传入 `--no-sandbox` 会禁用沙盒。

打开 **设置 → 关于 → App diagnostic** 查看沙盒状态及原因。[桌面日志](/docs/troubleshooting#reading-the-logs)也会记录同样的决定。

## Agent 身份验证 {#agent-authentication}

Paseo 封装了 Agent CLI（Claude Code、Codex、OpenCode、Muse Code），但不管理它们的身份验证。每个 Agent Provider 自行处理凭据：

- **Claude Code**：通过 Anthropic 的 OAuth 流程验证，保存在 `~/.claude/` 中
- **Codex**：使用你的 OpenAI API 密钥或 OAuth 会话
- **OpenCode**：通过各 Provider 专用的 API 密钥配置

Paseo 从不保存或传输 Provider API 密钥。Agent 在你的用户上下文中运行，使用你现有的凭据。

## Hub 身份与凭据 {#hub-identities-and-credentials}

Hub CLI 登录和 daemon 注册是两个独立的身份。`paseo hub login [origin]` 会在 `PASEO_HOME` 下的私有文件中保存持久的组织级凭据，以规范化后的 Hub 地址为键。

保存的凭据从不会发送到其他地址，请将 `PASEO_HOME` 作为敏感的本地状态加以保护。Hub CLI 凭据是 bearer 密钥，远程 Hub 地址必须使用 HTTPS（仅 `localhost`、`127.0.0.1` 和 `[::1]` 接受明文 HTTP）。

`paseo hub connect [origin]` 只用 CLI 登录或 API 密钥申请短期有效的一次性注册令牌。daemon 用该令牌换取自己独立的关系凭据。

退出 CLI 登录不会悄悄移除 daemon 权限。交互式 `logout` 会在删除登录前询问是否断开同一地址的 daemon，而 JSON 和非交互式退出需要传入 `--disconnect-daemon` 才会移除两个身份。

`--api-key` 和 `PASEO_HUB_API_KEY` 会覆盖已保存的登录而不会持久化。用于自动化时，优先通过环境变量或密钥管理器注入，并在本地进程列表或 shell 历史对其他用户可见时避免使用命令行参数。

## 建议 {#recommendations}

- **使用中继**进行移动端访问，这是最简单的选择，且所有流量都经过端到端加密
- **像对待密码一样对待二维码**，除非你同时设置了密码，否则任何拿到配对信息的人都可以连接你的 daemon
- **设置密码**，如果你绑定到网络地址，它可以阻止未经授权的客户端控制你的 Agent
- **不要在没有密码的情况下绑定到 0.0.0.0**，否则你网络中的任何设备都可以连接
- **严格限定 Docker 挂载范围**，Agent 可以访问挂载的工作区和 Provider 凭据
- **保持 daemon 为最新版本**，安全改进会定期发布
- **保护 Hub 触发器文件和组织访问权限**，对 `.paseo/triggers/*.yml` 的推送权限决定了 Hub 可以在你的 daemon 上运行什么，见 [Hub 的工作原理](/docs/hub/concepts)
