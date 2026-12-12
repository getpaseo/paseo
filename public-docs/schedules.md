---
title: Schedules
description: Run fresh agents on cron schedules or wake an existing agent with a heartbeat.
nav: Overview
order: 25
category: Schedules
---

# Schedules

A schedule starts a new agent for you on a cron cadence: at this time, run this prompt, in this repo, with these agent settings.

Paseo also has **heartbeats**. A heartbeat sends a recurring prompt back into one existing agent so it can reassess and continue the same conversation.

Both concepts use the same cron engine, but their product surfaces stay separate:

- **Schedules** create a new agent each run. You can inspect, pause, resume, run once, update, or delete them.
- **Heartbeats** target one existing agent. They are intentionally lightweight: create or delete them over MCP; from the CLI you can also update only their cron period.

Cron is the canonical cadence. The CLI accepts simple presets such as `5m` or `1h`, but compiles them to cron rather than storing a separate interval type.

Both run on a cadence you set. To start an agent from an external event instead — a comment, a mention — see [Hub](/docs/hub).

## What it's for

- **Fresh recurring jobs:** start a clean agent for daily triage, reports, or maintenance.
- **Heartbeats:** have the current agent periodically reassess state and keep moving.
- **Build babysitting:** keep one agent checking CI, EAS, Docker, or release builds until they pass.
- **Daily triage:** scan issues, PRs, and failing checks every morning.
- **Maintenance sweeps:** refresh dependencies, audit docs, or clean stale branches.

## Ways to create one

- **In the app** — open the Schedules view and create one with agent settings, a cron cadence, a repo, and a prompt. This is the main way to create and manage schedules.
- **[From chat](/docs/schedules-chat)** — ask the agent in a chat and it sets the schedule up for you.
- **[From the CLI](/docs/schedules-cli)** — `paseo schedule create`, for headless boxes and scripts.
- **[Over MCP](/docs/mcp)** — agents create and manage schedules programmatically.

## Keep run workspaces

Each new-agent schedule run creates a workspace. **Archive on finish** is on by default: when the run ends, Paseo archives that workspace and its agent. With worktree isolation, archiving also removes the worktree after its last active workspace is archived.

To keep runs available, turn off **Archive on finish**: open the schedule in the app's Schedules view, turn off the switch, and save; from the CLI, pass `--no-archive-on-finish`; over MCP, pass `archiveOnFinish: false`. Paseo keeps each run's workspace and agent active until you archive them; runs that fail before creating an agent are still cleaned up. This option also applies to **Project directory** isolation; archiving that workspace leaves the project directory in place.

The stored option is `target.config.archiveOnFinish`, a boolean that defaults to `true` when omitted. Heartbeats use an existing agent and do not have this option.

## Run in an existing workspace

By default each run gets its own workspace. To collect runs in one place, pick a workspace in the **Workspace** field (the default is **New workspace each run**). Each run then starts a new agent as a new tab in that workspace and creates no workspace of its own. From the CLI, pass `--workspace <id>` to `paseo schedule create` or `paseo schedule update`; use `--no-workspace` on update to go back to a workspace per run. Over MCP, pass `workspaceId` to `create_schedule` or `update_schedule` (`null` clears it on update).

The workspace must exist and be active when you save the schedule and when each run starts. If it is archived or gone, the run fails with an error and Paseo does not create another workspace; the schedule then ends. A schedule never archives the workspace it targets. **Archive on finish** starts off for these schedules, so each run stays as a tab; turn it on to archive only that run's agent when the run ends. The stored option is `target.config.workspaceId`; it runs in the workspace's directory, so it cannot be combined with worktree isolation.
