---
title: CLI 指南
description: 在终端中定位 daemon、工作区和 Agent，输出机器可读格式，并用 Paseo CLI 编写多 Agent 自动化脚本。
nav: CLI 指南
---

# CLI 指南 {#the-cli}

`paseo` 是 Paseo daemon 的命令行界面。你可以用它在终端中运行和监控 Agent、编写 shell 脚本，以及让编程 Agent 编排其他 Agent。

直接运行不带参数的 `paseo` 会启动新手引导（`paseo onboard`）。传入一个已存在的目录路径（例如 `paseo .` 或 `paseo ~/dev/my-app`）会在 Paseo Desktop 中打开该目录。运行 `paseo --help` 或 `paseo <command> --help` 查看内置用法，或在 [CLI 命令参考](/docs/reference/cli)中查阅完整命令和参数。

```bash
paseo ls                                        # List active agents
paseo run --provider codex "fix the flaky test" # Start an agent and wait for it
paseo logs <agent-id> --tail 20                 # Read curated timeline output
paseo status                                    # Check local daemon status
```

## 上下文与目标 {#context-and-targets}

每条连接 daemon 的命令都会先解析目标 daemon、必要时的工作区，以及命令行中传入的资源标识符。

### 选择 daemon {#selecting-a-daemon}

在命令名前或后传入[全局选项](/docs/reference/cli#global-options) `--home <path>` 或 `--host <target>`，以指定执行命令的 daemon。两者都省略时，CLI 会检查 `PASEO_HOME` 和 `PASEO_HOST`，最后回退到 `~/.paseo`。

| 选择器                                           | 目标 daemon                                         |
| ------------------------------------------------ | --------------------------------------------------- |
| `--home <path>`                                  | 本地 daemon 目录，覆盖 `PASEO_HOME` 和 `PASEO_HOST` |
| `--host <target>`                                | 显式端点，覆盖 `PASEO_HOME` 和 `PASEO_HOST`         |
| 同时传入两个参数，或重复传入冲突参数             | 失败并返回 `TARGET_AMBIGUOUS`                       |
| 仅设置 `PASEO_HOME` 或仅设置 `PASEO_HOST`        | 对应的本地目录或端点                                |
| 同时设置 `PASEO_HOME` 和 `PASEO_HOST` 且未传参数 | 失败并返回 `TARGET_AMBIGUOUS`                       |
| 均未提供                                         | 默认本地目录 `~/.paseo`                             |

仅限本地运行的命令（`onboard`、`start`、`daemon run`、`daemon config` 和 `daemon set-password`）会拒绝 `--host` 并忽略 `PASEO_HOST`。

`--host` 选项和 `PASEO_HOST` 支持所有标准的 Paseo daemon 端点格式：

| 端点格式                    | 示例                                         |
| --------------------------- | -------------------------------------------- |
| `host:port`                 | `devbox:6767` 或 `100.64.0.12:6767`          |
| `ws://` 或 `wss://`         | `wss://paseo.example.com/ws`                 |
| Unix socket 或 Windows 管道 | `/run/paseo/daemon.sock` 或 `\\.\pipe\paseo` |
| `ssh://`                    | `ssh://deploy@build-box?daemonPort=6767`     |
| 中继配对邀请 URL            | `https://app.paseo.sh/#offer=...`            |

中继配对连接的初始握手最长等待 90 秒。如果目标 daemon 在[访问控制与权限](/docs/server/access-and-permissions)配置中要求身份验证，请在环境中设置 `PASEO_PASSWORD`，或在 `ssh://` URI 中添加 `?password=...`。通过 `--home` 连接本地 daemon 时，CLI 使用仅限当前用户的本地 IPC socket，不需要 `PASEO_PASSWORD`。

### 工作区定位 {#workspace-placement}

运行 `paseo run` 时，CLI 按以下顺序选择目标工作区：

1. `--new-workspace local|worktree` 为本次运行创建一个新的本地工作区或 worktree 工作区，覆盖 `PASEO_AGENT_ID` 和 `PASEO_WORKSPACE_ID`（不能与 `--workspace` 同时使用）。
2. `--workspace <id>` 显式选择已有工作区。
3. 在目标 daemon 上校验过的 `PASEO_AGENT_ID`：当 Paseo 中的 Agent 对自身所在的 daemon 运行 `paseo run` 且未传入 `--new-workspace` 或 `--workspace` 时，新 Agent 会作为它的子 Agent 在调用方的工作区中启动。同时传入 `--workspace <id>` 或 `--new-workspace` 会把子 Agent 放到指定工作区，同时保留父子关系。如果命令通过 `--host` 或 `--home` 指向另一台 daemon，`PASEO_AGENT_ID` 在该 daemon 上不存在，因此会被忽略。
4. `PASEO_WORKSPACE_ID`：在工作区终端和 Agent 会话中自动设置为当前工作区 ID。
5. 否则，`paseo run` 为 `--cwd`（或当前目录）创建一个新的本地工作区。

当同一个目录对应多个工作区时，`paseo script` 和 `paseo terminal` 等工作区命令支持用 `--workspace <id>` 明确指定目标。`paseo workspace setup`、`rename` 和 `archive` 则将工作区 ID 作为位置参数传入。

### 解析标识符 {#resolving-ids}

不同资源类型的标识符匹配规则如下：

- **Agent**：支持完整 UUID、无歧义的不区分大小写 ID 前缀，以及精确或部分标题。出现歧义时会直接失败而不做任何修改。
- **终端**：支持精确终端 ID、无歧义的不区分大小写 ID 前缀，以及精确或部分终端名称。以 `trm_` 开头的 ID 可以省略该前缀。
- **已连接主机（`paseo host`）**：必须使用精确的 `registrationId`（例如 `hst_...`），不能使用主机标签。
- **工作区、项目、定时任务和使用量报告**：必须使用对应 `ls` 或 `create` 命令返回的精确 ID。

标题和标签可能会更改或重名，因此在脚本中应保存并传入完整 ID。

## 机器可读输出与脚本编写 {#machine-readable-output-and-scripting}

大多数命令默认打印适合人类阅读的表格。使用全局输出选项可为 shell 脚本和管道生成稳定格式的数据：

| 选项                               | 行为                           |
| ---------------------------------- | ------------------------------ |
| `-o, --format <table\|json\|yaml>` | 选择输出格式（默认为 `table`） |
| `--json`                           | `--format json` 的别名         |
| `-q, --quiet`                      | 最小化输出（仅打印资源 ID）    |
| `--no-headers`                     | 省略表格表头行                 |
| `--no-color`                       | 禁用终端 ANSI 颜色             |

要让 Agent 运行返回结构化结果，可向 `paseo run` 传入 `--output-schema`，指定一个 JSON Schema 文件路径或内联 JSON Schema 对象。该模式只在 stdout 输出通过校验的 JSON 数据，不能与 `--no-wait` 同时使用。

保存启动命令返回的 Agent ID 与消息 ID，以便稍后读取初始提示词的回复。即使 Agent 已经处理了另一条消息，查询仍会返回指定消息的结果。

```bash
sent=$(paseo run --provider codex --no-wait --json "Run the API tests and summarize the result")
agent_id=$(jq -er .agentId <<< "$sent")
id=$(jq -er .messageId <<< "$sent")
paseo wait "$agent_id" --message-id "$id" --timeout 300 --json |
  jq -er 'select(.status == "completed").reply'
```

对于已有 Agent，请在发送前为每条消息选定唯一 ID。即使发送响应丢失，也可以用同一个 ID 查询。

```bash
id=$(uuidgen)
paseo send "$agent_id" --message-id "$id" --no-wait --json --prompt-file task.md
paseo wait "$agent_id" --message-id "$id" --timeout 300 --json
```

以换行分隔的 JSON（NDJSON）流式读取实时时间线条目：

```bash
paseo attach "$agent_id" --json | jq -r '.type'
paseo logs "$agent_id" -f --json | jq -c 'select(.type == "tool_call")'
```

在流式 JSON 模式下，状态提示会写入 stderr，因此 stdout 始终保持合法的 NDJSON。

在循环中校验结构化结论：

```bash
verdict=$(paseo run --provider claude \
  --output-schema '{"type":"object","properties":{"passed":{"type":"boolean"},"summary":{"type":"string"}},"required":["passed","summary"],"additionalProperties":false}' \
  "verify that all unit tests pass and summarize any remaining failures")

echo "$verdict" | jq -e '.passed == true' >/dev/null
```

## 退出码 {#exit-codes}

| 退出码            | 含义                                                                                                                        |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `0`               | 命令执行成功。即使单个使用量报告不可用或失败，`paseo usage` 也会返回 `0`。                                                  |
| `1`               | 命令失败，包括参数无效、目标缺失或有歧义、无法连接 daemon，或操作被阻止（例如 `PROJECT_REMOVE_BLOCKED` 或非强制归档警告）。 |
| `2`               | 非交互式 [`paseo auth`](/docs/reference/cli#paseo-auth) 调用需要提示输入，或主机已准许保存凭据导致取消过晚。                |
| `130`             | 在交互式 [`paseo auth`](/docs/reference/cli#paseo-auth) 登录或方法选择器中按下了 Ctrl-C。                                   |
| supervisor 退出码 | `paseo daemon run` 在前台保持运行，退出时透传本地 supervisor 进程的退出码。                                                 |

错误信息写入 stderr。使用结构化错误渲染器的命令在传入 `--json` 时会以 JSON 格式输出错误，而 `paseo attach` 等命令仍输出纯文本错误。当 stdout 管道提前关闭（`EPIPE`，例如 `paseo ls | head -n 1`）时，命令会正常结束，不会抛出未捕获错误。

## 常见工作流 {#common-workflows}

### 运行 Agent 并等待完成 {#run-an-agent-and-wait-for-completion}

使用 [`paseo run`](/docs/reference/cli#paseo-run) 以指定的 Provider 和模型启动 Agent，用带 `--json` 的 [`paseo wait`](/docs/reference/cli#paseo-wait) 确认其进入 `idle`（而非 `permission`、`timeout` 或 `error`），再用 `paseo logs` 查看最终输出：

```bash
agent_id=$(paseo run --provider codex/gpt-5.4 --no-wait -q "audit error handling in src/api")
status=$(paseo wait "$agent_id" --timeout 300 --json | jq -r '.status')
if [ "$status" = "idle" ]; then
  paseo logs "$agent_id" --tail 20
else
  echo "Agent stopped with status: $status" >&2
  exit 1
fi
```

### 在独立 worktree 中启动任务 {#launch-work-in-an-isolated-worktree}

使用 [`paseo workspace`](/docs/reference/cli#paseo-workspace) 基于 `origin/main` 创建一个 worktree 工作区，让 Agent 在不影响当前分支的情况下修改文件，再用 [`paseo run`](/docs/reference/cli#paseo-run) 在该工作区中启动它：

```bash
ws_id=$(paseo workspace create \
  --isolation worktree \
  --path ~/dev/my-app \
  --mode branch-off \
  --new-branch feat/oauth-cleanup \
  --base origin/main \
  -q)

paseo run --provider codex --workspace "$ws_id" "simplify OAuth token validation and run focused tests"
```

### 通过 SSH 指向远程主机 {#target-a-remote-host-over-ssh}

通过 SSH 直接连接远程 [`paseo daemon`](/docs/reference/cli#paseo-daemon)，或使用 [`paseo host`](/docs/reference/cli#paseo-host) 将其注册为本地 daemon 上的持久化已连接主机：

```bash
paseo --host ssh://deploy@build-box ls
paseo host add ssh://deploy@build-box --label build-box --meta role=ci
paseo host ls --json
```

### 创建周期性定时任务并管理访问权限 {#schedule-a-recurring-task-and-manage-access}

使用 [`paseo schedule`](/docs/reference/cli#paseo-schedule) 每 30 分钟启动一个新的 Agent，或使用 [`paseo access`](/docs/reference/cli#paseo-access) 通过配对设备凭证锁定 daemon 访问权限：

```bash
paseo schedule create --every 30m --provider codex --cwd ~/dev/my-app "Check CI status and summarize failures"
paseo access enable
paseo access invite --account Alex --role collaborator --expires 2h
```
