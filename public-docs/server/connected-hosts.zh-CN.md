---
title: 互联主机
description: 在本地 daemon 上注册远程 Paseo daemon，使 Agent、SDK 客户端和插件能够跨机器执行任务。
nav: 互联主机
---

# 互联主机 {#connected-hosts}

互联主机让一台 Paseo daemon（daemon A）与另一台 Paseo daemon（daemon B）保持持久连接。连接到 daemon A 的 Agent、CLI 命令、使用 [`client.hosts`](/docs/reference/sdk#clienthosts) 的 SDK 客户端以及使用[插件 API](/docs/reference/plugins) 的服务端插件可以在 daemon B 上创建工作区、启动 Agent 会话并订阅远程活动，无需在每个调用方单独保存每台机器的凭据。

已保存的互联主机归存储它们的 daemon 所有，保存在 `$PASEO_HOME/hosts.json` 中（POSIX 系统下权限为 `0600`）。该列表与 Paseo 桌面端或移动应用中保存的客户端主机配置相互独立。

## 注册互联主机 {#register-a-connected-host}

使用 `paseo host add` 添加一台远程 daemon：

```bash
paseo host add ssh://dev@buildbox --label "Build box"
```

通过可重复传入的 `--meta key=value` 附加用于筛选的元数据，例如架构或环境：

```bash
paseo host add ssh://dev@gpu-box --label "GPU box" --meta gpu=a100 --meta region=eu
```

### 支持的连接目标 {#supported-connection-targets}

daemon A 可以通过任意标准 Paseo daemon 端点连接到 daemon B：

| 目标格式                   | 示例                                             |
| -------------------------- | ------------------------------------------------ |
| `host:port`                | `100.64.0.12:6767`                               |
| `tcp://`                   | `tcp://100.64.0.12:6767`                         |
| `ws://` 或 `wss://`        | `wss://paseo.example.com/ws`                     |
| Unix 套接字 / Windows 管道 | `/run/paseo/daemon.sock` 或 `\\.\pipe\paseo`     |
| `ssh://`                   | `ssh://dev@buildbox:2222?daemonPort=6767`        |
| `relay://`                 | `relay://...`（来自 `paseo daemon pair --json`） |
| 配对 URL                   | `https://app.paseo.sh/#offer=...`                |

连接 URI 中提供的凭据会保存在 `$PASEO_HOME/hosts.json` 中，读取 API 永远不会返回它们。备份 daemon 状态或收集诊断信息时，请保持 `$PASEO_HOME/hosts.json` 私密。

## 管理已保存的主机 {#manage-saved-hosts}

每条注册记录在 daemon B 可达之前就会获得一个稳定的 `registrationId`（`hst_<uuid>`）。[`paseo host`](/docs/reference/cli#paseo-host) 管理命令使用 `registrationId`，而路由 API 或 Agent 调用使用连接后学到的目标 `serverId`。

```bash
paseo host ls
paseo host inspect hst_...
paseo host disable hst_...
paseo host enable hst_...
paseo host update hst_... --label "Primary build box" --meta tier=fast
paseo host update hst_... --remove-meta tier
paseo host rm hst_...
```

移除主机会终止路由到该主机的活动订阅，并通知已订阅的 Agent 该主机不可用。禁用主机会关闭连接，同时保留注册记录和禁用状态。

## 身份固定与恢复 {#identity-pinning-and-recovery}

当 daemon A 首次连接到 daemon B 时，会记录并固定 daemon B 的 `serverId`。每次重连时，daemon A 在允许路由通道接入之前都会校验对端是否呈现相同的身份。

遇到以下三种身份问题时，daemon A 会拒绝该注册记录并将其置为 `error` 状态：

- `self_host`：目标解析到了 daemon A 自身。
- `duplicate_host`：daemon A 上的另一条注册记录已经固定了同一个 `serverId`。
- `server_id_mismatch`：目标返回的 `serverId` 与已固定的值不同（例如在 daemon B 上重新安装或重置了 Paseo）。

如果你有意重置了 daemon B 并希望接受新身份，请带上 `--replace-identity` 更新该注册记录：

```bash
paseo host update hst_... --connection ssh://dev@buildbox --replace-identity
```

临时网络中断和 SSH 错误（例如 SSH agent 未解锁或主机暂时不可达）会使主机保持 `offline` 状态，并按带上限的退避策略自动重试。

## 多路复用、单跳限制与容量上限 {#multiplexing-hops-and-limits}

每条已启用的注册记录在 daemon A 与 daemon B 之间维护一条物理连接。状态监控和每个路由调用方都通过隔离的虚拟会话（`VirtualHostSocket`）共享这条物理连接。

- **单跳限制**：daemon B 上的路由会话不能再发起第二跳连接到第三台 daemon（不允许 `A -> B -> C`）。
- **无反向访问**：在 daemon A 上保存 daemon B，不会赋予 daemon B 访问 daemon A 或在其上执行命令的权限。
- **容量上限**：一台 daemon 最多支持 128 台已保存主机、128 条并发路由通道，以及每个调用方最多 32 条并发通道。单个通道溢出时会自行关闭，不影响其他同级通道或底层物理连接。

## 权限与授权交集 {#authority-and-permission-intersection}

路由调用永远不会扩大权限。当 daemon A 上的调用方打开通往 daemon B 的路由会话时，daemon B 会对两组权限取交集：

1. 调用方在 daemon A 上获授的权限。
2. daemon A 连接到 daemon B 的物理链路凭据所拥有的权限上限。

生成的虚拟会话仅拥有两组中同时存在的权限。如果父级凭据的权限发生变更或被撤销，daemon B 会关闭现有的虚拟通道，使后续重连按最新权限重新准入。

在 daemon A 上，在 Paseo 的[访问与权限](/docs/server/access-and-permissions)模型下，修改主机标签以及启用或禁用注册记录需要 `tunnel.manage` 权限，修改归属其他创建者的连接目标或元数据需要原创建者身份或 `access.manage` 权限。

## 跨主机委派任务 {#delegating-work-across-hosts}

在跨机器[编排](/docs/orchestration)中，运行在 daemon A 上的 Agent 可以通过 `list_hosts` 发现互联主机，然后将目标 `serverId` 传给 `create_workspace`、`create_agent`、`send_agent_prompt` 等集群工具（省略 `serverId` 时指向调用方所在的 daemon）。完整支持 `serverId` 的工具列表见 [MCP 工具参考](/docs/reference/mcp)。

在远程主机上创建 Agent 会话时，请显式指定目标工作区、Provider 和模型，不要依赖本地文件系统默认值。对远程 Agent 的订阅会持久化在 daemon A 的 SQLite 数据库中，并在重连和 daemon 重启后自动恢复。

## 允许来自另一台主机的指令 {#allow-instructions-from-another-host}

在接收端，打开**设置 → 主机 → 设备 → 允许来自另一台主机的指令**，选择发送主机。可选择每次询问或允许无人值守。每个工作区都可以继承默认设置、要求批准、允许无人值守或屏蔽该发送方。此策略仅适用于已有会话。两台 daemon 均须支持工作区指令策略，接收方须启用中继。

发送方用 `list_instruction_targets` 查找目标，再用 `send_host_instruction` 发送指令。若返回 `nextPages`，逐项传回同一工具继续列出目标。通过回执调用 `get_host_instruction_status` 查看状态或用 `cancel_host_instruction` 取消。接收方离线时，发送方会重试。接收会话忙时，指令会等待当前轮次结束。按下停止后，已排队的指令会暂停，直到接受新提示。

接收方可以用 `reply_host_instruction` 回复一次。即使是单向授权，回复也能回到发起指令的会话。提供方支持时，回复默认加入当前轮次。将 `replyBehavior` 设置为 `queue` 可等待当前轮次结束。在会话外发起请求时，用 `get_host_instruction_status` 读取回复。

接收方可以随时撤销授权，即使发送方已离线。该授权适用于能指挥发送主机上代理的所有人。普通的互联主机注册和只读活动摘要授权需要分别管理。

## 分享只读活动摘要 {#share-read-only-activity-summaries}

在接收端的**设置 → 主机 → 设备 → 分享活动摘要**中选择读取主机和一个工作区，然后确认分享。两端须支持此功能，接收端需启用中继。安装授权时读取方必须在线，撤销时无需在线。读取主机上有权查看工作区的用户均可使用该授权。

读取方调用 `list_host_activity_summaries` 发现已注册的主机和工作区，再传入 `serverId` 和 `workspaceId` 查询。每页最多 100 条，按时间戳和代理 ID 排序。用 `nextCursor` 作为下一页的 `cursor`，最后一页的 `checkpoint` 用作下次轮询的 `since`。按代理 ID 更新本地记录。结果仅包含当前状态，不含中间变化或删除记录。游标失效时，从上次完整的检查点重新读取。

空页也可能代表查询成功。`denied` 表示没有可用的授权。`unknown` 表示无法确认状态，例如接收方离线，此时保留检查点并重试。离线读取不会返回缓存的摘要。

摘要包含代理 ID、生命周期状态、以毫秒计的更新时间和提醒时间，以及最近记录的轮次结果。没有明确结果时为 `unknown`。隐藏或已归档的会话不会出现。读取不会启动代理，也不包含对话内容、标题、路径、错误或工具输出。
