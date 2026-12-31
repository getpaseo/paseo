---
title: 定时任务与 heartbeat
description: 按 cron 定时任务启动新的 Agent 会话，或通过 heartbeat 定期唤醒已有的 Agent 会话。
nav: 定时任务与 heartbeat
---

# 定时任务与 heartbeat {#schedules-and-heartbeats}

**定时任务**按 cron 节奏启动新的 Agent 会话：在指定时间，于指定项目或目录中，使用保存的 Agent 设置运行一段提示词。**heartbeat** 则定期向一个已有的 Agent 会话发送提示词，让它检查进展并继续同一段对话。

两者都按时间节奏运行。如果需要由外部事件（例如 GitHub 评论、Linear issue、Slack 或 Discord 提及，或 webhook）触发 Agent，请参见 [Paseo Hub](/docs/hub)。

## 定时任务与 heartbeat 的区别 {#schedules-vs-heartbeats}

两者共用同一个 cron 引擎，但作用范围和控制方式不同：

- **定时任务**在应用、聊天、CLI 和 MCP 中都支持完整的生命周期控制：查看、暂停、恢复、立即运行一次、更新和删除。
- **heartbeat** 刻意保持更窄的控制面，避免运行中的任务在不知情的情况下变成另一项工作或指向其他 Agent。通过 MCP 只能创建或删除 heartbeat（如需修改，请先删除再创建新的）。通过 CLI 还可以更新它的 cron 周期和时区，而目标会话和提示词保持固定。

## 常见用途 {#common-uses}

- **每日分拣**：每个工作日早上启动一个全新的 Agent 会话，扫描 issue、PR 和失败的检查项。
- **维护巡检**：按周期更新依赖、审核文档或清理过期分支。
- **盯构建**：让一个 Agent 会话持续检查 CI、EAS、Docker 或发布构建，直到通过。
- **自我唤醒 heartbeat**：让正在运行的 Agent 定期唤醒自己，确认当前状态并推进耗时较长的工作。

## 在应用或聊天中创建与管理 {#create-and-manage-from-the-app-or-chat}

在应用中打开 **计划任务** 视图，即可配置项目、隔离方式、Agent 设置、cron 周期和提示词，并统一管理定时任务。运行中 Agent 会话的 heartbeat 会显示在 Composer 上方的心跳胶囊中。

你也可以在任意已启用 Paseo 工具的聊天中直接向 Agent 提出需求，让它通过 [`create_schedule`](/docs/reference/mcp#create_schedule) 和 [`create_heartbeat`](/docs/reference/mcp#create_heartbeat) 管理定时任务与 heartbeat：

- “每个工作日早上 9 点，分拣新的 GitHub issue 和 PR，并总结需要关注的事项。”
- “每隔 5 分钟检查一次发布构建直到通过；如果失败，排查原因并修复。”
- “继续完成这项重构。每隔 20 分钟唤醒自己一次，接着上次的进度推进。”

Agent 会根据你的描述确定周期、设置和提示词，创建完成后向你汇报。你也可以让它暂停、立即运行一次、更新或删除已有的定时任务。

## 通过 CLI 创建与管理 {#create-and-manage-from-the-cli}

在无界面的服务器或脚本中，可以使用 [`paseo schedule`](/docs/reference/cli#paseo-schedule)。

每 5 分钟检查一次发布构建，最多运行 24 次：

```bash
paseo schedule create \
  --every 5m \
  --name build-watch \
  --provider claude/opus-4.7 \
  --cwd ~/dev/my-app \
  --max-runs 24 \
  "Check the release build. If it failed, inspect logs, fix the cause, and rerun."
```

每个工作日在纽约时间上午 9:00 运行早间分拣，并自动适配夏令时切换：

```bash
paseo schedule create \
  --cron "0 9 * * 1-5" \
  --timezone America/New_York \
  --name morning-triage \
  --provider codex/gpt-5.5 \
  --cwd ~/dev/my-app \
  "Review overnight CI failures and summarize anything urgent."
```

查看与控制已有的定时任务：

```bash
paseo schedule ls
paseo schedule inspect <id>
paseo schedule pause <id>
paseo schedule resume <id>
paseo schedule run-once <id>
paseo schedule delete <id>
```

在运行中的 Paseo Agent 会话内，使用 [`paseo heartbeat`](/docs/reference/cli#paseo-heartbeat) 为同一段对话管理 heartbeat：

```bash
paseo heartbeat create \
  --cron "*/20 * * * *" \
  --name heartbeat \
  "Check the current task state and continue with the next useful step."

paseo heartbeat update <id> --cron "*/10 * * * *"
paseo heartbeat delete <id>
```

heartbeat CLI 命令依赖 Paseo 在 Agent 会话内自动注入的 `PASEO_AGENT_ID`，并且只接受原始 `--cron` 表达式。

针对远程 daemon 执行命令时，请使用 `paseo --host <target> schedule ...` 并传入 `--cwd` 或 `--workspace`。选择已有工作区后，daemon 会使用该工作区的目录。

## 在已有工作区中运行 {#run-in-an-existing-workspace}

每次运行都会启动新的 Agent。可以将每天生成报告等定时任务的 Agent 集中到同一个工作区。在应用中选择项目后，通过 **工作区** 选择已有工作区或 **每次运行创建新工作区**。只有创建新工作区时才需要选择隔离方式。

```bash
paseo schedule create --cron "0 9 * * 1-5" --workspace <workspace-id> "Write the daily report."
paseo schedule update <id> --workspace <other-workspace-id>
paseo schedule update <id> --no-workspace --cwd ~/dev/my-app
```

如果归档或删除所选工作区，下一次运行将失败，定时任务也会结束。在下一次运行前恢复工作区，定时任务即可继续。

## 运行周期与时区 {#cadence-and-time-zones}

cron 是标准的周期格式（`--cron "<5-field expr>"`）。对于新建 Agent 的定时任务，`--every <duration>` 支持 `5m` 或 `1h` 等常见预设，并会将其编译为 cron，而不是保存以创建时间为基准的滚动间隔。

定时任务默认使用 UTC 时区。传入 `--timezone <IANA>`（例如 `America/New_York`）即可按当地墙上时间解析 cron 字段。Paseo 仍以 UTC 时间戳存储 `nextRunAt`，但会按该时区计算下一次触发时刻，因此周期任务在夏令时切换前后仍保持在相同的当地时间运行。

默认情况下，定时任务会等待下一次匹配的 cron 时刻。创建时传入 `--run-now` 可立即触发一次运行。

## 保留运行工作区 {#keep-run-workspaces}

如果每次运行都创建新工作区，**运行结束后归档** 默认开启。Paseo 会归档本次运行的工作区与 Agent，并在最后一个活跃工作区归档后移除 Paseo 管理的 worktree。

如果使用已有工作区，**运行结束后归档智能体** 默认关闭。开启后只归档本次运行的 Agent，工作区仍保持活跃。

如果想让每次运行的工作区保持活跃直到你手动归档，请关闭 **运行结束后归档**：

- **在应用中**：在 **计划任务** 视图中打开该任务，关闭 **运行结束后归档** 并保存。
- **在 CLI 中**：为 `paseo schedule create` 或 `paseo schedule update` 传入 `--no-archive-on-finish`。
- **通过 MCP**：向 [`create_schedule`](/docs/reference/mcp#create_schedule) 或 `update_schedule` 传入 `archiveOnFinish: false`。

在创建 Agent 会话之前就失败的运行仍会被清理。使用 **Project directory** 隔离时，归档该工作区不会改动项目目录本身。

修改 `target.config.archiveOnFinish` 只影响后续运行。heartbeat 复用已有会话，没有归档选项。
