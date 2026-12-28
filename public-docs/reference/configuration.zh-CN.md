---
title: 配置参考
description: config.json、paseo.json、热重载行为与环境变量的完整参考。
nav: 配置
---

# 配置参考 {#configuration-reference}

本页列出 daemon 配置（`config.json`）、项目级配置（`paseo.json`）、热重载行为与环境变量的完整架构。实用配置步骤和 CLI 编辑命令见[配置](/docs/configuration)。

要在编辑器中为 `config.json` 启用自动补全与校验，可将 `$schema` 设为 `https://paseo.sh/schemas/paseo.config.v1.json`。

## config.json {#configjson}

位于 `$PASEO_HOME/config.json`（默认 `~/.paseo/config.json`）。daemon 在加载时会对 `config.json` 执行严格校验，拒绝未知键。

### 顶层字段 {#top-level-fields}

| 键                          | 类型                                                                                           | 默认值                   | 说明                                                                                         |
| --------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------ | -------------------------------------------------------------------------------------------- |
| `$schema`                   | `string`                                                                                       | —                        | 可选的 JSON Schema URL，用于编辑器校验。                                                     |
| `version`                   | `1`                                                                                            | `1`                      | Schema 版本标记。                                                                            |
| `app.baseUrl`               | `string`                                                                                       | `"https://app.paseo.sh"` | 用于配对链接和应用跳转的基础 URL。                                                           |
| `providers.local.modelsDir` | `string`                                                                                       | `$PASEO_HOME/models`     | 本地语音模型的存放目录。                                                                     |
| `pluginRegistries`          | `Record<string, { authorization: string }>`                                                    | —                        | 按自定义插件仓库源（origin）索引的认证请求头。                                               |
| `pluginsEnabled`            | `boolean`                                                                                      | `false`                  | 控制主机是否启用插件的总开关。当任意已启用插件设置了 `required: true` 时，不能设为 `false`。 |
| `plugins`                   | `Record<string, { source: "directory", path: string, enabled?: boolean, required?: boolean }>` | `{}`                     | 按插件 ID（`^[a-z][a-z0-9-]*$`）索引的已安装插件来源。                                       |

### daemon {#daemon}

| 键                                         | 类型                 | 默认值                                   | 说明                                                                                                                                               |
| ------------------------------------------ | -------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `daemon.listen`                            | `string`             | `"127.0.0.1:6767"`                       | 主监听地址，或以逗号分隔的多个 TCP `host:port` 地址。Unix 套接字或命名管道路径始终视为单个地址。                                                   |
| `daemon.hostnames`                         | `true \| string[]`   | —                                        | 允许的 `Host` 请求头值（`true` 允许任意主机；前导 `.` 匹配子域名）。替代已弃用的 `daemon.allowedHosts`。                                           |
| `daemon.trustedProxies`                    | `true \| string[]`   | `["loopback"]`                           | 用于 `X-Forwarded-*` 请求头的 Express `trust proxy` 设置。仅在最后一个受信任代理会覆盖客户端提供的转发头时设为 `true`。                            |
| `daemon.tools.enabled`                     | `boolean`            | `true`                                   | 向启动的 Agent 注入 Paseo 内置工具。替代已弃用的 `daemon.mcp.enabled` 和 `daemon.mcp.injectIntoAgents`。                                           |
| `daemon.tools.groups.orchestration`        | `boolean`            | `true`                                   | 为 Agent 启用编排工具组。                                                                                                                          |
| `daemon.tools.groups.schedules`            | `boolean`            | `true`                                   | 为 Agent 启用定时任务与 heartbeat 工具组。                                                                                                         |
| `daemon.tools.groups.changeRequests`       | `boolean`            | `true`                                   | 为 Agent 启用变更请求（PR/MR）工具组。                                                                                                             |
| `daemon.tools.groups.browser`              | `boolean`            | `false`                                  | 为 Agent 启用浏览器自动化工具组。替代已弃用的 `daemon.browserTools.enabled`。                                                                      |
| `daemon.usage.enabled`                     | `boolean`            | `true`                                   | 启用主机级的用量发现与供应商用量检查。                                                                                                             |
| `daemon.git.maxProcessesPerSecond`         | `number`             | `64`                                     | 每秒允许启动的 Git 进程数上限（正整数）。                                                                                                          |
| `daemon.git.maxProcessConcurrency`         | `number`             | `8`                                      | 允许并发运行的 Git 进程数上限（正整数）。                                                                                                          |
| `daemon.autoArchiveAfterMerge`             | `boolean`            | `false`                                  | 分支合并后自动归档可安全移除的 worktree 工作区。                                                                                                   |
| `daemon.enableTerminalAgentHooks`          | `boolean`            | `false`                                  | 为受支持的 Provider 安装并上报终端 Agent 活动钩子。                                                                                                |
| `daemon.appendSystemPrompt`                | `string`             | `""`                                     | 追加到所启动 Agent 系统提示词末尾的额外文本。                                                                                                      |
| `daemon.defaultSystemPrompt`               | `boolean`            | `false`                                  | 追加 Paseo 内置提示词，告知交互式 Agent 它运行在 Paseo 中以及启用了哪些工具。                                                                      |
| `daemon.terminalProfiles`                  | `TerminalProfile[]`  | 内置默认值                               | 命名的终端启动命令。每项接受 `{ id, name, command, args?, icon? }`。显式设为 `[]` 会移除内置默认值。                                               |
| `daemon.agentProfiles`                     | `AgentProfile[]`     | —                                        | 命名的 Agent 启动配置组合。每项接受 `{ id, name, provider, icon?, color?, model?, modeId?, thinkingOptionId?, options?, systemPrompt?, notes? }`。 |
| `daemon.cors.allowedOrigins`               | `string[]`           | `["https://app.paseo.sh"]`               | 允许浏览器访问的 CORS 来源列表。                                                                                                                   |
| `daemon.relay.enabled`                     | `boolean`            | `false`（新建主目录）                    | 启用到 Paseo 中继的出站连接。启动时未设置该字段的旧主目录在显式配置前保持旧版默认开启行为。                                                        |
| `daemon.relay.requireProtectedSecurity`    | `boolean`            | `true`                                   | 仅允许协商受保护端点安全模式（防重放保护）的中继客户端连接。仅在需要兼容旧版中继客户端时设为 `false`。                                             |
| `daemon.relay.endpoint`                    | `string`             | `"relay.paseo.sh:443"`                   | daemon 连接的中继服务器。可以填写 `host`、`host:port`，或以 `wss://`、`https://`、`ws://`、`http://` 开头的地址。                                  |
| `daemon.relay.publicEndpoint`              | `string`             | `daemon.relay.endpoint`                  | 客户端与 daemon 使用不同地址访问中继时，配对数据中提供给客户端的中继地址。填写格式相同。                                                           |
| `daemon.relay.useTls`                      | `boolean`            | 由地址决定                               | daemon 连接 `daemon.relay.endpoint` 时是否使用 TLS。未设置时由协议前缀决定；没有前缀时，443 端口使用 TLS，其他端口不使用。                         |
| `daemon.relay.publicUseTls`                | `boolean`            | 由地址决定，其次为 `daemon.relay.useTls` | 是否让客户端通过 TLS 访问 `daemon.relay.publicEndpoint`。                                                                                          |
| `daemon.auth.password`                     | `string`             | —                                        | 保护网络 HTTP 和 WebSocket 访问的 bcrypt 哈希（`$2a$`、`$2b$` 或 `$2y$`）。请使用 `paseo daemon set-password` 管理。                               |
| `daemon.mcpServer.enabled`                 | `boolean`            | `false`                                  | 在 `/mcp` 通过 HTTP 向外部 MCP 客户端提供 Paseo 工具。                                                                                             |
| `daemon.mcpServer.tunnelProviderId`        | `string \| null`     | `null`                                   | 用于将 `/mcp` 暴露为 HTTPS 公网地址的隧道 Provider ID。要求 `auth.bearerTokens` 或 `auth.oauth` 保持为 `true`。                                    |
| `daemon.mcpServer.publicUrl`               | `string \| null`     | `null`                                   | 位于 `/mcp` 前方的反向代理或自定义域名公网 URL。                                                                                                   |
| `daemon.mcpServer.auth.bearerTokens`       | `boolean`            | `true`                                   | 接受在 Paseo 中创建的 Bearer 令牌。当 `bearerTokens` 和 `oauth` 同为 `false` 时，`/mcp` 接受无令牌请求并授予 `defaultPermissions`。                |
| `daemon.mcpServer.auth.oauth`              | `boolean`            | `false`                                  | 接受由已连接设备批准的 OAuth 2.1 登录。                                                                                                            |
| `daemon.mcpServer.auth.defaultPermissions` | `DaemonPermission[]` | —                                        | 当 `bearerTokens` 和 `oauth` 同为 `false` 时授予未认证 `/mcp` 请求的权限列表。                                                                     |

### worktrees {#worktrees}

| 键                                  | 类型     | 默认值                  | 说明                                                                                                               |
| ----------------------------------- | -------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `worktrees.root`                    | `string` | `$PASEO_HOME/worktrees` | 新建 Paseo 管理 worktree 的根目录。支持 `~`，相对路径基于 `PASEO_HOME` 解析。                                      |
| `worktrees.servicePorts.range`      | `string` | 系统动态端口            | 用于工作区服务端口分配的闭区间 TCP 端口范围 `"<start>-<end>"`（`1-65535`）。                                       |
| `worktrees.servicePorts.portScript` | `string` | —                       | 在标准输出打印单个可用 TCP 端口的可执行命令。配置 `servicePorts` 时必须提供 `range` 或 `portScript` 中的至少一项。 |

### agents {#agents}

| 键                                       | 类型                                                                     | 默认值              | 说明                                                                                       |
| ---------------------------------------- | ------------------------------------------------------------------------ | ------------------- | ------------------------------------------------------------------------------------------ |
| `agents.providers`                       | `Record<string, ProviderOverride>`                                       | —                   | 内置 Provider 覆盖项与自定义 Provider 定义。见[自定义 Provider](/docs/providers/custom)。  |
| `agents.idleRuntimeCleanup`              | `boolean`                                                                | `true`              | 在可恢复的 Agent 空闲 1 小时后释放其运行时进程。                                           |
| `agents.resumeOnStartup`                 | `boolean`                                                                | `false`             | daemon 启动时自动恢复被中断的 Agent。                                                      |
| `agents.resumePrompt`                    | `string`                                                                 | `"Resume working."` | 由 `agents.resumeOnStartup` 恢复 Agent 时发送的提示词。                                    |
| `agents.catalogRefreshTimeoutMs`         | `number`                                                                 | Provider 默认值     | 刷新 Provider 模型目录的超时时间（毫秒，正整数，最大 `2147483647`）。                      |
| `agents.metadataGeneration.providers`    | `Array<{ provider: string, model?: string, thinkingOptionId?: string }>` | `[]`（自动模式）    | 用于生成工作区标题、分支名、提交信息和 PR 文案的模型优先级列表。为空或省略时使用自动模式。 |
| `agents.metadataGeneration.instructions` | `string`                                                                 | —                   | 应用于主机上所有元数据生成任务的指令。与项目级 `paseo.json` 指令冲突时以项目级为准。       |
| `agents.skills.selection`                | `{ mode: "all" } \| { mode: "custom", skills: string[] }`                | `{ mode: "all" }`   | 控制主机上启用哪些已发现的 Agent 技能。                                                    |

### features {#features}

| 键                                          | 类型                  | 默认值                        | 说明                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------- | --------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `features.dictation.enabled`                | `boolean`             | `false`                       | 启用语音听写。                                                                                                                                                                                                                                                                                                      |
| `features.dictation.stt`                    | `SpeechSttConfig`     | —                             | 听写语音转文字配置。本地：`{ provider: "local", model?, language? }`；OpenAI：`{ provider: "openai", apiKey?, baseUrl?, model?, language?, confidenceThreshold? }`。                                                                                                                                                |
| `features.voiceMode.enabled`                | `boolean`             | `false`                       | 启用交互式语音模式。                                                                                                                                                                                                                                                                                                |
| `features.voiceMode.llm.provider`           | `string`              | —                             | 语音模式使用的 Agent Provider ID。                                                                                                                                                                                                                                                                                  |
| `features.voiceMode.llm.model`              | `string`              | —                             | 语音模式使用的模型 ID。                                                                                                                                                                                                                                                                                             |
| `features.voiceMode.stt`                    | `SpeechSttConfig`     | —                             | 语音模式的语音转文字配置（结构与 `features.dictation.stt` 相同）。                                                                                                                                                                                                                                                  |
| `features.voiceMode.turnDetection.provider` | `"local" \| "openai"` | —                             | 语音模式的轮次检测 Provider。                                                                                                                                                                                                                                                                                       |
| `features.voiceMode.tts`                    | `SpeechTtsConfig`     | —                             | 语音模式的文字转语音配置。本地：`{ provider: "local", model?, speakerId?, speed? }`；OpenAI 兼容：`{ provider: "openai", apiKey?, baseUrl?, model?, voice? }`（需要在此处或通过 `OPENAI_TTS_BASE_URL` / `OPENAI_BASE_URL` 配置自定义的非 OpenAI `baseUrl`；`api.openai.com` 托管 TTS 已于 2027 年 1 月 6 日停用）。 |
| `features.webUi.enabled`                    | `boolean`             | `false`（Docker 中为 `true`） | 通过 daemon HTTP 服务器提供内置浏览器 Web 客户端。                                                                                                                                                                                                                                                                  |
| `features.webUi.distDir`                    | `string`              | 内置 Web UI                   | 静态 Web UI 资源目录。相对路径基于 `PASEO_HOME` 解析。                                                                                                                                                                                                                                                              |

### log {#log}

| 键                         | 类型                                                           | 默认值                     | 说明                                             |
| -------------------------- | -------------------------------------------------------------- | -------------------------- | ------------------------------------------------ |
| `log.console.level`        | `"trace" \| "debug" \| "info" \| "warn" \| "error" \| "fatal"` | `"info"`                   | 控制台日志的最低级别。                           |
| `log.console.format`       | `"json" \| "pretty"`                                           | `"json"`                   | 控制台日志输出格式。                             |
| `log.file.level`           | `"trace" \| "debug" \| "info" \| "warn" \| "error" \| "fatal"` | `"info"`                   | 配置 `log.file` 时文件日志的最低级别。           |
| `log.file.path`            | `string`                                                       | `"$PASEO_HOME/daemon.log"` | 日志文件路径。相对路径基于 `PASEO_HOME` 解析。   |
| `log.file.rotate.maxSize`  | `string`                                                       | `"10m"`                    | 单个日志文件触发轮转前的最大体积。               |
| `log.file.rotate.maxFiles` | `number`                                                       | `3`                        | 除当前活跃文件外保留的轮转日志文件数（正整数）。 |
| `log.level`                | `LogLevel`                                                     | —                          | 旧版全局日志级别后备项，作用于控制台与文件输出。 |
| `log.format`               | `"json" \| "pretty"`                                           | —                          | 旧版控制台日志格式后备项。                       |

## 可热重载与需重启的设置 {#reloadable-settings}

运行 `paseo reload`（或 `paseo daemon config set`）会在应用任何更改前校验整个 `config.json`，并返回三组路径列表：

- `appliedPaths`：已立即应用到运行中 daemon 的更改。
- `restartRequiredPaths`：已写入文件、需运行 `paseo daemon restart` 后生效的更改。
- `overrideControlledPaths`：受部署环境变量或旧版进程管理器参数控制而未生效的持久化更改。

### 通过 `paseo reload` 实时生效 {#applied-live-by-paseo-reload}

- `daemon.auth.password`（未被 `PASEO_PASSWORD` 控制时）
- `daemon.listen`：添加或移除第一个主地址之后的额外 TCP 监听地址
- `daemon.tools.enabled` 与 `daemon.tools.groups.{orchestration,schedules,changeRequests,browser}`
- `daemon.relay.*`：关闭中继或更改其地址会断开通过中继连接的客户端
- `daemon.usage.enabled`
- `daemon.git.maxProcessesPerSecond` 与 `daemon.git.maxProcessConcurrency`
- `daemon.autoArchiveAfterMerge`
- `daemon.enableTerminalAgentHooks`
- `daemon.appendSystemPrompt`
- `daemon.defaultSystemPrompt`
- `daemon.hostnames`、`daemon.cors.allowedOrigins` 与 `daemon.trustedProxies`
- `daemon.agentProfiles` 与 `daemon.terminalProfiles`
- `agents.providers`
- `agents.idleRuntimeCleanup`
- `agents.resumeOnStartup` 与 `agents.resumePrompt`
- `agents.catalogRefreshTimeoutMs`
- `agents.metadataGeneration`
- `agents.skills.selection`
- `features.dictation.*` 与 `features.voiceMode.*`
- `app.baseUrl`
- `pluginsEnabled`

### 需要重启（`paseo daemon restart`） {#require-restart}

- `daemon.listen`：修改第一个（主）监听地址
- `daemon.mcpServer.*`（通过 MCP Server 设置与 RPC 可实时生效；直接编辑 `config.json` 需要重启）
- `worktrees.*`（`worktrees.root`、`worktrees.servicePorts`）
- `features.webUi.*`（`enabled`、`distDir`）
- `log.*`
- `providers.local.modelsDir`
- `pluginRegistries` 与 `plugins` 条目（请使用插件 CLI 命令进行实时安装、启用、禁用或重载）

## paseo.json {#paseojson}

存放在仓库根目录 `paseo.json` 的项目级配置。文件必须是普通文件，且大小不得超过 256 KiB（262,144 字节）。创建新 worktree 时，如果检出目录中已存在 `paseo.json`，Paseo 会保留并使用该文件；否则会从源工作目录复制 `paseo.json`。

### Schema {#paseojson-schema}

| 键                                              | 类型                                        | 默认值                 | 说明                                                                                                                                                                                                                                             |
| ----------------------------------------------- | ------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `worktree.setup`                                | `string \| string[]`                        | `[]`                   | 新建 worktree 时执行的单条或有序命令列表。                                                                                                                                                                                                       |
| `worktree.teardown`                             | `string \| string[]`                        | `[]`                   | 归档并移除 Paseo 管理的 worktree 之前执行的单条或有序命令列表。                                                                                                                                                                                  |
| `worktree.teardownTimeoutMs`                    | `number`                                    | `60000`                | worktree 清理命令的超时时间（毫秒，正整数，最大 `2147483647`）。无效值会回退为 `60000`。                                                                                                                                                         |
| `worktree.terminals`                            | `Array<{ name?: string, command: string }>` | `[]`                   | 新建 worktree 完成 setup 后自动打开的终端列表。                                                                                                                                                                                                  |
| `worktree.servicePorts.range`                   | `string`                                    | 主机设置或系统动态端口 | 该项目服务脚本使用的闭区间 TCP 端口范围 `"<start>-<end>"`（`1-65535`），覆盖 `config.json` 中的 `worktrees.servicePorts`。                                                                                                                       |
| `worktree.servicePorts.portScript`              | `string`                                    | —                      | 在标准输出打印单个 TCP 端口的命令（超时 10 秒，最大输出 1 KiB）。不使用 shell 调用，位置参数为 `[scriptName, workspaceId, branchName, cwd]`，环境变量包含 `PASEO_SCRIPTNAME`、`PASEO_WORKSPACE_ID`、`PASEO_BRANCH_NAME`、`PASEO_WORKTREE_PATH`。 |
| `scripts.<name>.type`                           | `"script" \| "service"`                     | `"script"`             | `"script"` 为运行后退出的命令；`"service"` 为可绑定端口的常驻进程。                                                                                                                                                                              |
| `scripts.<name>.command`                        | `string`                                    | 必填                   | 该脚本或服务执行的 shell 命令。                                                                                                                                                                                                                  |
| `scripts.<name>.port`                           | `number`                                    | 动态分配               | 可选的固定 TCP 端口，仅对 `type: "service"` 生效；普通脚本忽略此字段。                                                                                                                                                                           |
| `metadataGeneration.title.instructions`         | `string`                                    | —                      | 替换 Paseo 默认的工作区标题风格指令。                                                                                                                                                                                                            |
| `metadataGeneration.branchName.instructions`    | `string`                                    | —                      | 替换 Paseo 默认的 worktree 分支名风格指令。                                                                                                                                                                                                      |
| `metadataGeneration.commitMessage.instructions` | `string`                                    | —                      | 替换 Paseo 默认的提交信息风格指令。                                                                                                                                                                                                              |
| `metadataGeneration.pullRequest.instructions`   | `string`                                    | —                      | 替换 Paseo 默认的 PR 标题与正文风格指令。                                                                                                                                                                                                        |

`paseo.json` 没有 `healthcheck` 字段。带有端口的运行中 `service` 脚本会每 3 秒自动进行一次 TCP 探测，并上报 `healthy` 或 `unhealthy`。

### 注入的脚本与 worktree 环境变量 {#injected-script-and-worktree-env}

| 变量                         | 可用范围                                      | 值                                                                              |
| ---------------------------- | --------------------------------------------- | ------------------------------------------------------------------------------- |
| `HOST`                       | 服务脚本                                      | 当 daemon 监听环回地址时为 `"127.0.0.1"`，否则为 `"0.0.0.0"`。                  |
| `PASEO_PORT`                 | 服务脚本                                      | 当前服务分配或配置的 TCP 端口。                                                 |
| `PASEO_URL`                  | 服务脚本                                      | 当前服务的本地 URL（`http://localhost:<port>`）。                               |
| `PASEO_SERVICE_<NAME>_PORT`  | 服务脚本                                      | 同一工作区中每个同级服务的端口（`<NAME>` 转为大写，非字母数字字符折叠为 `_`）。 |
| `PASEO_SERVICE_<NAME>_URL`   | 服务脚本                                      | 同一工作区中每个同级服务的本地 URL（`http://localhost:<port>`）。               |
| `PASEO_SOURCE_CHECKOUT_PATH` | worktree setup、teardown 与终端               | 仓库主检出目录的绝对路径。                                                      |
| `PASEO_WORKTREE_PATH`        | worktree setup、teardown、终端与 `portScript` | worktree 目录的绝对路径。                                                       |
| `PASEO_BRANCH_NAME`          | worktree setup、teardown、终端与 `portScript` | worktree 的分支名（游离 HEAD 时为空字符串）。                                   |
| `PASEO_WORKTREE_PORT`        | worktree setup、teardown 与终端               | 已为 worktree 分配的基础端口。                                                  |
| `PASEO_SCRIPTNAME`           | `servicePorts.portScript`                     | 正在请求端口的脚本名称。                                                        |

## 环境变量 {#environment-variables}

### daemon 与 CLI 目标定位 {#daemon-and-cli-targeting}

| 变量             | 适用范围      | 说明                                                                                                                                                                   |
| ---------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PASEO_HOME`     | daemon 与 CLI | Paseo 主目录（默认 `~/.paseo`）。会被 `--home` 覆盖。                                                                                                                  |
| `PASEO_HOST`     | CLI           | 目标 daemon 地址或 URI（例如 `127.0.0.1:6767` 或 `tcp://host:6767`）。会被 `--host` 覆盖。                                                                             |
| `PASEO_PASSWORD` | daemon 与 CLI | 在前台 daemon 启动时，作为明文密码在启动时哈希（覆盖 `daemon.auth.password`；纯空白值会被拒绝）。在 CLI 命令中，当主机 URI 未包含 `password=` 查询参数时用作后备密码。 |

### 部署模式 daemon 覆盖项 {#deployment-daemon-overrides}

在前台 `paseo daemon run`、Docker 和直接进程管理器启动下生效。托管的 `paseo daemon start` 和桌面应用会移除这些变量，以确保 `config.json` 具有最终决定权。

| 变量                                 | 覆盖项或行为                                                                                           |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `PORT`                               | 未设置 `--listen`、`PASEO_LISTEN` 与 `daemon.listen` 时，作为 `127.0.0.1:<PORT>` 的后备 TCP 端口。     |
| `PASEO_LISTEN`                       | 覆盖 `daemon.listen`。                                                                                 |
| `PASEO_HOSTNAMES`                    | 以逗号分隔的条目追加到 `daemon.hostnames`（`true` 允许任意主机）。替代已弃用的 `PASEO_ALLOWED_HOSTS`。 |
| `PASEO_CORS_ORIGINS`                 | 以逗号分隔的来源追加到 `daemon.cors.allowedOrigins`。                                                  |
| `PASEO_TRUSTED_PROXIES`              | 覆盖 `daemon.trustedProxies`（`true`、`false` 或逗号分隔的代理列表）。                                 |
| `PASEO_APP_BASE_URL`                 | 覆盖 `app.baseUrl`。                                                                                   |
| `PASEO_RELAY_ENABLED`                | 覆盖 `daemon.relay.enabled`（`true`/`false`/`1`/`0`/`yes`/`no`/`on`/`off`）。                          |
| `PASEO_RELAY_ENDPOINT`               | 覆盖 `daemon.relay.endpoint`。                                                                         |
| `PASEO_RELAY_PUBLIC_ENDPOINT`        | 覆盖 `daemon.relay.publicEndpoint`。                                                                   |
| `PASEO_RELAY_USE_TLS`                | 覆盖 `daemon.relay.useTls`。非布尔值会导致启动失败，避免静默降级 TLS。                                 |
| `PASEO_RELAY_PUBLIC_USE_TLS`         | 覆盖 `daemon.relay.publicUseTls`。非布尔值会导致启动失败。                                             |
| `PASEO_WEB_UI_ENABLED`               | 覆盖 `features.webUi.enabled`。                                                                        |
| `PASEO_WEB_UI_DIST_DIR`              | 覆盖 `features.webUi.distDir`。                                                                        |
| `PASEO_PLUGIN_REGISTRY`              | 覆盖默认插件仓库 URL（`https://plugins.paseo.sh`）。                                                   |
| `PASEO_GIT_MAX_PROCESSES_PER_SECOND` | 覆盖 `daemon.git.maxProcessesPerSecond`。                                                              |
| `PASEO_GIT_MAX_PROCESS_CONCURRENCY`  | 覆盖 `daemon.git.maxProcessConcurrency`。替代已弃用的 `PASEO_GIT_CONCURRENCY`。                        |
| `PASEO_LOG_CONSOLE_LEVEL`            | 覆盖 `log.console.level`。                                                                             |
| `PASEO_LOG_CONSOLE_FORMAT`           | 覆盖 `log.console.format`（`json` 或 `pretty`）。                                                      |
| `PASEO_LOG_FILE_LEVEL`               | 覆盖 `log.file.level`。                                                                                |
| `PASEO_LOG_FILE_PATH`                | 覆盖 `log.file.path`。                                                                                 |
| `PASEO_LOG_FILE_ROTATE_SIZE`         | 在 daemon 配置解析中覆盖 `log.file.rotate.maxSize`。                                                   |
| `PASEO_LOG_FILE_ROTATE_COUNT`        | 在 daemon 配置解析中覆盖 `log.file.rotate.maxFiles`。                                                  |
| `PASEO_LOG_ROTATE_SIZE`              | 未设置 `log.file.rotate.maxSize` 时，作为进程管理器的日志轮转最大文件体积后备值（默认 `"10m"`）。      |
| `PASEO_LOG_ROTATE_COUNT`             | 未设置 `log.file.rotate.maxFiles` 时，作为进程管理器的日志轮转保留文件数后备值（默认 `3`）。           |
| `PASEO_LOG_LEVEL`、`PASEO_LOG`       | 旧版全局日志级别覆盖项（`PASEO_LOG_LEVEL` 优先于 `PASEO_LOG`）。                                       |
| `PASEO_LOG_FORMAT`                   | 旧版控制台日志格式覆盖项。                                                                             |
| `MCP_DEBUG`                          | 设为 `1` 以启用详细的内部 MCP 调试日志。                                                               |

### 语音与听写 {#speech-and-voice}

| 变量                                        | 覆盖项或行为                                                                                                                                                                |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PASEO_DICTATION_ENABLED`                   | 覆盖 `features.dictation.enabled`。                                                                                                                                         |
| `PASEO_DICTATION_STT_PROVIDER`              | 覆盖 `features.dictation.stt.provider`（`local` 或 `openai`）。                                                                                                             |
| `PASEO_DICTATION_LOCAL_STT_MODEL`           | 覆盖本地听写 STT 模型 ID。                                                                                                                                                  |
| `PASEO_DICTATION_LANGUAGE`                  | 覆盖听写 STT 语言（同时作为语音模式 STT 语言的后备项）。                                                                                                                    |
| `PASEO_VOICE_MODE_ENABLED`                  | 覆盖 `features.voiceMode.enabled`。                                                                                                                                         |
| `PASEO_VOICE_LLM_PROVIDER`                  | 覆盖 `features.voiceMode.llm.provider`。                                                                                                                                    |
| `PASEO_VOICE_STT_PROVIDER`                  | 覆盖 `features.voiceMode.stt.provider`（`local` 或 `openai`）。                                                                                                             |
| `PASEO_VOICE_TTS_PROVIDER`                  | 覆盖 `features.voiceMode.tts.provider`（`local` 或 `openai`）。                                                                                                             |
| `PASEO_VOICE_TURN_DETECTION_PROVIDER`       | 覆盖 `features.voiceMode.turnDetection.provider`（`local` 或 `openai`）。                                                                                                   |
| `PASEO_VOICE_LOCAL_STT_MODEL`               | 覆盖本地语音模式 STT 模型 ID。                                                                                                                                              |
| `PASEO_VOICE_LOCAL_TTS_MODEL`               | 覆盖本地语音模式 TTS 模型 ID。                                                                                                                                              |
| `PASEO_VOICE_LOCAL_TTS_SPEAKER_ID`          | 覆盖本地 TTS 的 `features.voiceMode.tts.speakerId`。                                                                                                                        |
| `PASEO_VOICE_LOCAL_TTS_SPEED`               | 覆盖本地 TTS 的 `features.voiceMode.tts.speed`。                                                                                                                            |
| `PASEO_VOICE_LANGUAGE`                      | 覆盖语音模式 STT 语言。                                                                                                                                                     |
| `PASEO_LOCAL_MODELS_DIR`                    | 覆盖 `providers.local.modelsDir`。                                                                                                                                          |
| `STT_MODEL`                                 | 覆盖 OpenAI STT 模型 ID（在 `api.openai.com` 上默认为 `"gpt-transcribe"`，在自定义基础 URL 上默认为 `"whisper-1"`）。                                                       |
| `STT_CONFIDENCE_THRESHOLD`                  | 覆盖 OpenAI STT 置信度阈值。                                                                                                                                                |
| `TTS_MODEL`                                 | 覆盖 OpenAI 兼容 TTS 模型 ID（默认 `"tts-1"`）。                                                                                                                            |
| `TTS_VOICE`                                 | 覆盖 OpenAI 兼容 TTS 声音（默认 `"alloy"`）。                                                                                                                               |
| `OPENAI_API_KEY`、`OPENAI_BASE_URL`         | 当站点配置与端点专用变量均未设置时，作为 OpenAI API 密钥和基础 URL 的后备值。不会被 `config.json` 中已保存的自定义 `baseUrl` 继承；自定义 URL 可省略密钥。                  |
| `OPENAI_STT_API_KEY`、`OPENAI_STT_BASE_URL` | 未在 `config.json` 中保存时，作为 OpenAI STT API 密钥和基础 URL 的后备值。不会被已保存的自定义 `baseUrl` 继承；自定义 URL 可省略密钥。                                      |
| `OPENAI_TTS_API_KEY`、`OPENAI_TTS_BASE_URL` | 未在 `config.json` 中保存时，作为 OpenAI 兼容 TTS API 密钥和基础 URL 的后备值。`api.openai.com` 托管 TTS 已停用，因此必须提供自定义的非 OpenAI URL；自定义 URL 可省略密钥。 |

### Hub CLI {#hub-cli}

| 变量                | 说明                                                                                                           |
| ------------------- | -------------------------------------------------------------------------------------------------------------- |
| `PASEO_HUB_URL`     | 未传入命令源或 `--hub` 时供 `paseo hub` 命令使用的 Hub 地址（无活跃存储登录时默认为 `https://hub.paseo.sh`）。 |
| `PASEO_HUB_API_KEY` | 未传入 `--api-key` 时供 `paseo hub` 命令使用的 API 密钥（优先于已保存的登录凭据）。                            |

### 注入的运行时上下文 {#injected-runtime-context}

由 daemon 自动设置到所启动的 Agent 进程与工作区终端中。

| 变量                          | 设置位置                        | 说明                                                                                                                       |
| ----------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `PASEO_AGENT_ID`              | Agent 进程                      | 运行中 Agent 会话的 ID。`paseo run`、`paseo send`、`paseo schedule`、`paseo heartbeat` 等 CLI 命令通过它识别调用方 Agent。 |
| `PASEO_WORKSPACE_ID`          | Agent 进程、终端与 `portScript` | 所属工作区的 ID。                                                                                                          |
| `PASEO_TERMINAL_ID`           | 工作区终端                      | 工作区终端会话的 ID，供终端活动钩子与进程清理使用。                                                                        |
| `PASEO_ACTIVITY_TOKEN`        | 工作区终端                      | 用于向 daemon 认证终端活动钩子回调的每终端令牌。                                                                           |
| `PASEO_TERMINAL_ACTIVITY_URL` | 工作区终端                      | 接收终端活动钩子事件的本地 daemon 端点。                                                                                   |
| `PASEO_HOOK_CLI`              | 工作区终端                      | 已安装的终端 Agent 钩子所调用的 `paseo` CLI 解析路径。                                                                     |
