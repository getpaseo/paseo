---
title: 访问与权限
description: 通过 daemon 密码、受保护访问模式、Ed25519 设备邀请和语义化权限控制谁可以访问你的 Paseo daemon。
nav: 访问与权限
---

# 访问与权限 {#access--permissions}

Paseo 提供两套相互独立的机制来控制对 daemon 的访问：共享 daemon 密码，以及基于语义化权限的单设备 Ed25519 认证。对于单人使用的网络或 Docker 部署，daemon 密码可以快速提供保护；需要与队友共享 daemon 或希望按设备随时撤销凭据时，请使用受保护访问模式和配对邀请。

访问策略、账号、设备凭据和待使用的邀请均保存在 `$PASEO_HOME/paseo.db` 中。本地信任边界、`$PASEO_HOME` 密钥保护和 DNS 重绑定校验说明见[安全概览](/docs/security)。

## daemon 密码 {#daemon-password}

设置共享密码后，网络连接需要通过身份验证，包括 localhost TCP、浏览器会话、显式传入 `--host` 的 CLI 连接、反向代理和中继客户端：

```bash
paseo daemon set-password
```

在 WebSocket 连接上，daemon 密码与有效配对邀请、已知且未撤销的已配对设备凭据并列为三种受支持的凭证。即使已配置密码，设备凭据和邀请仍可在不提供密码的情况下完成 WebSocket 认证。而面向网络客户端的普通 HTTP Bearer 端点必须使用 daemon 密码，因为设备凭据仅用于 WebSocket 会话。

移除密码：

```bash
paseo daemon set-password --remove
```

在前台部署（`paseo daemon run` 或 Docker）中，也可以通过环境变量 `PASEO_PASSWORD` 设置密码。当密码由 `PASEO_PASSWORD` 控制时，`paseo daemon set-password` 会拒绝修改，直到你更新或取消该环境变量并重启。

### 密码行为与限制 {#password-behavior-and-limits}

- **存储方式**：以 bcrypt 哈希（cost 12）保存在 `$PASEO_HOME/config.json` 的 `daemon.auth.password` 中。最大长度为 72 UTF-8 字节。
- **在线生效**：通过 `paseo daemon set-password` 设置或更换密码，或通过 `paseo daemon reload` 重载 `config.json` 后，新密码立即生效并断开其他活动的远程会话。移除密码会立即生效，且不会断开已有的远程会话。
- **速率限制**：daemon 允许前 3 次验证失败无延迟，随后按 500 ms 至 5 秒指数退避，同时最多允许 2 个并发验证和 16 个排队请求。
- **本地 owner IPC 免密**：本地 CLI 命令和 Paseo 桌面端通过 daemon 的用户私有 IPC 套接字（`ownerEndpoint`，Unix 下权限为 `0600`，Windows 下为随机命名的当前用户管道）连接，以 owner 身份认证，无需输入 daemon 密码。
- **与访问策略独立**：开启或关闭受保护访问模式不会停用已配置的 daemon 密码。持有正确 daemon 密码的客户端仍会被准入。
- **传输机密性**：中继客户端在[端到端加密中继通道](/docs/security/relay-encryption)内发送密码，中继永远看不到密码。直连 HTTP 和 WebSocket 本身不加密流量，在不受信任的网络上请在反向代理或 VPN 处终止 TLS。
- **豁免路径**：`GET /api/health`、CORS `OPTIONS` 预检请求以及[自托管 Web UI](/docs/server/web-ui) 的静态资源无需密码即可加载，以确保健康检查和登录界面正常工作。所有 API 和 WebSocket Agent 端点均需要身份验证。

## 访问模式 {#access-modes}

基于设备的访问控制由保存在 `$PASEO_HOME/paseo.db` 中的访问策略决定。使用 [`paseo access`](/docs/reference/cli#paseo-access) 命令管理访问策略、邀请和撤销。查看当前策略：

```bash
paseo access status
```

使用 `paseo access protect` 在三种策略模式之间切换：

| 命令                                | 策略状态                             | 允许连接的对象                                       |
| ----------------------------------- | ------------------------------------ | ---------------------------------------------------- |
| `paseo access protect`              | `protected`                          | 仅持有 Ed25519 凭据的已配对设备或有效邀请            |
| `paseo access protect --relay-only` | `open` 且 `relayRequiresAuth: true`  | 直接网络连接保持开放；通过中继的连接必须为已配对设备 |
| `paseo access protect --off`        | `open` 且 `relayRequiresAuth: false` | 不要求配对                                           |

启用 `protected` 或 `--relay-only` 会立即断开当前不满足新策略的其他打开会话。如果 daemon 已停止，`paseo access` 会直接读写 `paseo.db`，新策略在下次启动时生效。

请注意，已配置的 daemon 密码独立于访问策略保持生效。如果希望只允许设备凭据登录，请运行 `paseo daemon set-password --remove` 移除 daemon 密码。

## 配对邀请 {#pairing-invitations}

在受保护模式下，签发一次性邀请即可接入队友或你自己的另一台设备。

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
| `daemon.read`       | daemon 状态、诊断信息、配置读取和 Provider 元数据    |
| `daemon.manage`     | 重启、更新、配置修改、Provider、技能和插件           |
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
