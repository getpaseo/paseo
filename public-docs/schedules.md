---
title: Schedules & heartbeats
description: Run new agent sessions on a cron schedule or wake an existing agent session with a heartbeat.
nav: Schedules & heartbeats
order: 14
category: Features
---

# Schedules & heartbeats

A **schedule** starts a new agent session on a cron cadence: at a set time, run a saved prompt in a project or directory with saved agent settings. A **heartbeat** sends a recurring prompt back into one existing agent session so it can check progress and continue the same conversation.

Both run on a time cadence. To trigger agents from external events such as GitHub comments, Linear issues, Slack or Discord mentions, or webhooks, use [Paseo Hub](/docs/hub).

## Schedules vs heartbeats

Both share the same cron engine, with different scopes and controls:

- **Schedules** support full lifecycle controls across the app, chat, CLI, and MCP: inspect, pause, resume, run once, update, and delete.
- **Heartbeats** stay intentionally narrow so a running job cannot silently change into a different task or target another agent. Over MCP you can only create or delete a heartbeat (to change one, delete it and create a new one). From the CLI you can also update its cron cadence and time zone, while its target session and prompt stay fixed.

## Common uses

- **Daily triage:** start a fresh agent session every weekday morning to scan issues, PRs, and failing checks.
- **Maintenance sweeps:** refresh dependencies, audit documentation, or clean stale branches on a recurring schedule.
- **Build babysitting:** keep one agent session checking CI, EAS, Docker, or release builds until they pass.
- **Self-waking heartbeats:** have a running agent wake itself periodically to verify state and continue long-running work.

## Create and manage from the app or chat

In the app, open **Schedules** to choose a project, agent settings, cadence, and prompt. Under **Workspace**, select **New workspace each run** or choose an existing workspace from that project and host. The isolation setting applies when each run creates a workspace. Heartbeats for a running agent session appear above its composer.

You can also ask any agent with Paseo tools enabled to manage schedules and heartbeats in chat through [`create_schedule`](/docs/reference/mcp#create_schedule) and [`create_heartbeat`](/docs/reference/mcp#create_heartbeat):

- "Every weekday at 9am, triage new GitHub issues and PRs and summarize what needs attention."
- "Check the release build every 5 minutes until it passes, and fix the cause if it fails."
- "Keep working on this refactor. Wake yourself every 20 minutes and continue where you left off."

The agent chooses the cadence, settings, and prompt from your request and reports back. You can also ask it to pause, run once, update, or delete an existing schedule.

## Create and manage from the CLI

Use [`paseo schedule`](/docs/reference/cli#paseo-schedule) on headless machines and in scripts.

Watch a release build every 5 minutes, stopping after 24 runs:

```bash
paseo schedule create \
  --every 5m \
  --name build-watch \
  --provider claude/opus-4.7 \
  --cwd ~/dev/my-app \
  --max-runs 24 \
  "Check the release build. If it failed, inspect logs, fix the cause, and rerun."
```

Run weekday morning triage at 9:00 AM in New York across daylight saving time changes:

```bash
paseo schedule create \
  --cron "0 9 * * 1-5" \
  --timezone America/New_York \
  --name morning-triage \
  --provider codex/gpt-5.5 \
  --cwd ~/dev/my-app \
  "Review overnight CI failures and summarize anything urgent."
```

Inspect and control existing schedules:

```bash
paseo schedule ls
paseo schedule inspect <id>
paseo schedule pause <id>
paseo schedule resume <id>
paseo schedule run-once <id>
paseo schedule delete <id>
```

Inside a running Paseo agent session, manage a heartbeat for that same conversation with [`paseo heartbeat`](/docs/reference/cli#paseo-heartbeat):

```bash
paseo heartbeat create \
  --cron "*/20 * * * *" \
  --name heartbeat \
  "Check the current task state and continue with the next useful step."

paseo heartbeat update <id> --cron "*/10 * * * *"
paseo heartbeat delete <id>
```

Heartbeat CLI commands require `PASEO_AGENT_ID`, which Paseo sets automatically inside agent sessions, and require a raw `--cron` expression.

When targeting a remote daemon, use `paseo --host <target> schedule ...` with `--cwd` or `--workspace`. An existing workspace supplies its working directory.

## Run in an existing workspace

Every run starts a fresh agent. Choose an existing workspace to group those agents together, such as daily reports in one project workspace.

```bash
paseo schedule create --cron "0 9 * * 1-5" --workspace <workspace-id> "Write the daily report."
paseo schedule update <id> --workspace <other-workspace-id>
paseo schedule update <id> --no-workspace --cwd ~/dev/my-app
```

If the workspace is archived or deleted, the next run fails and the schedule ends. Restoring the workspace before that run lets the schedule continue.

## Cadence and time zones

Cron is the canonical cadence format (`--cron "<5-field expr>"`). For new-agent schedules, `--every <duration>` accepts common presets such as `5m` or `1h` and compiles them to cron rather than storing a rolling interval anchored to creation time.

Schedules default to UTC. Pass `--timezone <IANA>` (for example `America/New_York`) to evaluate cron fields in a local wall-clock time zone. Paseo stores `nextRunAt` as a UTC instant computed from that time zone so recurring runs stay at the same local time across daylight saving time transitions.

Schedules wait for the next matching cron tick by default. Pass `--run-now` on creation to start one immediate run.

## Keep run workspaces {#keep-run-workspaces}

When runs create workspaces, **Archive on finish** is on by default. Paseo archives each run's workspace and agent, and removes a Paseo-managed worktree once its last active workspace is archived.

In an existing workspace, **Archive agent on finish** is off by default. Turning it on archives just the agent from that run. The schedule keeps the workspace active in either case.

To keep run workspaces active until you archive them yourself, turn off **Archive on finish**:

- **In the app:** open the schedule in the **Schedules** view, turn off **Archive on finish**, and save.
- **In the CLI:** pass `--no-archive-on-finish` to `paseo schedule create` or `paseo schedule update`.
- **Over MCP:** pass `archiveOnFinish: false` to [`create_schedule`](/docs/reference/mcp#create_schedule) or `update_schedule`.

Runs that fail before creating an agent session are still cleaned up. With **Project directory** isolation, archiving the workspace leaves the project directory untouched.

Changes to `target.config.archiveOnFinish` apply to future runs. Heartbeats reuse an existing session and have no archive setting.
