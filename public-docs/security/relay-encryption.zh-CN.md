---
title: 中继加密
description: Paseo 如何使用 Noise NK 对远程中继会话进行端到端加密、防止重放与降级攻击，并限制中继服务器可观察的数据。
nav: 中继加密
---

# 中继加密 {#relay-encryption}

当 Paseo 客户端无法通过局域网、VPN 或 SSH 隧道直连 daemon 时，双方会通过[远程访问](/docs/server/remote-access)中继服务器会合。中继在设计上是不受信任的。客户端与 daemon 之间的每条应用消息都经过端到端加密与认证，即使中继被攻破，攻击者也无法读取你的代码、篡改命令、伪造回复或重放历史流量。

官方中继服务器是开源的 Elixir 服务 [getpaseo/paseo-relay](https://github.com/getpaseo/paseo-relay)。本地 daemon 信任边界、`$PASEO_HOME` 密钥保护和 DNS 重绑定防护见[安全概览](/docs/security)。

## 密码学原语 {#cryptographic-primitives}

新版 daemon 和客户端使用 Noise Protocol Framework（revision 34）保护每条中继会话：

| 组成部分        | 规范说明                                                                |
| --------------- | ----------------------------------------------------------------------- |
| 握手模式        | `Noise_NK_25519_ChaChaPoly_SHA256`                                      |
| 密钥协商        | X25519（`@noble/curves`）                                               |
| 认证加密算法    | ChaCha20-Poly1305 AEAD，16 字节认证标签（`@noble/ciphers`）             |
| 哈希与密钥派生  | SHA-256 与 HKDF-SHA256（`@noble/hashes`）                               |
| 协议序言        | ASCII 字节 `"paseo-relay-e2ee/1"`                                       |
| daemon 静态密钥 | 保存在 `$PASEO_HOME/daemon-keypair.json` 的持久 X25519 密钥对（`0600`） |
| 密钥指纹        | daemon 静态公钥的 `sha256:<hex>` 指纹                                   |

首次运行时，daemon 会生成持久的 X25519 静态密钥对，并在 POSIX 系统上以 `0600` 权限写入 `$PASEO_HOME/daemon-keypair.json`。中继加密不使用其他 daemon 密钥。

## 通过 URL 片段交换密钥 {#key-exchange-via-url-fragments}

配对过程通过二维码或配对链接带外分发 daemon 的静态公钥：

```text
https://app.paseo.sh/#offer=<base64url>
```

base64url 负载是一个 `ConnectionOfferV2` 对象，包含 `serverId`、`daemonPublicKeyB64`、`relay` 和 `minimumSecurityMode`。

浏览器永远不会在 HTTP 请求中发送 URL 片段（`#...`）。打开配对链接时，浏览器会加载 `app.paseo.sh` 的静态页面，并由客户端脚本在本地解析 `#offer=...`。`app.paseo.sh` 和中继服务器都不会从该链接获知 daemon 的公钥。

应用中每条已保存的主机记录都会固定一个 daemon 公钥。如果为已有主机打开了携带不同公钥的配对链接，应用会显示 **Host identity changed** 警告，同时列出已保存的 `sha256:<hex>` 指纹和新指纹。确认替换身份会清除该主机已保存的密码，防止把为一台 daemon 保存的密码发送给另一台 daemon。

请像对待密钥一样保管配对链接和二维码。如果希望在持有链接之外要求额外凭据，请配置 [daemon 密码](/docs/server/access-and-permissions#daemon-password)或启用[访问控制](/docs/server/access-and-permissions#access-control)。

## 握手流程 {#handshake-flow}

在密码学握手完成之前，daemon 会忽略所有应用命令：

1. **客户端问候（`-> e, es`）**：客户端生成一对新的临时 X25519 密钥，混入已知的 daemon 静态公钥，并在 `e2ee_hello` 帧中发送 Noise 消息 1。加密的 Noise 负载提供 2 字节参数 `[0x01, 0x01]`（协议版本 `0x01` 与 `binaryCiphertext` 标志）。
2. **daemon 就绪（`<- e, ee`）**：daemon 为本次连接生成一对新的临时 X25519 密钥，完成 `ee` 密钥交换，并在 `e2ee_ready` 帧中回复携带选定参数的 Noise 消息 2。
3. **密钥切分与清零**：双方通过 HKDF-SHA256 派生独立的发送和接收 ChaCha20-Poly1305 加密状态，并在切分时立即清零握手阶段的临时密钥材料。
4. **应用层认证**：只有在加密通道建立之后，客户端才会发送应用消息，包括可选的 daemon 密码或 Ed25519 设备认证证明（`paseo-device-auth/1`）。

由于 daemon 为每次连接都贡献一对全新的临时密钥，即使攻击者录下了整段历史会话，也无法将该记录重放为新会话，即使在 daemon 重启之后也是如此。

## 防重放与分块记录帧 {#replay-protection-and-record-framing}

握手切分出传输密钥后，每条应用文本帧或二进制帧都会被拆分为带认证的分块：

- **严格单调递增 nonce**：收发两个方向各自维护严格递增的 64 位小端序 nonce 计数器（上限为 `2^64 - 1`，永不回绕）。发送方在任何异步写入前同步预留下一个 nonce；接收方仅在 AEAD 标签校验通过后才递增预期计数器。
- **分块结构**：每个分块最多承载 `65,513` 字节明文数据，外加 24 字节帧头与 AEAD 开销（6 字节加密分块元数据，含帧类型、首尾标志与总逻辑长度；16 字节 Poly1305 认证标签；2 字节大端序密文长度前缀）。
- **预分配校验**：接收方在分配重组缓冲区之前，会校验声明的线缆长度是否与实际接收字节精确匹配，单条中继消息上限为 32 MiB。
- **失败即关闭**：遇到任何 Poly1305 标签校验失败、重复 nonce、乱序分块、反射帧或畸形帧头时，连接会立即关闭且不会向应用层递交任何部分明文。daemon 在握手拒绝或不匹配时以 WebSocket 状态码 `1008` 关闭，在记录错误时以 `1011` 关闭；客户端在检测到降级时以 `4002` 关闭，在记录错误时以 `4003` 关闭。

## 中继可见与不可见的数据 {#what-the-relay-can-and-cannot-see}

| 数据类别                               | 中继是否可见 | 说明                                                 |
| -------------------------------------- | ------------ | ---------------------------------------------------- |
| 来源 IP 地址与连接时间戳               | 是           | TCP 和 WebSocket 路由必需                            |
| 路由 `serverId` 与会话存活时长         | 是           | 用于撮合 daemon 与客户端套接字                       |
| 数据包时序与密文长度                   | 是           | 启用 `frame_codecs` 压缩后，压缩帧长度仍可被观察     |
| 明文 `e2ee_hello` 与 `e2ee_ready` 外壳 | 是           | 仅包含临时公钥与握手消息                             |
| 提示词、回复、代码、diff 与文件内容    | 否           | 使用 ChaCha20-Poly1305 端到端加密                    |
| 终端输入与 PTY 输出                    | 否           | 加密封装在带认证的二进制分块内                       |
| daemon 密码与 Ed25519 设备认证证明     | 否           | 握手完成后在加密的应用通道内传输                     |
| daemon 静态公钥与会话加密密钥          | 否           | 通过 `#offer=...` 片段分发，并在本地通过 X25519 派生 |

## 强制模式与旧版回退 {#enforcement-and-legacy-fallback}

早期版本的 Paseo 使用旧版 TweetNaCl 方案（Curve25519 + XSalsa20-Poly1305 `box` 搭配随机 nonce），不具备防重放保护。

当前 daemon 默认通过 `daemon.relay.requireProtectedSecurity` 强制要求 Noise `NK`：

- **默认开启（`true`）**：daemon 会以关闭码 `1008`（`protected endpoint security required`）拒绝旧版中继握手，并在配对链接中写入 `minimumSecurityMode: "protected"`。
- **防降级保护**：客户端在首次完成受保护握手后（或收到包含该字段的配对链接时）会将 `minimumSecurityMode: "protected"` 固定到该 daemon 公钥，从而在发送应用层 `hello` 凭据之前直接拒绝旧版握手。所有新版 daemon 也会在处理 `hello` 后广播 `server_info.features.relayProtectedSecurity: true`：如果未固定模式的客户端意外落入旧版模式并收到该能力标识，客户端会立即以状态码 `4002` 关闭连接，不会标记为已连接、恢复订阅或刷新排队命令。
- **在线热重载**：修改 `config.json` 中的 `daemon.relay.requireProtectedSecurity` 并运行 `paseo daemon reload` 后，新设置会立即作用于后续所有中继准入，无需重启。

### 迁移期间临时允许旧版客户端 {#temporarily-allowing-legacy-clients}

如果你在升级客户端期间需要临时接入旧版 Paseo 客户端，可以在 `$PASEO_HOME/config.json` 中暂时关闭强制检查：

```json
{
  "daemon": {
    "relay": {
      "requireProtectedSecurity": false
    }
  }
}
```

运行 `paseo daemon reload` 使配置生效。当 `requireProtectedSecurity` 为 `false` 时，录下的旧版会话记录仍可被重放到该 daemon。所有客户端完成升级后，请将该项改回 `true`，重载配置并重启 daemon（或断开已有的旧版会话），确保所有活动会话均使用 Noise `NK`。
