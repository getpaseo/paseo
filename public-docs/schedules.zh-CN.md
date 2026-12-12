---
title: 定时任务
description: 按 cron 计划运行新的 Agent，或用 heartbeat 唤醒已有的 Agent。
nav: 概览
---

# 定时任务 {#schedules}

定时任务按 cron 节奏为你启动一个新的 Agent：在这个时间，在这个仓库里，用这些 Agent 设置运行这段提示词。

Paseo 还有 **heartbeat**。heartbeat 会定期向一个已有的 Agent 发送提示词，让它重新评估并继续同一段对话。

两者使用同一个 cron 引擎，但在产品中是分开的：

- **定时任务**每次运行都会创建一个新的 Agent。你可以查看、暂停、恢复、运行一次、更新或删除它们。
- **heartbeat** 针对一个已有的 Agent，刻意保持轻量：通过 MCP 创建或删除；在 CLI 中还可以只更新它们的 cron 周期。

cron 是标准的节奏表示。CLI 接受 `5m` 或 `1h` 这样的简单预设，但会把它们编译成 cron，而不是另存一种间隔类型。

两者都按你设定的节奏运行。如果想由外部事件（比如一条评论或一次提及）启动 Agent，请参见 [Hub](/docs/hub)。

## 用途 {#what-its-for}

- **全新的周期性任务**：为每日分拣、报告或维护启动一个干净的 Agent。
- **heartbeat**：让当前 Agent 定期重新评估状态并继续推进。
- **盯构建**：让一个 Agent 持续检查 CI、EAS、Docker 或发布构建，直到通过。
- **每日分拣**：每天早上扫描 issue、PR 和失败的检查。
- **维护巡检**：更新依赖、审核文档或清理过期分支。

## 创建方式 {#ways-to-create-one}

- **在应用中**：打开定时任务视图，设置 Agent、cron 节奏、仓库和提示词来创建。这是创建和管理定时任务的主要方式。
- **[在聊天中](/docs/schedules-chat)**：在聊天中告诉 Agent，它会为你创建定时任务。
- **[通过 CLI](/docs/schedules-cli)**：`paseo schedule create`，适用于无界面的机器和脚本。
- **[通过 MCP](/docs/mcp)**：Agent 以编程方式创建和管理定时任务。

## 保留运行工作区 {#keep-run-workspaces}

新建 Agent 的定时任务每次运行都会创建一个工作区。**Archive on finish** 默认开启：运行结束时，Paseo 会归档该工作区及其 Agent。使用 worktree 隔离时，最后一个使用该 worktree 的活跃工作区被归档后，归档还会删除这个 worktree。

要保留运行结果，请关闭 **Archive on finish**：在应用的定时任务视图中打开该定时任务，关闭该开关并保存；在 CLI 中传入 `--no-archive-on-finish`；通过 MCP 传入 `archiveOnFinish: false`。Paseo 会让每次运行的工作区和 Agent 保持活跃，直到你手动归档；在创建 Agent 之前就失败的运行仍会被清理。该选项同样适用于 **Project directory** 隔离；归档该工作区不会删除项目目录。

存储的选项是 `target.config.archiveOnFinish`，一个布尔值，省略时默认为 `true`。heartbeat 使用已有的 Agent，没有这个选项。

## 在已有工作区中运行

默认情况下，每次运行都会创建自己的工作区。若要把运行集中到一处，请在 **Workspace** 字段中选择一个工作区（默认为 **New workspace each run**）。之后每次运行都会在该工作区中以新标签页的形式启动一个新 Agent，不会创建工作区。在 CLI 中，向 `paseo schedule create` 或 `paseo schedule update` 传入 `--workspace <id>`；update 时用 `--no-workspace` 可恢复为每次运行一个工作区。通过 MCP，向 `create_schedule` 或 `update_schedule` 传入 `workspaceId`（update 时传 `null` 表示清除）。

保存定时任务时以及每次运行开始时，该工作区都必须存在且处于活跃状态。如果它已被归档或不存在，本次运行会报错失败，Paseo 不会另建工作区，该定时任务随之结束。定时任务不会归档它所指向的工作区。此类定时任务的 **Archive on finish** 默认关闭，每次运行都会保留为一个标签页；开启后，运行结束时只会归档该次运行的 Agent。存储字段是 `target.config.workspaceId`；任务在该工作区的目录中运行，因此不能与 worktree 隔离同时使用。
