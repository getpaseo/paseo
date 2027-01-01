---
title: CLI 命令
description: Paseo CLI 命令、参数、默认值与全局选项的完整参考。
nav: CLI 命令
order: 70
category: References
---

# CLI 命令

Paseo CLI 命令、子命令、参数与默认值的完整参考。关于目标解析、输出格式和多 Agent 脚本模式，请参阅 [CLI 指南](/docs/cli)。

## Agent {#agents}

:::entry[`paseo run <prompt>` — 创建并启动 Agent {#paseo-run}]
别名：`paseo agent run <prompt>`。使用初始任务创建 Agent，默认等待执行完成。

| 参数                                | 说明                                                                                                             |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `--provider <provider>`             | Agent Provider，或 `provider/model`（例如 `codex` 或 `codex/gpt-5.4`）。                                         |
| `--model <model>`                   | 本次运行使用的模型 ID。                                                                                          |
| `--thinking <id>`                   | 思考选项 ID。使用 `paseo provider models <provider> --thinking` 查看有效 ID。                                    |
| `--mode <mode>`                     | Provider 专属运行模式（例如 `plan`、`default`、`bypass`）。                                                      |
| `--title <title>`                   | 为 Agent 指定显示标题。                                                                                          |
| `--no-wait`                         | 不等待完成，立即返回。                                                                                           |
| `--workspace <id>`                  | 在已有工作区中运行。不能与 `--new-workspace` 同时使用。                                                          |
| `--new-workspace <local\|worktree>` | 显式为本次运行创建独立的 `local` 或 `worktree` 工作区。                                                          |
| `--worktree-mode <mode>`            | worktree 模式：`branch-off`、`checkout-branch` 或 `checkout-pr`。需要 `--new-workspace worktree`。               |
| `--worktree-slug <slug>`            | 托管 worktree 的路径 slug。需要 `--new-workspace worktree`。                                                     |
| `--new-branch <name>`               | `--worktree-mode branch-off` 时创建的新分支名。                                                                  |
| `--base <ref>`                      | `--worktree-mode branch-off` 的基础引用。裸分支名优先解析远端分支；传入 `refs/heads/<name>` 可基于本地提交创建。 |
| `--branch <name>`                   | `--worktree-mode checkout-branch` 使用的已有分支。                                                               |
| `--pr-number <n>`                   | `--worktree-mode checkout-pr` 使用的 PR 或变更请求编号。                                                         |
| `--forge <forge>`                   | 无法自动推断时，为 `--worktree-mode checkout-pr` 指定代码托管平台。                                              |
| `--image <path>`                    | 为初始提示词附加图片文件（可重复使用）。                                                                         |
| `--cwd <path>`                      | 工作目录，默认为当前目录。                                                                                       |
| `--env <key=value>`                 | 为 Agent 进程设置环境变量（可重复使用）。                                                                        |
| `--label <key=value>`               | 为 Agent 添加标签（可重复使用）。                                                                                |
| `--wait-timeout <duration>`         | 最长等待时间（例如 `30s`、`5m`、`1h`），默认无限制。                                                             |
| `--output-schema <schema>`          | 仅输出符合指定 Schema 文件路径或内联 JSON Schema 对象的 JSON。不能与 `--no-wait` 同时使用。                      |

**工作区选择优先级**：`--new-workspace`（不能与 `--workspace` 同时使用），其次是 `--workspace <id>`，其次是设置 `PASEO_AGENT_ID` 时调用方 Agent 所在的工作区（此时新 Agent 会成为其子 Agent），其次是 `PASEO_WORKSPACE_ID`，最后是为 `--cwd` 新建本地工作区。

`paseo run --no-wait --json` 返回 Agent ID 以及初始提示词的 `messageId`。使用这两个 ID 可在稍后获取该消息的回复。

```bash
paseo run --provider codex/gpt-5.4 "fix the flaky test"
paseo run --no-wait --workspace ws_123 "review the current diff"
paseo run --new-workspace worktree --worktree-mode branch-off --new-branch feat/auth --base origin/main "implement auth"
paseo run --output-schema schema.json "extract release notes"
```

:::

:::entry[`paseo ls` — 列出 Agent {#paseo-ls}]
别名：`paseo agent ls`。默认列出活跃工作区中未归档的 Agent。

| 参数                  | 说明                                                           |
| --------------------- | -------------------------------------------------------------- |
| `-a, --all`           | 包含已归档和后台 Agent，并增加 `BACKGROUND` 与 `ARCHIVED` 列。 |
| `-g, --global`        | 列出所有目录与工作区中的 Agent。                               |
| `--background`        | 包含后台 Agent 以及后台工作区中的 Agent。                      |
| `--label <key=value>` | 按精确标签键值对筛选（可重复使用）。                           |
| `--thinking <id>`     | 按思考选项 ID 筛选。                                           |

```bash
paseo ls
paseo ls -a -g --json
paseo ls --background --label team=core
```

:::

:::entry[`paseo send <id> [prompt]` — 向 Agent 发送消息 {#paseo-send}]
别名：`paseo agent send <id> [prompt]`。向已有 Agent 发送后续提示词；除非传入 `--no-wait`，否则最多等待 10 分钟直到完成。`[prompt]`、`--prompt` 和 `--prompt-file` 必须且只能提供其一。

| 参数                                   | 说明                                 |
| -------------------------------------- | ------------------------------------ |
| `--prompt <text>`                      | 通过参数内联提供消息文本。           |
| `--prompt-file <path>`                 | 从 UTF-8 文本文件读取消息。          |
| `--message-id <id>`                    | 用于投递重试去重的稳定 ID。          |
| `--image <path>`                       | 为消息附加图片文件（可重复使用）。   |
| `--behavior <queue\|steer\|interrupt>` | 运行中轮次的投递模式，默认值见下文。 |
| `--no-wait`                            | 不等待完成，立即返回。               |

需要重试的自动化任务应为每条逻辑消息分配一个稳定的 `--message-id`，并在每次重试时重复使用。daemon 按 Agent 和消息 ID 去重；使用相同 ID 发送不同内容会被拒绝。

`--no-wait --json` 始终返回 `messageId`。省略 `--message-id` 时，CLI 会生成一个 ID。消息 ID 不能为空。已完成的投递回执保留 14 天。

**`--behavior` 默认值**：

- 当设置了 `PASEO_AGENT_ID`（由 Agent 发送）时：默认为 `steer`，将消息接入当前运行轮次；若 Provider 不支持 steer，则回退为 `queue`。传入 `queue` 等待当前轮次结束，传入 `interrupt` 中断并替换为新轮次。
- 在人类终端中发送时：默认为 `interrupt`。传入 `steer` 接入当前轮次（若 Provider 不支持 steer 则回退为 `interrupt`），传入 `queue` 等待当前轮次结束。

```bash
paseo send abc123 "now run the tests"
paseo send abc123 --behavior queue --no-wait "follow up after this turn"
paseo send abc123 --message-id bgrun-build-173 --behavior queue --no-wait "build finished"
paseo send abc123 --prompt-file review.md --image screenshot.png
```

:::

:::entry[`paseo attach <id>` — 实时流式查看 Agent 输出 {#paseo-attach}]
别名：`paseo agent attach <id>`。打印 Agent 已有时间线并持续流式输出新事件，直到按下 `Ctrl+C`。`<id>` 支持完整 Agent ID 或无歧义前缀。传入 `--json` 时，以每行一条 JSON（NDJSON）输出时间线条目，并将状态提示输出到 stderr。

```bash
paseo attach abc123
paseo attach abc123 --json
```

:::

:::entry[`paseo logs <id>` — 查看 Agent 活动与时间线 {#paseo-logs}]
别名：`paseo agent logs <id>`。显示整理后的 Agent 时间线。`<id>` 支持完整 Agent ID 或无歧义前缀。

| 参数              | 说明                                                                           |
| ----------------- | ------------------------------------------------------------------------------ |
| `-f, --follow`    | 持续流式跟踪新时间线条目，直到按下 `Ctrl+C`。                                  |
| `--tail <n>`      | 仅显示最后 `n` 条记录。跟踪模式下默认为 `10`；单次读取模式省略时返回完整历史。 |
| `--filter <type>` | 按 `tools`、`text`、`errors`、`permissions` 或时间线类型子串筛选。             |
| `--since <time>`  | 仅显示指定时间戳及之后的记录（例如 `2026-01-01T00:00:00Z`）。                  |

传入 `--json` 时，单次模式返回 `{ agentId, items }`，跟踪模式输出 NDJSON。

```bash
paseo logs abc123 --tail 20
paseo logs abc123 -f --filter tools
```

:::

:::entry[`paseo wait <id>` — 等待 Agent 完成或获取消息回复 {#paseo-wait}]
别名 `paseo agent wait <id>`。默认等待 Agent 变为 `idle`、请求权限、出错或达到 `--timeout`。在 `idle` 或 `timeout` 时会附带最近 5 条活动预览。

| 参数                   | 说明                                                                                                          |
| ---------------------- | ------------------------------------------------------------------------------------------------------------- |
| `--message-id <id>`    | 获取处理指定消息的轮次结果。                                                                                  |
| `--timeout <duration>` | 最长等待时间，支持秒数或时长（如 `60`、`30s`、`5m`）。按消息等待时默认为 10 分钟，按 Agent 等待时默认无上限。 |

按消息等待时，JSON 包含 `agentId`、`messageId`、`turnId`、`status`、`reply`、`sharedTurn`、`permission` 和 `error`。请使用发送时的消息 ID。`turnId` 仅供参考。

| 状态         | 含义                                                                                                                                                                                                                                         |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `queued`     | 消息已保存，尚未开始。如果队列需要另一条提示词才能继续，命令会立即返回，并在 `error` 中说明原因。                                                                                                                                            |
| `running`    | 等待结束时，消息正在投递或轮次仍在运行。                                                                                                                                                                                                     |
| `permission` | 轮次正在等待权限。处理 `permission` 后可以继续等待。                                                                                                                                                                                         |
| `completed`  | 轮次已结束。`reply` 为最后一条助手消息，没有回复时为 `null`。如果回退移除了该条回复，`reply` 为 `null`，`error` 会说明原因。                                                                                                                 |
| `failed`     | 轮次失败或消息未能开始。`error` 包含原因。                                                                                                                                                                                                   |
| `canceled`   | 轮次被中断，或消息未投递便离开队列。                                                                                                                                                                                                         |
| `unknown`    | Daemon 有该消息的记录，但无法验证其结果。如果对话历史未能保存，`reply` 为 `null`，`error` 会说明原因；如果 Daemon 也无法保存该消息的结果，`error` 则为 `null`。`/goal pause` 等在轮次之外执行的命令也会返回此状态，并在 `error` 中说明原因。 |
| `not_found`  | Daemon 未在此 Agent 中找到该消息 ID。发送请求仍可能在传输中。                                                                                                                                                                                |

批量处理或追加到同一轮次的消息会得到相同的回复，且 `sharedTurn` 为 `true`。长回复沿用时间线的约 256 KiB 上限及截断标记。失败或中断时，部分输出可通过 `paseo logs` 查看。`completed` 表示轮次已结束，任务是否成功和后台工作是否完成需另行确认。

已完成的结果可在重启与归档后读取。重启时还在运行的消息会返回 `unknown`。如果发送响应丢失，请按原 ID 查询。收到 `not_found` 时，可以用相同的 ID 和内容重试。收到 `unknown` 时，请勿自动重发。Agent ID 无法解析时，命令会报错退出。

```bash
paseo wait abc123
paseo wait abc123 --message-id bgrun-build-173 --timeout 300 --json
```

:::

:::entry[`paseo inspect <id>` — 查看 Agent 详情 {#paseo-inspect}]
别名：`paseo agent inspect <id>`。输出 Agent 的详细元数据：ID、名称、Provider、模型、思考选项、状态、归档状态、模式、`cwd`、时间戳、最近一次 token 用量与费用、能力集、可用模式、待处理权限、worktree 及父 Agent ID。

```bash
paseo inspect abc123
paseo inspect abc123 --json
```

:::

:::entry[`paseo stop [id]` — 中断运行中的 Agent {#paseo-stop}]
别名：`paseo agent stop [id]`。中断运行中 Agent 的当前轮次；对空闲 Agent 无操作。必须提供 `[id]`、`--all` 或 `--cwd` 之一。

| 参数           | 说明                                                 |
| -------------- | ---------------------------------------------------- |
| `--all`        | 中断主机上所有未归档的运行中 Agent。                 |
| `--cwd <path>` | 中断 `<path>` 及其子目录中所有未归档的运行中 Agent。 |

```bash
paseo stop abc123
paseo stop --cwd ~/dev/my-app
paseo stop --all
```

:::

:::entry[`paseo archive <id>` — 归档 Agent {#paseo-archive}]
别名：`paseo agent archive <id>`。软删除 Agent 并将其移出活跃列表。`<id>` 支持 ID、前缀或名称。对运行中的 Agent 默认返回 `AGENT_RUNNING`，除非传入 `--force`。

| 参数      | 说明                               |
| --------- | ---------------------------------- |
| `--force` | 先中断运行中的轮次，再归档 Agent。 |

```bash
paseo archive abc123
paseo archive abc123 --force
```

:::

:::entry[`paseo delete [id]` — 永久删除 Agent {#paseo-delete}]
别名：`paseo agent delete [id]`。若 Agent 正在运行则先中断，然后从 daemon 历史记录中永久删除。必须提供 `[id]`、`--all` 或 `--cwd` 之一。

| 参数           | 说明                                                         |
| -------------- | ------------------------------------------------------------ |
| `--all`        | 删除主机上的所有 Agent（包含已归档 Agent）。                 |
| `--cwd <path>` | 删除 `<path>` 及其子目录中的所有 Agent（包含已归档 Agent）。 |

```bash
paseo delete abc123
paseo delete --cwd ~/dev/my-app
```

:::

:::entry[`paseo import <id>` — 导入 Provider 会话 {#paseo-import}]
别名：`paseo agent import <id>`。将已有的 Provider 会话或线程 ID 导入为 Paseo Agent。

| 参数                    | 说明                                                   |
| ----------------------- | ------------------------------------------------------ |
| `--provider <provider>` | Agent Provider ID（必填）。                            |
| `--cwd <path>`          | 需要工作目录的 Provider 所使用的路径，默认为当前目录。 |
| `--label <key=value>`   | 为导入的 Agent 添加标签（可重复使用）。                |

```bash
paseo import --provider codex --cwd ~/dev/my-app thread_01abc
```

:::

:::entry[`paseo agent <open|mode|reload|detach|update>` — 高级 Agent 操作 {#paseo-agent}]
管理更多 Agent 生命周期操作。`paseo agent` 同样提供所有顶层 Agent 命令的子命令别名（`ls`、`run`、`import`、`attach`、`logs`、`stop`、`delete`、`send`、`inspect`、`wait`、`archive`）。

| 子命令                         | 参数与行为                                                                                                                                                                   |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `paseo agent open <agent-id>`  | 在 Paseo Desktop 中打开已有 Agent。`--server <server-id>` 覆盖本地 daemon 的服务器 ID。                                                                                      |
| `paseo agent mode <id> [mode]` | 切换 Agent 运行模式。传入 `--list` 仅列出可用模式而不修改。                                                                                                                  |
| `paseo agent reload <id>`      | 重启 Agent 底层 Provider 进程（支持 ID、前缀或名称）。                                                                                                                       |
| `paseo agent detach <id>`      | 将子 Agent 设为独立 Agent，不中断也不移动（支持 ID、前缀或名称）。                                                                                                           |
| `paseo agent update <id>`      | 更新元数据（`--name <name>`、`--label <label>`，可重复或以逗号分隔）或运行时思考级别（`--thinking <id>`）。不要在同一次调用中将 `--thinking` 与 `--name` 或 `--label` 混用。 |

```bash
paseo agent open abc123
paseo agent mode abc123 --list
paseo agent mode abc123 plan
paseo agent reload abc123
paseo agent detach abc123
paseo agent update abc123 --name "API refactor" --label area=api
paseo agent update abc123 --thinking high
```

:::

## 工作区、项目与脚本 {#workspaces-projects-and-scripts}

:::entry[`paseo workspace <create|ls|rename|archive|setup>` — 管理工作区 {#paseo-workspace}]
创建、列出、重命名、初始化并归档工作区。

| 子命令                                          | 说明                                                      |
| ----------------------------------------------- | --------------------------------------------------------- |
| `paseo workspace create`                        | 使用托管目录、本地目录或 git worktree 创建工作区。        |
| `paseo workspace ls`                            | 列出活跃工作区。传入 `--background` 同时包含后台工作区。  |
| `paseo workspace rename <workspace-id> [title]` | 设置工作区标题，或传入 `--reset` 恢复为分支名或目录名。   |
| `paseo workspace archive <workspace-id>`        | 归档工作区及其会话。传入 `--force` 忽略归档警告强制执行。 |
| `paseo workspace setup <workspace-id>`          | 批准并运行该工作区的初始化设置。                          |

**`workspace create` 参数**：

| 参数                                     | 说明                                                                                                                |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `--isolation <local\|worktree\|managed>` | 工作区隔离方式。省略 `--path`、`--project` 和所有 worktree 参数时默认为 `managed`；指定其中任意一项时必须显式传入。 |
| `--path <path>`                          | 本地目录或源 git 仓库路径（默认当前目录）。使用 `--isolation managed` 时禁止传入。                                  |
| `--project <id>`                         | 归属的已有项目 ID。使用 `--isolation managed` 时禁止传入。                                                          |
| `--title <title>`                        | 用户可见的工作区标题。                                                                                              |
| `--mode <mode>`                          | worktree 模式：`branch-off`（默认）、`checkout-branch` 或 `checkout-pr`。需要 `--isolation worktree`。              |
| `--worktree-slug <slug>`                 | 托管 worktree 的路径 slug。需要 `--isolation worktree`。                                                            |
| `--new-branch <name>`                    | `--mode branch-off` 时创建的新分支名。                                                                              |
| `--base <ref>`                           | `--mode branch-off` 的基础引用。裸分支名优先解析远端分支；传入 `refs/heads/<name>` 可基于本地提交创建。             |
| `--branch <name>`                        | `--mode checkout-branch` 使用的已有分支（该模式下必填）。                                                           |
| `--pr-number <n>`                        | `--mode checkout-pr` 使用的 PR 或变更请求编号（该模式下必填）。                                                     |
| `--forge <forge>`                        | `--mode checkout-pr` 的代码托管平台（默认继承源仓库）。                                                             |
| `--background`                           | 在默认列表和侧边栏中隐藏工作区。可见性在创建时固定。                                                                |
| `--no-background`                        | 强制创建可见工作区，而不继承调用方 Agent 的后台属性。                                                               |

```bash
paseo workspace create
paseo workspace create --isolation local --path ~/dev/my-app --title main
paseo workspace create --isolation worktree --path ~/dev/my-app --mode branch-off --new-branch feat/auth --base origin/main
paseo workspace ls --background
paseo workspace rename ws_123 "Auth rework"
paseo workspace archive ws_123
```

:::

:::entry[`paseo project <create|ls|rename|delete>` — 管理项目 {#paseo-project}]
在选定 daemon 上注册和管理项目根目录。

| 子命令                                     | 参数与行为                                                                                                                                                             |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `paseo project create [path]`              | 将目录注册为项目。默认为当前目录（配合 `--host` 时请提供目标 daemon 本机可访问的路径）。                                                                               |
| `paseo project ls`                         | 列出 daemon 已知的所有项目。                                                                                                                                           |
| `paseo project rename <project-id> [name]` | 设置自定义项目显示名称，或传入 `--reset` 恢复为目录名。                                                                                                                |
| `paseo project delete <project-id>`        | 归档其活跃工作区、清理 Paseo 托管的 worktree 并移除项目记录，不删除项目目录本身。若工作区存在警告且未传入 `--force`，会以状态码 `1` 和 `PROJECT_REMOVE_BLOCKED` 退出。 |

```bash
paseo project create ~/dev/my-app
paseo project ls
paseo project rename prj_0123456789abcdef "My app"
paseo project delete prj_0123456789abcdef --force
```

:::

:::entry[`paseo clone <repo>` — 克隆仓库并注册为工作区 {#paseo-clone}]
将 GitHub `owner/repo` 简写或完整 git 远端 URL 克隆到目标父目录，并将其注册为 Paseo 工作区。

| 参数                      | 说明                                 |
| ------------------------- | ------------------------------------ |
| `--dir <path>`            | 克隆目标的父目录（必填）。           |
| `--protocol <https\|ssh>` | 使用 `owner/repo` 简写时的传输协议。 |

```bash
paseo clone getpaseo/paseo --dir ~/dev --protocol ssh
```

:::

:::entry[`paseo script <ls|start|stop>` — 管理工作区脚本 {#paseo-script}]
列出、启动和停止工作区 `paseo.json` 中配置的脚本与服务。

| 子命令                      | 说明                                                                                                 |
| --------------------------- | ---------------------------------------------------------------------------------------------------- |
| `paseo script ls`           | 列出已配置脚本及其生命周期、受管终端 ID、服务端口、本地 URL（`http://localhost:<port>`）和健康状态。 |
| `paseo script start <name>` | 通过 Paseo 受管启动器启动指定脚本。                                                                  |
| `paseo script stop <name>`  | 通过受管终端停止正在运行的脚本。                                                                     |

**共享选择参数**：

| 参数                         | 说明                                                  |
| ---------------------------- | ----------------------------------------------------- |
| `--cwd <path>`               | 工作区目录，默认为当前目录。                          |
| `--workspace <workspace-id>` | 显式指定工作区 ID（当同一目录存在多个工作区时必填）。 |

```bash
paseo script ls --workspace ws_123
paseo script start web
paseo script stop web
```

:::

:::entry[`paseo terminal <ls|create|kill|capture|send-keys>` — 管理工作区终端 {#paseo-terminal}]
创建、列出、读取、操控并终止工作区作用域的 PTY 终端。

| 子命令                                             | 参数与行为                                                                                                                             |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `paseo terminal ls`                                | 列出终端。`--all` 列出主机上的全部终端（与 `--cwd`、`--workspace` 互斥）；`--workspace <id>` 按工作区筛选；`--cwd <path>` 按目录筛选。 |
| `paseo terminal create`                            | 创建终端。`--workspace <id>` 指定所属工作区；`--cwd <path>` 指定进程工作目录（默认工作区目录）；`--name <name>` 指定终端名称。         |
| `paseo terminal kill <terminal-id>`                | 按 ID、ID 前缀或名称终止终端。                                                                                                         |
| `paseo terminal capture <terminal-id>`             | 抓取终端输出行。`--start <n>`、`--end <n>`、`-S, --scrollback`（从滚动缓冲区开头抓取）、`--ansi`（保留 ANSI 转义序列）、`--json`。     |
| `paseo terminal send-keys <terminal-id> <keys...>` | 发送按键标记（如 `Enter`、`C-c`、`Up`）或文本。`-l, --literal` 按字面发送原始文本而不解析特殊按键；`--json`。                          |

```bash
paseo terminal create --workspace ws_123 --name Development
paseo terminal send-keys term_1 -l "npm test"
paseo terminal send-keys term_1 Enter
paseo terminal capture term_1 --scrollback
paseo terminal kill term_1
```

:::

## 定时任务与 Heartbeat {#schedules-and-heartbeats}

:::entry[`paseo schedule <create|ls|inspect|logs|pause|resume|run-once|update|delete>` — 管理定时任务 {#paseo-schedule}]
管理每次运行都启动新 Agent 的周期性 cron 定时任务。默认在每次运行结束后归档其运行工作区；向 `create` 或 `update` 传入 `--no-archive-on-finish` 可[保留后续运行工作区](/docs/schedules#keep-run-workspaces)处于活跃状态（对应应用中的 **Archive on finish** 选项）。

| 子命令                           | 说明                                                                    |
| -------------------------------- | ----------------------------------------------------------------------- |
| `paseo schedule create <prompt>` | 创建新 Agent 定时任务。                                                 |
| `paseo schedule ls`              | 列出新 Agent 定时任务。传入 `--all` 同时包含面向已有 Agent 的定时任务。 |
| `paseo schedule inspect <id>`    | 查看定时任务配置与运行摘要。                                            |
| `paseo schedule logs <id>`       | 查看定时任务的近期运行记录与输出。                                      |
| `paseo schedule pause <id>`      | 暂停活跃中的定时任务。                                                  |
| `paseo schedule resume <id>`     | 恢复已暂停的定时任务。                                                  |
| `paseo schedule run-once <id>`   | 立即手动触发一次运行，不影响原有周期。                                  |
| `paseo schedule update <id>`     | 原地更新已有定时任务。                                                  |
| `paseo schedule delete <id>`     | 永久删除定时任务。                                                      |

**`schedule create` 与 `schedule update` 参数**：

| 参数                      | 适用子命令         | 说明                                                                     |
| ------------------------- | ------------------ | ------------------------------------------------------------------------ |
| `--every <duration>`      | `create`、`update` | 兼容 cron 的周期预设（例如 `5m`、`1h`），会编译为五字段 cron。           |
| `--cron <expr>`           | `create`、`update` | 五字段 cron 表达式。                                                     |
| `--timezone <iana>`       | `create`、`update` | cron 周期使用的 IANA 时区（默认 `UTC`）。在 `update` 中需搭配 `--cron`。 |
| `--name <name>`           | `create`、`update` | 定时任务名称；在 `update` 中传入空字符串可清除名称。                     |
| `--prompt <text>`         | `update`           | 替换定时任务提示词。                                                     |
| `--provider <provider>`   | `create`、`update` | Provider，或 `provider/model`（例如 `codex/gpt-5.4`）。                  |
| `--model <model>`         | `update`           | 新 Agent 目标的模型 ID。                                                 |
| `--mode <mode>`           | `create`、`update` | Provider 专属运行模式。                                                  |
| `--thinking <id>`         | `create`           | 新 Agent 运行的思考选项 ID。                                             |
| `--cwd <path>`            | `create`、`update` | 工作目录（默认当前目录；配合 `--host` 时必填）。                         |
| `--run-now`               | `create`           | 创建时立即启动一次运行。                                                 |
| `--archive-on-finish`     | `create`、`update` | 每次运行结束后归档其工作区（默认）。                                     |
| `--no-archive-on-finish`  | `create`、`update` | 保持每次运行的工作区与 Agent 活跃（关闭 **Archive on finish**）。        |
| `--max-runs <n>`          | `create`、`update` | 最大运行次数。                                                           |
| `--no-max-runs`           | `update`           | 清除最大运行次数限制。                                                   |
| `--expires-in <duration>` | `create`、`update` | 相对过期时长（例如 `10h`）。                                             |
| `--no-expires-in`         | `update`           | 清除过期时间。                                                           |

```bash
paseo schedule create --every 30m --name overnight-refactor --provider codex/gpt-5.4 --cwd ~/dev/my-app --max-runs 16 --expires-in 10h "Continue the refactor."
paseo schedule create --cron "0 9 * * 1-5" --timezone America/New_York --no-archive-on-finish --cwd ~/dev/my-app "Triage overnight CI failures."
paseo schedule update sched_123 --every 10m --no-max-runs
```

:::

:::entry[`paseo heartbeat <create|update|delete>` — 管理 Agent Heartbeat {#paseo-heartbeat}]
创建、更新或删除向调用方 Agent 自身会话发送的周期性 cron 提示词。需要 `PASEO_AGENT_ID`（必须在 Paseo Agent 内部运行）。heartbeat 必须使用原始五字段 `--cron` 表达式，不支持 `--every`。

| 子命令                            | 参数与行为                                                                                                   |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `paseo heartbeat create <prompt>` | `--cron <expr>`（必填）、`--timezone <iana>`、`--name <name>`、`--max-runs <n>`、`--expires-in <duration>`。 |
| `paseo heartbeat update <id>`     | `--cron <expr>`（必填）、`--timezone <iana>`。仅更改周期，目标与提示词保持不变。                             |
| `paseo heartbeat delete <id>`     | 删除属于调用方 Agent 的 heartbeat。                                                                          |

```bash
paseo heartbeat create --cron "*/20 * * * *" --name build-watch "Check CI status and report blockers."
paseo heartbeat update hb_123 --cron "*/10 * * * *"
paseo heartbeat delete hb_123
```

:::

## Daemon 与服务 {#daemon-and-server}

:::entry[`paseo onboard` — 运行首次引导配置 {#paseo-onboard}]
运行首次设置、保存配置、启动本地 daemon（若已在运行则重载配置）并打印配对说明。直接执行 `paseo`（或 `paseo --relay` / `paseo --no-relay`）会调用 `paseo onboard`。执行 `paseo <directory>` 则会在该目录打开 Paseo Desktop。仅限本地操作（拒绝 `--host`）。

| 参数                             | 说明                                                                                                                                                                                                                |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--home <path>`                  | 本地 daemon 主目录（默认 `~/.paseo`）。                                                                                                                                                                             |
| `--listen <listen>`              | 监听目标（`host:port`、端口号或 Unix socket 路径）。与 `--port` 互斥。                                                                                                                                              |
| `--port <port>`                  | 监听的 TCP 端口（默认 `6767`）。与 `--listen` 互斥。                                                                                                                                                                |
| `--relay`                        | 无需确认直接启用中继连接。                                                                                                                                                                                          |
| `--no-relay`                     | 禁用中继连接并跳过配对输出。                                                                                                                                                                                        |
| `--no-mcp`                       | 将旧版 `daemon.mcp.enabled` 设为 `false`。如果 `daemon.tools.enabled` 已显式设为 `true`，该选项不会覆盖它（请直接设置 `daemon.tools.enabled: false`）。不会禁用外部 HTTP MCP 服务器（`daemon.mcpServer.enabled`）。 |
| `--hostnames <hosts>`            | 允许的主机名列表（逗号分隔，例如 `"myhost,.example.com"`，或 `"true"` 允许全部）。                                                                                                                                  |
| `--timeout <seconds>`            | 等待 daemon 就绪的最长时间（默认 `600`）。                                                                                                                                                                          |
| `--voice <ask\|enable\|disable>` | 语音功能配置模式（默认 `ask`；非 TTY 默认禁用）。                                                                                                                                                                   |

```bash
paseo onboard --port 6767 --no-relay
paseo ~/dev/my-app
```

:::

:::entry[`paseo daemon <start|run|stop|status|restart|reload|pair|config|set-password>` — 管理 Daemon {#paseo-daemon}]
控制本地与远程 Paseo daemon。顶层别名包括 `paseo start`、`paseo status`、`paseo restart`、`paseo reload` 和 `paseo pair`（顶层 `paseo run` 与 `paseo stop` 仍为 Agent 操作）。

| 子命令                                  | 作用域             | 参数与行为                                                                                                                                                                                                                                                                                  |
| --------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `paseo daemon start`                    | 仅本地（`--home`） | 根据 `config.json` 在后台启动受管 daemon。忽略继承的 daemon 配置环境变量覆盖（如 `PORT`、`PASEO_LISTEN`、中继、语音和 Web UI）。`--timeout <seconds>` 设置就绪超时（默认 `600`）。                                                                                                          |
| `paseo daemon run`                      | 仅本地（`--home`） | 在前台运行部署模式的 daemon，接受 `PASEO_LISTEN`、`PASEO_RELAY_ENABLED` 等环境变量覆盖。若已有活跃 supervisor，返回 `already_running`。                                                                                                                                                     |
| `paseo daemon stop`                     | 本地或 `--host`    | 停止 daemon。`--timeout <seconds>`（默认 `15`）、`--force`（仅本地 `--home`，允许强制清理进程树，不可与 `--keep-terminals` 组合）、`--keep-terminals`（保留终端供下次启动接管）、`--kill-timeout <seconds>`（默认 `3`）。                                                                   |
| `paseo daemon status`                   | 本地或 `--host`    | 报告本地 supervisor 状态、已发布端点、配置监听地址、RPC 可达性及中继的实时连接状态。                                                                                                                                                                                                        |
| `paseo daemon restart`                  | 本地或 `--host`    | 请求现有 supervisor 重启 worker 进程并保留原启动参数。`--timeout <seconds>`（默认 `600`）、`--kill-terminals`（重启时关闭所有终端而非保留）。                                                                                                                                               |
| `paseo daemon reload`                   | 本地或 `--host`    | 校验并热加载运行时安全的 `config.json` 变更，不重启 daemon。报告 `appliedPaths`、`restartRequiredPaths` 与 `overrideControlledPaths`。                                                                                                                                                      |
| `paseo daemon pair`                     | 本地或 `--host`    | 打印配对二维码、链接与中继连接 URI。中继关闭时返回 `RELAY_DISABLED`，除非传入 `--relay`。                                                                                                                                                                                                   |
| `paseo daemon config <get\|set\|unset>` | 仅本地（`--home`） | 读写 `config.json` 并在 daemon 运行时自动重载：`get [path]`、`set <path> <value>`（`--string` 按字面字符串写入）、`unset <path>`。`get` 会脱敏敏感字段。中继地址保存为 `host:port`；运行中的 daemon 从环境变量读取的[中继设置](/docs/server/remote-access#use-your-own-relay)会被拒绝修改。 |
| `paseo daemon set-password`             | 仅本地（`--home`） | 交互式设置或更改主机密码；传入 `--remove` 移除密码。访问控制保持原状。                                                                                                                                                                                                                      |

```bash
paseo daemon config set daemon.listen 127.0.0.1:6799 --home ~/paseo-test
paseo daemon start --home ~/paseo-test
PASEO_LISTEN=127.0.0.1:6799 PASEO_RELAY_ENABLED=false paseo daemon run --home ~/paseo-test
paseo daemon reload
paseo daemon restart --kill-terminals
paseo daemon stop --keep-terminals
paseo daemon pair --relay
```

:::

## 已连接主机与访问控制 {#connected-hosts-and-access}

:::entry[`paseo host <ls|add|inspect|update|enable|disable|rm>` — 管理已连接主机 {#paseo-host}]
管理选定 daemon 上保存的远程 daemon 连接。所有目标按 `registrationId` 寻址，而非标签。JSON 输出不会包含连接凭据。

| 子命令                                 | 参数与行为                                                                                                                                                                               |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `paseo host ls`                        | 列出已保存的主机注册记录，包含已禁用和失败条目。                                                                                                                                         |
| `paseo host add <connection>`          | 保存主机连接（TCP/`host:port`、`ws://`/`wss://`、socket/管道、`ssh://` 或中继/配对 URL）。`--label <name>`、`--meta <key=value>`（可重复使用）。                                         |
| `paseo host inspect <registration-id>` | 显示脱敏后的连接详情、状态与恢复指引。                                                                                                                                                   |
| `paseo host update <registration-id>`  | 更新注册信息：`--label <name>`、`--connection <connection>`、`--replace-identity`（接受变更后的目标身份）、`--meta <key=value>`（可重复，覆盖指定键）、`--remove-meta <key>`（可重复）。 |
| `paseo host enable <registration-id>`  | 启用已禁用的主机注册。                                                                                                                                                                   |
| `paseo host disable <registration-id>` | 禁用主机注册而不删除。                                                                                                                                                                   |
| `paseo host rm <registration-id>`      | 删除已保存的注册记录。该主机上运行中的 Agent 和工作区会继续运行。                                                                                                                        |

```bash
paseo host add 'ssh://deploy@build-box' --label build-box --meta team=infra
paseo host ls --json
paseo host update hst_123 --connection 'ssh://deploy@new-box' --replace-identity
paseo host rm hst_123
```

:::

:::entry[`paseo access <status|enable|disable|require-relay-invites|invite|ls|revoke>` — 管理访问控制 {#paseo-access}]
开启或关闭访问控制，并管理账号、已登录设备和一次性邀请。既支持连接运行中的 daemon，也支持在本地 daemon 停止时直接操作 `paseo.db`。

| 子命令                               | 参数与行为                                                                                                                                                                                  |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `paseo access status`                | 显示访问控制是否开启、仅限邀请的中继是否开启，以及你当前的账号身份。                                                                                                                        |
| `paseo access enable`                | 要求所有远程路由使用已保存的登录、邀请或主机密码。同时开启仅限邀请的中继。                                                                                                                  |
| `paseo access disable`               | 允许直接连接无需登录。仅限邀请的中继保持开启；如果设置了主机密码，仍需要密码。                                                                                                              |
| `paseo access require-relay-invites` | 开启仅限邀请的中继，直连保持原状。无法撤销。                                                                                                                                                |
| `paseo access invite`                | 创建一次性邀请。`--account <name>` 邀请新成员；`--add-device <accountId>` 为已有账号添加设备；`--role <collaborator\|owner>`（默认 `collaborator`）；`--expires <duration>`（默认 `24h`）。 |
| `paseo access ls`                    | 列出账号（角色为 `owner`、`collaborator` 或 `service`）、已登录设备和待使用邀请。                                                                                                           |
| `paseo access revoke <id>`           | 移除账号（`acc_`）、登出设备（`cred_`）或撤销邀请（`inv_`），并立即断开对应活跃会话。                                                                                                       |

```bash
paseo access enable
paseo access invite --account Alex --role collaborator --expires 1h
paseo access invite --add-device owner
paseo access ls
paseo access revoke cred_123
```

:::

:::entry[`paseo permit <ls|allow|deny>` — 管理权限请求 {#paseo-permit}]
列出、批准或拒绝来自 Agent 的待处理工具权限请求。

| 子命令                                | 参数与行为                                                                                                            |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `paseo permit ls`                     | 列出所有 Agent 的待处理权限请求。                                                                                     |
| `paseo permit allow <agent> [req_id]` | 批准请求。`--all` 批准 `<agent>` 的全部待处理请求；`--input <json>` 传入修改后的工具输入参数。                        |
| `paseo permit deny <agent> [req_id]`  | 拒绝请求。`--all` 拒绝 `<agent>` 的全部待处理请求；`--message <msg>` 提供拒绝原因；`--interrupt` 在拒绝后停止 Agent。 |

```bash
paseo permit ls
paseo permit allow abc123 --all
paseo permit deny abc123 req_456 --message "Do not push directly" --interrupt
```

:::

## Provider、用量与插件 {#providers-usage-and-plugins}

:::entry[`paseo provider <ls|models|diagnostic>` — 检查 Agent Provider {#paseo-provider}]
检查已配置的 Agent Provider、可用模型和 daemon 运行环境诊断。

| 子命令                                 | 参数与行为                                                                                             |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `paseo provider ls`                    | 列出已配置的 Provider 及其可用状态。                                                                   |
| `paseo provider models <provider>`     | 列出指定 Provider 的可用模型。传入 `--thinking` 同时显示每个模型的思考选项 ID。                        |
| `paseo provider diagnostic <provider>` | 报告配置的命令、daemon `PATH` 与 shell、匹配到的二进制文件、解析路径、版本、模型数量及 Provider 状态。 |

```bash
paseo provider ls
paseo provider models codex --thinking
paseo provider diagnostic claude --json
```

:::

:::entry[`paseo usage [ls|inspect]` — 查看账号用量报告 {#paseo-usage}]
显示主机用量源上报的账号配额与余额。直接执行 `paseo usage` 等同于 `paseo usage ls`。除非传入 `--refresh`，否则使用主机的 5 分钟缓存。

| 子命令                            | 参数与行为                                                                                                                       |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `paseo usage ls`                  | 列出账号用量报告。`--agent <id>` 选择该 Agent 关联的账号配额（而非该 Agent 的 token 消耗）；`--refresh` 跳过缓存。               |
| `paseo usage inspect <report-id>` | 按精确的不透明 Report ID 显示完整报告，包括重置时间、余额、套餐详情和登录错误。`--refresh` 跳过缓存。不能与 `--agent` 组合使用。 |

```bash
paseo usage
paseo usage ls --agent abc123 --refresh
paseo usage inspect claude:default --json
```

:::

:::entry[`paseo plugin <init|ls|logs|install|update|reload|enable|disable|require|unrequire|remove>` — 管理插件 {#paseo-plugin}]
在 daemon 上脚手架创建并管理受信任、非沙盒运行的插件。`install` 的别名为 `add`。

| 子命令                          | 参数与行为                                                                                                                                                                                                                                                                                                     |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `paseo plugin init <directory>` | 创建可类型检查的本地插件模板。`--id <id>` 设置清单 ID（默认目录名）；`--server-only` 仅生成服务端插件，不包含客户端 UI 和 React 依赖。                                                                                                                                                                         |
| `paseo plugin ls [id]`          | 列出已配置插件（或按 ID 查看单个插件），不访问远端源。                                                                                                                                                                                                                                                         |
| `paseo plugin logs <id>`        | 显示插件最近的 daemon 侧 stdout 与 stderr 日志。                                                                                                                                                                                                                                                               |
| `paseo plugin install <source>` | 别名 `add`。信任并从插件仓库（`owner/slug`）、本地目录（`./plugin`）、Git（`git:owner/repo` 或 URL，可加 `:subdir`）或 `npm:` 安装。`--id <id>` 覆盖运行时 ID；`--ref <ref>` 指定 Git 引用；`--path <path>` 指定子目录。`--require` 同时将安装的插件设为[必需插件](/docs/reference/plugins#required-plugins)。 |
| `paseo plugin update [id]`      | 检查并应用更新。`--all` 检查所有插件；`--check` 仅展示可用更新；`--yes` 跳过确认直接应用；`--ref <ref>` 应用指定 Git 引用；`--version <version>` 应用指定 npm 版本、标签或范围。                                                                                                                               |
| `paseo plugin reload <id>`      | 停止并重启插件，排队等待未完成的插件操作。                                                                                                                                                                                                                                                                     |
| `paseo plugin enable <id>`      | 启用已禁用的插件。                                                                                                                                                                                                                                                                                             |
| `paseo plugin disable <id>`     | 禁用插件，但保留配置。                                                                                                                                                                                                                                                                                         |
| `paseo plugin require <id>`     | 将插件标记为 daemon 启动和运行所必需。daemon 停止时传入 `--offline` 可直接编辑本地 `config.json`。                                                                                                                                                                                                             |
| `paseo plugin unrequire <id>`   | 取消插件的必需标记。本地 daemon 停止时可传入 `--offline`。                                                                                                                                                                                                                                                     |
| `paseo plugin remove <id>`      | 从 daemon 移除插件配置。                                                                                                                                                                                                                                                                                       |

```bash
paseo plugin init ./my-plugin --server-only
paseo plugin install owner/slug
paseo plugin install owner/slug --require
paseo plugin update --all --check
paseo plugin require my-plugin --offline
```

:::

:::entry[`paseo auth <ls|login|start|observe|input|cancel|disconnect|revoke>` — 管理插件认证来源 {#paseo-auth}]
在选定主机上登录、观察和断开插件[认证来源](/docs/reference/plugins#authentication-sources)。该流程独立于 Agent Provider 和 daemon 配对。同一次登录流程中的所有命令必须保持相同的目标与 `PASEO_HOME`，因为 `PASEO_HOME/cli-client-id` 负责标识尝试的所有权。

| 子命令                              | 参数与行为                                                                                                                                                                    |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `paseo auth ls`                     | 列出认证来源、方法 ID、状态及环境变量覆盖（`via: "env_override"`、`envKey`）。                                                                                                |
| `paseo auth login <source-id>`      | 交互式登录。`--method <method-id>` 指定登录方法；`--no-open` 不自动打开浏览器链接并将流程标记为无界面客户端（`isLocalClient: false`）。按 Ctrl-C 请求取消并以 `130` 退出。    |
| `paseo auth start <source-id>`      | 异步启动登录尝试并立即返回凭证。`--method <method-id>`。                                                                                                                      |
| `paseo auth observe <attempt-id>`   | 返回当前尝试快照与下一步命令。传入 `--wait` 等待完成（非交互式调用方需要提供输入时以退出码 `2` 返回；在人工终端上恢复交互式输入）。                                           |
| `paseo auth input <attempt-id>`     | 提交提示输入（上限 16384 个字符，移除末尾一个换行符）。`--prompt <prompt-id>`（必填），并搭配 `--file <path>`（UTF-8 文件）或 `--stdin`（管道）。切勿将密钥作为位置参数传入。 |
| `paseo auth cancel <attempt-id>`    | 请求取消。返回 `cancelled`、`terminal` 或 `too_late`（一旦主机准许保存凭据，取消返回退出码 `2`）。                                                                            |
| `paseo auth disconnect <source-id>` | 清除 `<source-id>` 的本地已保存登录。已有会话仍可保留已发放给它们的凭据。                                                                                                     |
| `paseo auth revoke <source-id>`     | 仅当认证来源支持远程吊销时可用。在确认远程吊销成功后清除本地登录；远程吊销失败则保留本地登录。                                                                                |

**退出码**：`0` 表示成功或活跃的单次尝试凭证，`1` 表示失败、过期、已取消的尝试或命令错误，`2` 表示非交互式调用需要输入或 `too_late` 取消，`130` 表示观察或选择方法期间按下 Ctrl-C。

```bash
paseo auth ls
paseo auth login synthetic-auth --no-open
paseo auth start <source-id> --method <method-id> --json
secret-manager read <entry> | paseo auth input <attempt-id> --prompt <prompt-id> --stdin --json
paseo auth observe <attempt-id> --wait --json
paseo auth disconnect <source-id>
```

:::

:::entry[`paseo hooks [agent] [event]` — 已弃用的空操作 {#paseo-hooks}]
作为静默以退出码 0 返回的空操作保留，避免未清理的旧 Agent 配置文件中的遗留钩子导致会话失败。终端 Agent 状态现已通过原生 OSC 7501 上报。

```bash
paseo hooks claude stop
```

:::

## Paseo Hub {#hub}

:::entry[`paseo hub <login|init|connect|status|disconnect|permissions|projects|export|deploy|run|logout>` — 管理 Paseo Hub {#paseo-hub}]
登录 Paseo Hub、注册 daemon、管理 daemon 权限，以及导出、部署或触发 Hub 触发器。

| 子命令                                        | 参数与行为                                                                                                                                                                                                                                 |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `paseo hub login [origin]`                    | 打开 Hub 授权页面，并在 `PASEO_HOME` 下保存组织级 CLI 凭据。                                                                                                                                                                               |
| `paseo hub init`                              | 交互式 TTY 向导，完成登录、连接 daemon 并在 `.paseo/triggers/` 下生成初始触发器。                                                                                                                                                          |
| `paseo hub connect [origin]`                  | 将选定 daemon 注册到 Hub。`--api-key <secret>`、`--permission <permission...>`（连接时一并授予 daemon 权限）。                                                                                                                             |
| `paseo hub status`                            | 显示选定 daemon 当前的 Hub 关联状态。                                                                                                                                                                                                      |
| `paseo hub disconnect`                        | 断开 daemon 与 Hub 的关联。`--force` 在不通知 Hub 的情况下移除本地授权。                                                                                                                                                                   |
| `paseo hub permissions <list\|grant\|revoke>` | `list` 查看已授予的 daemon 权限；`grant <permission>` 与 `revoke <permission>` 授予或收回权限（例如 `hub.execute`）。                                                                                                                      |
| `paseo hub projects`                          | 列出已认证组织中的旧版项目。`--hub <origin>`、`--api-key <secret>`。                                                                                                                                                                       |
| `paseo hub export [directory]`                | 将活跃的 Hub 触发器按每个触发器一个 YAML 文件导出（默认目录 `.paseo/triggers`）。`--hub <origin>`、`--api-key <secret>`、`--force`（覆盖内容不同的文件）。                                                                                 |
| `paseo hub deploy`                            | 从仓库根目录校验并安装 `.paseo/triggers/*.yml`。`--dry-run` 仅校验不安装；`-p, --project <slug>` 部署旧版项目包；`--hub <origin>`、`--api-key <secret>`。                                                                                  |
| `paseo hub run [trigger] [prompt]`            | 触发 `manual.run` 类型的触发器。`-i, --input <name=value>`（可重复）、`--prompt-file <path>`、`--actor <name>`（默认 `paseo-cli`）、`--delivery-key <key>`（幂等重试键）、`-p, --project <slug>`、`--hub <origin>`、`--api-key <secret>`。 |
| `paseo hub logout`                            | 删除已保存的 Hub CLI 登录态。`--disconnect-daemon` 同时断开关联到同一 Hub 的 daemon；`--force` 在不通知 Hub 的情况下移除 daemon 授权。                                                                                                     |

**目标与凭据优先级**：Hub 地址按 `[origin]` / `--hub`、`PASEO_HUB_URL`、当前已保存登录态、`https://hub.paseo.sh` 的顺序解析；凭据按 `--api-key`、`PASEO_HUB_API_KEY`、与精确地址匹配的已保存登录态顺序解析。

```bash
paseo hub login
paseo hub connect --permission hub.execute
paseo hub deploy --dry-run
paseo hub run deploy -i environment=staging "ship the hotfix"
```

:::

## 全局选项 {#global-options}

全局选项可以放在命令名称之前或之后。

| 参数                               | 默认值     | 说明                                                                                                                                   |
| ---------------------------------- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `-v, --version`                    | —          | 输出 CLI 版本号并退出。                                                                                                                |
| `-o, --format <table\|json\|yaml>` | `table`    | 输出格式：`table`、`json` 或 `yaml`。                                                                                                  |
| `--json`                           | `false`    | `--format json` 的别名。                                                                                                               |
| `-q, --quiet`                      | `false`    | 精简输出（仅输出 ID）。                                                                                                                |
| `--no-headers`                     | `false`    | 省略表格表头。                                                                                                                         |
| `--no-color`                       | `false`    | 禁用终端 ANSI 颜色输出。                                                                                                               |
| `--host <host>`                    | —          | 显式 daemon 端点（`host:port`、`ws://`/`wss://`、Unix socket、Windows 管道、`ssh://` 或配对链接）。覆盖 `PASEO_HOST` 和 `PASEO_HOME`。 |
| `--home <path>`                    | `~/.paseo` | 本地 daemon 主目录。覆盖 `PASEO_HOME` 和 `PASEO_HOST`。                                                                                |

同时传入 `--home` 和 `--host`、任一参数出现冲突重复，或在未传 CLI 参数时同时设置了 `PASEO_HOME` 和 `PASEO_HOST`，均会报错 `TARGET_AMBIGUOUS`。仅限本地的命令（`onboard`、`start`、`daemon run`、`daemon config`、`daemon set-password`）会拒绝 `--host` 并忽略 `PASEO_HOST`。
