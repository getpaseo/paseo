---
title: 访问与权限
description: 通过访问控制、daemon 密码、Ed25519 设备邀请和语义化权限控制谁可以访问你的 Paseo daemon。
nav: 访问与权限
---

# 访问与权限 {#access--permissions}

访问控制决定谁可以连接到你的 daemon。开启后，客户端需要已配对设备密钥、一次性邀请或 daemon 密码。单人使用的网络或 Docker 部署可以使用密码；需要与队友共享 daemon 或希望逐台撤销设备时，请使用邀请。

访问策略、账号、设备凭据和待使用的邀请均保存在 `$PASEO_HOME/paseo.db` 中。本地信任边界、`$PASEO_HOME` 密钥保护和 DNS 重绑定校验说明见[安全概览](/docs/security)。

## daemon 密码 {#daemon-password}

共享密码是以 owner 身份登录的一种方式。应用会保存密码，并在每次连接时发送，因此 daemon 不会为以这种方式接入的设备保存登录。部分设备可能仍保有已保存的登录，更换密码不会移除它：使用不保存密码的较旧 Nightly 应用的设备，以及拥有自己的设备密钥、且在 daemon 运行较早的 Nightly 版本时凭密码接入或通过网络为 daemon 首次设置密码的设备。持有当前密码的设备在被撤销后仍可再次登录；若要将它拒之门外，请同时更换密码。设置了密码时，网络连接需要通过身份验证，包括 localhost TCP、浏览器会话、显式传入 `--host` 的 CLI 连接、反向代理和中继客户端。密码与[访问控制](#access-control)相互独立：设置、更换或移除密码都不会改变访问控制和中继邀请要求。

设置密码：

```bash
paseo daemon set-password
```

在 WebSocket 连接上，daemon 密码与有效配对邀请、已知且未撤销的已配对设备凭据并列为三种受支持的凭证。即使已配置密码，设备凭据和邀请仍可在不提供密码的情况下完成 WebSocket 认证。而面向网络客户端的普通 HTTP Bearer 端点必须使用 daemon 密码，因为设备凭据仅用于 WebSocket 会话。

移除密码：

```bash
paseo daemon set-password --remove
```

移除密码会断开所有没有已保存登录的客户端，包括凭密码接入的手机和电脑。它们重新接入需要什么，取决于[访问控制](#access-control)。开启时，需要邀请。关闭时，直接连接无需任何凭证，因此能以这种方式访问到 daemon 的任何人都可以连接；如果已要求中继邀请，经中继连接仍需要邀请。`set-password --remove` 会说明移除密码后谁可以连接。无论哪种情况，若要让手机或另一台电脑保持连接，请在移除密码之前用[配对邀请](#pairing-invitations)连接它。这样该设备会获得一份已保存的登录。

如果移除后将需要邀请，仅凭密码登录且没有设备密钥的客户端无法移除密码：daemon 会拒绝该请求。有设备密钥的客户端在移除密码的同时会保存自己的登录，并保持连接。如果该密钥已登录到另一个账号，daemon 同样会拒绝。

在前台部署（`paseo daemon run` 或 Docker）中，也可以通过环境变量 `PASEO_PASSWORD` 设置密码。当密码由 `PASEO_PASSWORD` 控制时，`paseo daemon set-password` 会拒绝修改，直到你更新或取消该环境变量并重启。

### 密码行为与限制 {#password-behavior-and-limits}

- **存储方式**：以 bcrypt 哈希（cost 12）保存在 `$PASEO_HOME/config.json` 的 `daemon.auth.password` 中。最大长度为 72 UTF-8 字节。
- **在线生效**：通过 `paseo daemon set-password` 设置、更换或移除密码，或通过 `paseo daemon reload` 重载 `config.json` 后，更改立即生效并断开其他活动的远程会话，有已保存登录的设备除外。
- **速率限制**：daemon 允许前 3 次验证失败无延迟，随后按 500 ms 至 5 秒指数退避，同时最多允许 2 个并发验证和 16 个排队请求。
- **本地 owner IPC 免密**：本地 CLI 命令和 Paseo 桌面端通过 daemon 的用户私有 IPC 套接字（`ownerEndpoint`，Unix 下权限为 `0600`，Windows 下为随机命名的当前用户管道）连接，以 owner 身份认证，无需输入 daemon 密码。
- **与访问控制相互独立**：开启或关闭访问控制不会设置或移除密码。较早的 Nightly 版本会在设置密码时开启访问控制；运行过该版本的 daemon 会保持开启，直到你将其关闭。
- **传输机密性**：中继客户端在[端到端加密中继通道](/docs/security/relay-encryption)内发送密码，中继永远看不到密码。直连 HTTP 和 WebSocket 本身不加密流量，在不受信任的网络上请在反向代理或 VPN 处终止 TLS。
- **豁免路径**：`GET /api/health`、CORS `OPTIONS` 预检请求以及[自托管 Web UI](/docs/server/web-ui) 的静态资源无需密码即可加载，以确保健康检查和登录界面正常工作。所有 API 和 WebSocket Agent 端点均需要身份验证。

## 访问控制 {#access-control}

在应用的 **设置 → 设备 → 访问控制** 中开启或关闭访问控制，或使用 [`paseo access`](/docs/reference/cli#paseo-access) 命令。查看当前状态：

```bash
paseo access status
```

| 命令                                 | 效果                                                                   |
| ------------------------------------ | ---------------------------------------------------------------------- |
| `paseo access enable`                | 所有网络和中继客户端都需要已配对设备、邀请或 daemon 密码。             |
| `paseo access disable`               | 直接网络客户端无需配对即可连接。要求中继邀请后，中继客户端仍需要邀请。 |
| `paseo access require-relay-invites` | 中继客户端需要已配对设备或邀请。直连和 Tailscale 保持原状。无法撤销。  |

`enable` 同时会要求中继连接提供邀请，因此之后执行 `disable` 只会开放直接连接。

设置了 daemon 密码时，无论这些命令如何设置，每个网络客户端仍需要密码或已保存的登录；在上表要求邀请的地方，密码同样可以接入。用密码登录的客户端即为 owner，因此可以开启和关闭访问控制。

开启任一要求都会断开不满足该要求的现有会话。如果 daemon 已停止，`paseo access` 会直接读写 `paseo.db`，更改在下次启动时生效。

## 配对邀请 {#pairing-invitations}

开启访问控制后，签发一次性邀请即可接入队友或你自己的另一台设备。

邀请一个新账号（默认使用 `collaborator` 预设，有效期 24 小时）：

```bash
paseo access invite --account "Alex" --role collaborator --expires 2h
```

为新账号授予完整的 owner 权限：

```bash
paseo access invite --account "Ops" --role owner --expires 1h
```

为现有账号添加另一台设备而不创建新账号（沿用该账号已有权限）：

```bash
paseo access invite --add-device acc_... --expires 30m
```

### 邀请兑换机制 {#how-invitation-redemption-works}

- **一次性令牌**：每条邀请都会生成一个仅显示一次的 `paseo_inv_...` 令牌。daemon 只持久化其 SHA-256 哈希。
- **有效期**：默认 TTL 为 24 小时，最长 TTL 为 30 天。
- **设备密钥绑定**：客户端兑换邀请时会生成一对 Ed25519 密钥，并使用 `paseo-device-auth/1` 签名上下文前缀对 daemon 发起的质询签名。兑换完成后，daemon 会将该公钥绑定为持久设备凭据（`cred_...`）并作废邀请令牌。
- **可分享链接**：当中继或直连地址已配置时，`paseo access invite` 会直接打印可用于应用、中继和直连 CLI 的链接。

## 权限 {#permissions}

daemon 使用显式的语义化权限（而不是协议名称）为每个账号和服务主体授权。权限采用累加允许模型：如果主体缺少所需权限，daemon 会拒绝该操作。

| 权限                | 授权范围                                             |
| ------------------- | ---------------------------------------------------- |
| `daemon.read`       | daemon 状态、诊断信息、配置读取、Provider 和插件信息 |
| `daemon.manage`     | 重启、更新、配置修改、Provider、技能和插件变更       |
| `tunnel.manage`     | 中继、Hub、互联主机、服务隧道和公开端点              |
| `access.manage`     | 配对邀请、账号、设备凭据、权限授予和撤销             |
| `workspace.read`    | 项目、工作区、Agent、时间线、文件、diff 和终端输出   |
| `workspace.write`   | 提示词、Agent 控制、文件、终端、git 操作和脚本       |
| `workspace.manage`  | 创建、重命名、归档和删除项目与工作区                 |
| `automation.manage` | 定时任务、heartbeat 和循环任务                       |
| `hub.execute`       | 供 Hub 使用的 Agent 生命周期、工作区命名、观察和恢复 |

Agent 和终端共用 `workspace.write`，因为两者都可以在工作区中执行任意代码。当调用方通过[互联主机](/docs/server/connected-hosts)路由请求时，目标 daemon 会将调用方权限与主机链路凭据上限取交集，路由调用永远不会扩大权限。

### 角色预设 {#role-presets}

使用 `paseo access invite --role <role>` 创建邀请时，CLI 会将以下两种 daemon 访问预设之一展开为显式权限列表：

| 预设           | 包含的权限                                                                                                 | 不包含的权限                                      |
| -------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `owner`        | 全部 9 项权限                                                                                              | 无                                                |
| `collaborator` | `daemon.read`、`workspace.read`、`workspace.write`、`workspace.manage`、`automation.manage`、`hub.execute` | `daemon.manage`、`access.manage`、`tunnel.manage` |

预设在创建时展开，不会作为动态角色保存，因此未来新增权限不会静默扩大已有账号的权限范围。

外部 [MCP](/docs/mcp) 服务器的 Bearer 令牌独立管理，并使用面向 MCP 客户端的预设（`read`、`orchestrate`、`full`）。

## 撤销访问 {#revoking-access}

列出所有账号（`acc_...`）、已配对设备（`cred_...`）和待使用的邀请（`inv_...`）：

```bash
paseo access ls
```

按 ID 撤销任意账号、单个设备或未使用的邀请：

```bash
paseo access revoke cred_...
paseo access revoke inv_...
paseo access revoke acc_...
```

撤销一个账号（`acc_...`）会自动级联执行以下操作：

1. 将该账号标记为已撤销。
2. 撤销归属于该账号的所有设备凭据（`cred_...`）。
3. 作废指向该账号的所有待使用邀请（`inv_...`）。
4. 立即断开该账号的所有当前在线会话。

内置的 `owner` 账号不可撤销。

撤销只会删除设备已保存的登录，并不会封禁该设备。它下次连接时，会被当作从未登录过的设备。如果主机设置了密码，主机会向它索要密码，保存过密码的应用会自动重新登录。如果主机没有密码，那么在访问控制要求邀请的地方，它需要一个新邀请；在什么都不要求的地方，它会以所有者身份进入。要让它无法再连接，主机必须向它索要它没有的东西：如果该设备知道主机密码，就修改密码；如果主机没有设置密码，就开启访问控制。

当你在已连接时移除某个主机，或在已保存的主机上通过邀请或 daemon 密码重新登录时，应用也会撤销它自己原有的设备凭据。如果那是你唯一的所有者设备，请使用 daemon 密码重新登录，或在 daemon 所在的机器上给自己签发一个新邀请。
