---
title: CLI commands
description: Complete reference for Paseo CLI commands, flags, defaults, and global options.
nav: CLI commands
order: 70
category: References
---

# CLI commands

Complete reference for Paseo CLI commands, subcommands, flags, and defaults. See [The CLI](/docs/cli) for target resolution, output formatting, and multi-agent scripting patterns.

## Agents {#agents}

:::entry[`paseo run <prompt>` — Create and start an agent {#paseo-run}]
Alias: `paseo agent run <prompt>`. Creates an agent with an initial task and waits for completion by default.

| Flag                                | Description                                                                                                                 |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `--provider <provider>`             | Agent provider, or `provider/model` (for example `codex` or `codex/gpt-5.4`).                                               |
| `--model <model>`                   | Model ID to use for the run.                                                                                                |
| `--thinking <id>`                   | Thinking option ID. List valid IDs with `paseo provider models <provider> --thinking`.                                      |
| `--mode <mode>`                     | Provider-specific operational mode (for example `plan`, `default`, `bypass`).                                               |
| `--title <title>`                   | Assign a display title to the agent.                                                                                        |
| `--no-wait`                         | Return immediately without waiting for completion.                                                                          |
| `--workspace <id>`                  | Run in an existing workspace. Cannot be combined with `--new-workspace`.                                                    |
| `--new-workspace <local\|worktree>` | Explicitly create a separate `local` or `worktree` workspace for the run.                                                   |
| `--worktree-mode <mode>`            | Worktree mode: `branch-off`, `checkout-branch`, or `checkout-pr`. Requires `--new-workspace worktree`.                      |
| `--worktree-slug <slug>`            | Managed worktree path slug. Requires `--new-workspace worktree`.                                                            |
| `--new-branch <name>`               | New branch name for `--worktree-mode branch-off`.                                                                           |
| `--base <ref>`                      | Base ref for `--worktree-mode branch-off`. A bare branch resolves remote-first; pass `refs/heads/<name>` for local commits. |
| `--branch <name>`                   | Existing branch for `--worktree-mode checkout-branch`.                                                                      |
| `--pr-number <n>`                   | Pull request or change request number for `--worktree-mode checkout-pr`.                                                    |
| `--forge <forge>`                   | Forge name for `--worktree-mode checkout-pr` when it cannot be inferred.                                                    |
| `--image <path>`                    | Attach an image file to the initial prompt (repeatable).                                                                    |
| `--cwd <path>`                      | Working directory. Defaults to the current directory.                                                                       |
| `--env <key=value>`                 | Set an environment variable for the agent process (repeatable).                                                             |
| `--label <key=value>`               | Add a label to the agent (repeatable).                                                                                      |
| `--wait-timeout <duration>`         | Maximum wait time (for example `30s`, `5m`, `1h`). Default: no limit.                                                       |
| `--output-schema <schema>`          | Return only JSON matching a schema file path or inline JSON schema object. Cannot be combined with `--no-wait`.             |

**Workspace placement order**: `--new-workspace` (cannot be combined with `--workspace`), then `--workspace <id>`, then the calling agent's workspace when `PASEO_AGENT_ID` is set (making the new agent its subagent), then `PASEO_WORKSPACE_ID`, and finally a new local workspace for `--cwd`.

`paseo run --no-wait --json` returns the agent ID and the initial prompt’s `messageId`. Use both IDs to collect that reply later.

```bash
paseo run --provider codex/gpt-5.4 "fix the flaky test"
paseo run --no-wait --workspace ws_123 "review the current diff"
paseo run --new-workspace worktree --worktree-mode branch-off --new-branch feat/auth --base origin/main "implement auth"
paseo run --output-schema schema.json "extract release notes"
```

:::

:::entry[`paseo ls` — List agents {#paseo-ls}]
Alias: `paseo agent ls`. Lists active, non-archived agents in active workspaces by default.

| Flag                  | Description                                                                       |
| --------------------- | --------------------------------------------------------------------------------- |
| `-a, --all`           | Include archived and background agents. Adds `BACKGROUND` and `ARCHIVED` columns. |
| `-g, --global`        | List agents across all directories and workspaces.                                |
| `--background`        | Include background agents and agents in background workspaces.                    |
| `--label <key=value>` | Filter by exact label match (repeatable).                                         |
| `--thinking <id>`     | Filter by thinking option ID.                                                     |

```bash
paseo ls
paseo ls -a -g --json
paseo ls --background --label team=core
```

:::

:::entry[`paseo send <id> [prompt]` — Send a message to an agent {#paseo-send}]
Alias: `paseo agent send <id> [prompt]`. Sends a follow-up prompt to an existing agent and waits up to 10 minutes for completion unless `--no-wait` is set. Provide exactly one of `[prompt]`, `--prompt`, or `--prompt-file`.

| Flag                                   | Description                                        |
| -------------------------------------- | -------------------------------------------------- |
| `--prompt <text>`                      | Provide the message inline as a flag.              |
| `--prompt-file <path>`                 | Read the message from a UTF-8 text file.           |
| `--message-id <id>`                    | Stable ID used to deduplicate delivery retries.    |
| `--image <path>`                       | Attach an image file to the message (repeatable).  |
| `--behavior <queue\|steer\|interrupt>` | Active-turn delivery mode. See defaults below.     |
| `--no-wait`                            | Return immediately without waiting for completion. |

For retryable automation, assign one stable `--message-id` to one logical message and reuse it for every retry. The daemon deduplicates by agent and message ID; reusing an ID with different message content is rejected.

`--no-wait --json` always returns `messageId`. The CLI generates one if you omit `--message-id`. A message ID must contain a non-whitespace character. Completed delivery receipts last 14 days.

**`--behavior` defaults**:

- When `PASEO_AGENT_ID` is set (agent sender): defaults to `steer`, which joins the running turn or falls back to `queue` if the provider cannot steer. Pass `queue` to wait for turn end, or `interrupt` to stop and replace the turn.
- From a human shell: defaults to `interrupt`. Pass `steer` to join the running turn (falls back to `interrupt` if the provider cannot steer), or `queue` to wait for turn end.

```bash
paseo send abc123 "now run the tests"
paseo send abc123 --behavior queue --no-wait "follow up after this turn"
paseo send abc123 --message-id bgrun-build-173 --behavior queue --no-wait "build finished"
paseo send abc123 --prompt-file review.md --image screenshot.png
```

:::

:::entry[`paseo attach <id>` — Stream live agent output {#paseo-attach}]
Alias: `paseo agent attach <id>`. Prints the agent's existing timeline and streams live updates until `Ctrl+C`. `<id>` accepts a full agent ID or unambiguous prefix. With `--json`, emits one JSON timeline item per line (NDJSON) and prints status notices to stderr.

```bash
paseo attach abc123
paseo attach abc123 --json
```

:::

:::entry[`paseo logs <id>` — View agent activity and timeline {#paseo-logs}]
Alias: `paseo agent logs <id>`. Displays the curated timeline for an agent. `<id>` accepts a full agent ID or unambiguous prefix.

| Flag              | Description                                                                                                |
| ----------------- | ---------------------------------------------------------------------------------------------------------- |
| `-f, --follow`    | Stream new timeline entries until `Ctrl+C`.                                                                |
| `--tail <n>`      | Show the last `n` entries. Defaults to `10` in follow mode; omitted in one-shot mode returns full history. |
| `--filter <type>` | Filter entries by `tools`, `text`, `errors`, `permissions`, or a timeline type substring.                  |
| `--since <time>`  | Show entries at or after a timestamp (for example `2026-01-01T00:00:00Z`).                                 |

With `--json`, one-shot mode returns `{ agentId, items }` and follow mode streams NDJSON.

```bash
paseo logs abc123 --tail 20
paseo logs abc123 -f --filter tools
```

:::

:::entry[`paseo wait <id>` — Wait for an agent or collect a message reply {#paseo-wait}]
The alias is `paseo agent wait <id>`. The default wait ends when the agent becomes idle, requests permission, errors, or reaches `--timeout`. It prints the last five activity items on `idle` or `timeout`.

| Flag                   | Description                                                                                                                                                        |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--message-id <id>`    | Collect the result of the turn that handled this message.                                                                                                          |
| `--timeout <duration>` | Maximum wait time in seconds or duration syntax, such as `60`, `30s`, or `5m`. Defaults to 10 minutes for a message wait. An agent-wide wait has no default limit. |

A message wait returns `agentId`, `messageId`, `turnId`, `status`, `reply`, `sharedTurn`, `permission`, and `error` in JSON. Pass the ID from the send. `turnId` is informational.

| Status       | Meaning                                                                                                                                                                                                                                                                                                                  |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `queued`     | The message is saved and has yet to start. A queue held until the next prompt returns immediately with the reason in `error`.                                                                                                                                                                                            |
| `running`    | The message was being dispatched or its turn was still running when the wait ended.                                                                                                                                                                                                                                      |
| `permission` | The turn needs permission. Answer the request in `permission`, then wait again.                                                                                                                                                                                                                                          |
| `completed`  | The turn ended. `reply` contains its last assistant message, if any. If rewind removed that reply, `reply` is null and `error` explains why.                                                                                                                                                                             |
| `failed`     | The turn failed or the message was rejected. `error` gives the reason.                                                                                                                                                                                                                                                   |
| `canceled`   | The turn was interrupted or the message left the queue undelivered.                                                                                                                                                                                                                                                      |
| `unknown`    | The daemon has evidence of the message but cannot verify its outcome. If conversation history could not be saved, `reply` is null and `error` gives the reason, or is null if the daemon could not save the outcome either. Out-of-band commands such as `/goal pause` also return this status with a reason in `error`. |
| `not_found`  | The daemon has no trace of the message ID for this agent. A send could still be in transit.                                                                                                                                                                                                                              |

Batched messages and messages steered into the same turn return that turn’s reply with `sharedTurn: true`. Long replies retain the timeline’s truncation marker at about 256 KiB. Use `paseo logs` for partial output from failed or canceled turns. Completion describes the turn. Detached background work and task success require their own checks.

Completed results survive daemon restart and agent archival. A daemon restart during the turn yields `unknown`. If you lose the send response, look up the same ID. On `not_found` you can retry the same ID and content. Pause automatic retries on `unknown`. An unknown agent ID causes the command to exit with an error.

```bash
paseo wait abc123
paseo wait abc123 --message-id bgrun-build-173 --timeout 300 --json
```

:::

:::entry[`paseo inspect <id>` — Inspect an agent {#paseo-inspect}]
Alias: `paseo agent inspect <id>`. Prints detailed agent metadata: ID, name, provider, model, thinking option, status, archive state, mode, `cwd`, timestamps, last token usage and cost, capabilities, available modes, pending permissions, worktree, and parent agent ID.

```bash
paseo inspect abc123
paseo inspect abc123 --json
```

:::

:::entry[`paseo stop [id]` — Interrupt a running agent {#paseo-stop}]
Alias: `paseo agent stop [id]`. Interrupts a running agent's active turn. Idle agents are a no-op. Requires `[id]`, `--all`, or `--cwd`.

| Flag           | Description                                                                  |
| -------------- | ---------------------------------------------------------------------------- |
| `--all`        | Interrupt all non-archived running agents on the host.                       |
| `--cwd <path>` | Interrupt all non-archived running agents in `<path>` or its subdirectories. |

```bash
paseo stop abc123
paseo stop --cwd ~/dev/my-app
paseo stop --all
```

:::

:::entry[`paseo archive <id>` — Archive an agent {#paseo-archive}]
Alias: `paseo agent archive <id>`. Soft-deletes an agent and removes it from active listings. `<id>` accepts an ID, prefix, or name. Fails with `AGENT_RUNNING` on a running agent unless `--force` is passed.

| Flag      | Description                                    |
| --------- | ---------------------------------------------- |
| `--force` | Interrupt a running agent before archiving it. |

```bash
paseo archive abc123
paseo archive abc123 --force
```

:::

:::entry[`paseo delete [id]` — Permanently delete an agent {#paseo-delete}]
Alias: `paseo agent delete [id]`. Interrupts running agents if needed and permanently removes them from daemon history. Requires `[id]`, `--all`, or `--cwd`.

| Flag           | Description                                                               |
| -------------- | ------------------------------------------------------------------------- |
| `--all`        | Delete all agents on the host, including archived agents.                 |
| `--cwd <path>` | Delete all agents (including archived) in `<path>` or its subdirectories. |

```bash
paseo delete abc123
paseo delete --cwd ~/dev/my-app
```

:::

:::entry[`paseo import <id>` — Import a provider session {#paseo-import}]
Alias: `paseo agent import <id>`. Imports an existing provider session or thread ID as a Paseo agent.

| Flag                    | Description                                                                         |
| ----------------------- | ----------------------------------------------------------------------------------- |
| `--provider <provider>` | Agent provider ID (required).                                                       |
| `--cwd <path>`          | Working directory for providers that require it. Defaults to the current directory. |
| `--label <key=value>`   | Add a label to the imported agent (repeatable).                                     |

```bash
paseo import --provider codex --cwd ~/dev/my-app thread_01abc
```

:::

:::entry[`paseo agent <open|mode|reload|detach|update>` — Advanced agent operations {#paseo-agent}]
Manages additional agent lifecycle actions. `paseo agent` also exposes subcommands for every top-level agent command (`ls`, `run`, `import`, `attach`, `logs`, `stop`, `delete`, `send`, `inspect`, `wait`, `archive`).

| Subcommand                     | Flags and behavior                                                                                                                                                                                     |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `paseo agent open <agent-id>`  | Open an existing agent in Paseo Desktop. `--server <server-id>` overrides the local daemon server ID.                                                                                                  |
| `paseo agent mode <id> [mode]` | Switch an agent's operational mode. Pass `--list` to display available modes instead of changing it.                                                                                                   |
| `paseo agent reload <id>`      | Restart the underlying provider process for an agent (accepts ID, prefix, or name).                                                                                                                    |
| `paseo agent detach <id>`      | Make a subagent independent without stopping or moving it (accepts ID, prefix, or name).                                                                                                               |
| `paseo agent update <id>`      | Update metadata (`--name <name>`, `--label <label>`, repeatable or comma-separated) or runtime thinking level (`--thinking <id>`). Do not combine `--thinking` with `--name` or `--label` in one call. |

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

## Workspaces, projects, and scripts {#workspaces-projects-and-scripts}

:::entry[`paseo workspace <create|ls|rename|archive|setup>` — Manage workspaces {#paseo-workspace}]
Creates, lists, renames, sets up, and archives workspaces.

| Subcommand                                      | Description                                                                               |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `paseo workspace create`                        | Create a workspace backed by a managed directory, local directory, or git worktree.       |
| `paseo workspace ls`                            | List active workspaces. Pass `--background` to include background workspaces.             |
| `paseo workspace rename <workspace-id> [title]` | Set a workspace title, or pass `--reset` to revert to the branch or directory name.       |
| `paseo workspace archive <workspace-id>`        | Archive a workspace and its sessions. Pass `--force` to proceed despite archive warnings. |
| `paseo workspace setup <workspace-id>`          | Allow and run workspace setup for a workspace.                                            |

**`workspace create` flags**:

| Flag                                     | Description                                                                                                                                        |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--isolation <local\|worktree\|managed>` | Backing isolation. Defaults to `managed` when `--path`, `--project`, and worktree options are all omitted; required when any of them are provided. |
| `--path <path>`                          | Local directory or source git checkout (default: current directory). Forbidden with `--isolation managed`.                                         |
| `--project <id>`                         | Existing project ID to own the workspace. Forbidden with `--isolation managed`.                                                                    |
| `--title <title>`                        | User-visible workspace title.                                                                                                                      |
| `--mode <mode>`                          | Worktree mode: `branch-off` (default), `checkout-branch`, or `checkout-pr`. Requires `--isolation worktree`.                                       |
| `--worktree-slug <slug>`                 | Managed worktree path slug. Requires `--isolation worktree`.                                                                                       |
| `--new-branch <name>`                    | New branch name for `--mode branch-off`.                                                                                                           |
| `--base <ref>`                           | Base ref for `--mode branch-off`. A bare branch resolves remote-first; use `refs/heads/<name>` for local commits.                                  |
| `--branch <name>`                        | Existing branch for `--mode checkout-branch` (required in that mode).                                                                              |
| `--pr-number <n>`                        | Pull request or change request number for `--mode checkout-pr` (required in that mode).                                                            |
| `--forge <forge>`                        | Forge for `--mode checkout-pr` (defaults to the source checkout's forge).                                                                          |
| `--background`                           | Hide the workspace from default listings and the sidebar. Visibility is fixed at creation.                                                         |
| `--no-background`                        | Force a visible workspace instead of inheriting background visibility from a calling agent.                                                        |

```bash
paseo workspace create
paseo workspace create --isolation local --path ~/dev/my-app --title main
paseo workspace create --isolation worktree --path ~/dev/my-app --mode branch-off --new-branch feat/auth --base origin/main
paseo workspace ls --background
paseo workspace rename ws_123 "Auth rework"
paseo workspace archive ws_123
```

:::

:::entry[`paseo project <create|ls|rename|delete>` — Manage projects {#paseo-project}]
Registers and manages project roots on the selected daemon.

| Subcommand                                 | Flags and behavior                                                                                                                                                                                                   |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `paseo project create [path]`              | Register a directory as a project. Defaults to the current directory (pass a daemon-local path when using `--host`).                                                                                                 |
| `paseo project ls`                         | List projects known to the daemon.                                                                                                                                                                                   |
| `paseo project rename <project-id> [name]` | Set a custom project display name, or pass `--reset` to revert to the directory name.                                                                                                                                |
| `paseo project delete <project-id>`        | Archive active workspaces, dispose Paseo-managed worktrees, and remove the project without deleting the project directory. Exits `1` with `PROJECT_REMOVE_BLOCKED` on workspace warnings unless `--force` is passed. |

```bash
paseo project create ~/dev/my-app
paseo project ls
paseo project rename prj_0123456789abcdef "My app"
paseo project delete prj_0123456789abcdef --force
```

:::

:::entry[`paseo clone <repo>` — Clone a repository into a workspace {#paseo-clone}]
Clones a GitHub `owner/repo` shorthand or full git remote URL into a target parent directory and registers it as a Paseo workspace.

| Flag                      | Description                                                 |
| ------------------------- | ----------------------------------------------------------- |
| `--dir <path>`            | Parent directory to clone into (required).                  |
| `--protocol <https\|ssh>` | Transport protocol for `owner/repo` shorthand repositories. |

```bash
paseo clone getpaseo/paseo --dir ~/dev --protocol ssh
```

:::

:::entry[`paseo script <ls|start|stop>` — Manage workspace scripts {#paseo-script}]
Lists, starts, and stops scripts and services configured in a workspace's `paseo.json`.

| Subcommand                  | Description                                                                                                                      |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `paseo script ls`           | List configured scripts with lifecycle, supervised terminal ID, service port, local URL (`http://localhost:<port>`), and health. |
| `paseo script start <name>` | Start a configured script through Paseo's managed launcher.                                                                      |
| `paseo script stop <name>`  | Stop a running script through its supervised terminal.                                                                           |

**Shared selection flags**:

| Flag                         | Description                                                                  |
| ---------------------------- | ---------------------------------------------------------------------------- |
| `--cwd <path>`               | Workspace directory. Defaults to the current directory.                      |
| `--workspace <workspace-id>` | Explicit workspace ID (required when multiple workspaces share a directory). |

```bash
paseo script ls --workspace ws_123
paseo script start web
paseo script stop web
```

:::

:::entry[`paseo terminal <ls|create|kill|capture|send-keys>` — Manage workspace terminals {#paseo-terminal}]
Creates, lists, reads, drives, and kills workspace-scoped PTY terminals.

| Subcommand                                         | Flags and behavior                                                                                                                                                                    |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `paseo terminal ls`                                | List terminals. `--all` lists across all workspaces (conflicts with `--cwd` and `--workspace`); `--workspace <id>` filters by workspace; `--cwd <path>` filters by directory.         |
| `paseo terminal create`                            | Create a terminal. `--workspace <id>` sets the owning workspace; `--cwd <path>` sets the process directory (defaults to the workspace directory); `--name <name>` names the terminal. |
| `paseo terminal kill <terminal-id>`                | Kill a terminal by ID, ID prefix, or name.                                                                                                                                            |
| `paseo terminal capture <terminal-id>`             | Capture output lines. `--start <n>`, `--end <n>`, `-S, --scrollback` (start from beginning of scrollback), `--ansi` (preserve ANSI escape codes), `--json`.                           |
| `paseo terminal send-keys <terminal-id> <keys...>` | Send key tokens (`Enter`, `C-c`, `Up`, and so on) or text. `-l, --literal` sends raw text without interpreting special tokens; `--json`.                                              |

```bash
paseo terminal create --workspace ws_123 --name Development
paseo terminal send-keys term_1 -l "npm test"
paseo terminal send-keys term_1 Enter
paseo terminal capture term_1 --scrollback
paseo terminal kill term_1
```

:::

## Schedules and heartbeats {#schedules-and-heartbeats}

:::entry[`paseo schedule <create|ls|inspect|logs|pause|resume|run-once|update|delete>` — Manage schedules {#paseo-schedule}]
Manages recurring cron schedules that start a fresh agent on every run. Run workspaces are archived when each run ends by default; pass `--no-archive-on-finish` to `create` or `update` to [keep subsequent run workspaces](/docs/schedules#keep-run-workspaces) active (the **Archive on finish** option in the app).

| Subcommand                       | Description                                                                            |
| -------------------------------- | -------------------------------------------------------------------------------------- |
| `paseo schedule create <prompt>` | Create a new-agent schedule.                                                           |
| `paseo schedule ls`              | List new-agent schedules. Pass `--all` to include schedules targeting existing agents. |
| `paseo schedule inspect <id>`    | Show schedule configuration and run summary.                                           |
| `paseo schedule logs <id>`       | Show recent runs and output for a schedule.                                            |
| `paseo schedule pause <id>`      | Pause an active schedule.                                                              |
| `paseo schedule resume <id>`     | Resume a paused schedule.                                                              |
| `paseo schedule run-once <id>`   | Trigger one immediate run without changing the schedule's cadence.                     |
| `paseo schedule update <id>`     | Update an existing schedule in place.                                                  |
| `paseo schedule delete <id>`     | Permanently delete a schedule.                                                         |

**`schedule create` and `schedule update` flags**:

| Flag                      | Availability       | Description                                                                           |
| ------------------------- | ------------------ | ------------------------------------------------------------------------------------- |
| `--every <duration>`      | `create`, `update` | Cron-compatible cadence preset (for example `5m`, `1h`). Compiled to five-field cron. |
| `--cron <expr>`           | `create`, `update` | Five-field cron expression.                                                           |
| `--timezone <iana>`       | `create`, `update` | IANA time zone for cron cadence (default `UTC`). Requires `--cron` on `update`.       |
| `--name <name>`           | `create`, `update` | Schedule name. On `update`, an empty string clears the name.                          |
| `--prompt <text>`         | `update`           | Replace the schedule prompt.                                                          |
| `--provider <provider>`   | `create`, `update` | Provider, or `provider/model` (for example `codex/gpt-5.4`).                          |
| `--model <model>`         | `update`           | Model ID for new-agent target.                                                        |
| `--mode <mode>`           | `create`, `update` | Provider-specific operational mode.                                                   |
| `--thinking <id>`         | `create`           | Thinking option ID for new-agent runs.                                                |
| `--cwd <path>`            | `create`, `update` | Working directory (default: current directory; required with `--host`).               |
| `--run-now`               | `create`           | Start one immediate run on creation.                                                  |
| `--archive-on-finish`     | `create`, `update` | Archive each run's workspace when the run ends (default).                             |
| `--no-archive-on-finish`  | `create`, `update` | Keep each run's workspace and agent active (**Archive on finish** off).               |
| `--max-runs <n>`          | `create`, `update` | Maximum number of runs.                                                               |
| `--no-max-runs`           | `update`           | Clear the max-runs limit.                                                             |
| `--expires-in <duration>` | `create`, `update` | Relative time to live (for example `10h`).                                            |
| `--no-expires-in`         | `update`           | Clear the expiration time.                                                            |

```bash
paseo schedule create --every 30m --name overnight-refactor --provider codex/gpt-5.4 --cwd ~/dev/my-app --max-runs 16 --expires-in 10h "Continue the refactor."
paseo schedule create --cron "0 9 * * 1-5" --timezone America/New_York --no-archive-on-finish --cwd ~/dev/my-app "Triage overnight CI failures."
paseo schedule update sched_123 --every 10m --no-max-runs
```

:::

:::entry[`paseo heartbeat <create|update|delete>` — Manage agent heartbeats {#paseo-heartbeat}]
Creates, updates, or deletes recurring cron prompts sent back into the calling agent's own conversation. Requires `PASEO_AGENT_ID` (must run inside a Paseo agent). Heartbeats require a raw five-field `--cron` expression and do not support `--every`.

| Subcommand                        | Flags and behavior                                                                                             |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `paseo heartbeat create <prompt>` | `--cron <expr>` (required), `--timezone <iana>`, `--name <name>`, `--max-runs <n>`, `--expires-in <duration>`. |
| `paseo heartbeat update <id>`     | `--cron <expr>` (required), `--timezone <iana>`. Changes cadence only; target and prompt stay fixed.           |
| `paseo heartbeat delete <id>`     | Delete a heartbeat owned by the calling agent.                                                                 |

```bash
paseo heartbeat create --cron "*/20 * * * *" --name build-watch "Check CI status and report blockers."
paseo heartbeat update hb_123 --cron "*/10 * * * *"
paseo heartbeat delete hb_123
```

:::

## Daemon and server {#daemon-and-server}

:::entry[`paseo onboard` — Run first-time setup {#paseo-onboard}]
Runs first-time setup, persists configuration, starts the local daemon (or reloads if already running), and prints pairing instructions. Running bare `paseo` (or `paseo --relay` / `paseo --no-relay`) invokes `paseo onboard`. Running `paseo <directory>` opens Paseo Desktop at that directory instead. Local-only (rejects `--host`).

| Flag                             | Description                                                                                                                                                                                                                          |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--home <path>`                  | Local daemon home (default `~/.paseo`).                                                                                                                                                                                              |
| `--listen <listen>`              | Listen target (`host:port`, port, or Unix socket path). Cannot be combined with `--port`.                                                                                                                                            |
| `--port <port>`                  | TCP port to listen on (default `6767`). Cannot be combined with `--listen`.                                                                                                                                                          |
| `--relay`                        | Enable relay connection without prompting.                                                                                                                                                                                           |
| `--no-relay`                     | Disable relay connection and skip pairing output.                                                                                                                                                                                    |
| `--no-mcp`                       | Set legacy `daemon.mcp.enabled` to `false`. Ignored if `daemon.tools.enabled` is explicitly `true` (set `daemon.tools.enabled: false` directly instead). Does not disable the external HTTP MCP server (`daemon.mcpServer.enabled`). |
| `--hostnames <hosts>`            | Allowed hostnames (comma-separated, for example `"myhost,.example.com"`, or `"true"` for any).                                                                                                                                       |
| `--timeout <seconds>`            | Maximum time to wait for daemon readiness (default `600`).                                                                                                                                                                           |
| `--voice <ask\|enable\|disable>` | Voice feature setup mode (default `ask`; non-TTY defaults to disabled).                                                                                                                                                              |

```bash
paseo onboard --port 6767 --no-relay
paseo ~/dev/my-app
```

:::

:::entry[`paseo daemon <start|run|stop|status|restart|reload|pair|config|set-password>` — Manage the daemon {#paseo-daemon}]
Controls local and remote Paseo daemons. Root aliases exist for `paseo start`, `paseo status`, `paseo restart`, `paseo reload`, and `paseo pair` (root `paseo run` and `paseo stop` remain agent commands).

| Subcommand                              | Scope             | Flags and behavior                                                                                                                                                                                                                                                                                                                                           |
| --------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `paseo daemon start`                    | Local (`--home`)  | Start a managed background daemon from `config.json`. Ignores inherited daemon-setting env overrides (`PORT`, `PASEO_LISTEN`, relay, voice, web UI). `--timeout <seconds>` sets the readiness deadline (default `600`).                                                                                                                                      |
| `paseo daemon run`                      | Local (`--home`)  | Run the daemon in the foreground for deployments, honoring environment overrides such as `PASEO_LISTEN` and `PASEO_RELAY_ENABLED`. Returns `already_running` if a live supervisor owns the home.                                                                                                                                                             |
| `paseo daemon stop`                     | Local or `--host` | Stop the daemon. `--timeout <seconds>` (default `15`), `--force` (local `--home` only; permits forced process-tree cleanup; cannot combine with `--keep-terminals`), `--keep-terminals` (leave terminals running for the next daemon), `--kill-timeout <seconds>` (default `3`).                                                                             |
| `paseo daemon status`                   | Local or `--host` | Report local supervisor state, published endpoint, configured listen address, RPC reachability, and the live relay connection.                                                                                                                                                                                                                               |
| `paseo daemon restart`                  | Local or `--host` | Request a replacement worker from the existing supervisor while retaining launch arguments. `--timeout <seconds>` (default `600`), `--kill-terminals` (close terminals instead of preserving them).                                                                                                                                                          |
| `paseo daemon reload`                   | Local or `--host` | Validate and apply runtime-safe `config.json` changes without restarting. Reports `appliedPaths`, `restartRequiredPaths`, and `overrideControlledPaths`.                                                                                                                                                                                                     |
| `paseo daemon pair`                     | Local or `--host` | Print the pairing QR code, link, and relay connection URI. Fails with `RELAY_DISABLED` when relay is off unless `--relay` is passed.                                                                                                                                                                                                                         |
| `paseo daemon config <get\|set\|unset>` | Local (`--home`)  | Read or edit `config.json` and reload if running: `get [path]`, `set <path> <value>` (`--string` prevents JSON parsing), `unset <path>`. Sensitive keys are redacted in `get`. Relay addresses are saved as `host:port`, and a [relay setting](/docs/server/remote-access#use-your-own-relay) that the running daemon takes from the environment is refused. |
| `paseo daemon set-password`             | Local (`--home`)  | Set or change the host password interactively. Pass `--remove` to clear it. Access control stays as it is.                                                                                                                                                                                                                                                   |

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

## Connected hosts and access {#connected-hosts-and-access}

:::entry[`paseo host <ls|add|inspect|update|enable|disable|rm>` — Manage connected hosts {#paseo-host}]
Manages remote daemon connections saved on the selected daemon. Targets are addressed by `registrationId`, not by label. Credentials are omitted from JSON output.

| Subcommand                             | Flags and behavior                                                                                                                                                                                                                      |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `paseo host ls`                        | List saved host registrations, including disabled and failed entries.                                                                                                                                                                   |
| `paseo host add <connection>`          | Save a host connection (TCP/`host:port`, `ws://`/`wss://`, socket/pipe, `ssh://`, or relay/pairing URL). `--label <name>`, `--meta <key=value>` (repeatable).                                                                           |
| `paseo host inspect <registration-id>` | Show safe connection details, status, and recovery guidance.                                                                                                                                                                            |
| `paseo host update <registration-id>`  | Update registration fields: `--label <name>`, `--connection <connection>`, `--replace-identity` (accept a changed destination identity), `--meta <key=value>` (repeatable; replaces supplied keys), `--remove-meta <key>` (repeatable). |
| `paseo host enable <registration-id>`  | Enable a disabled host registration.                                                                                                                                                                                                    |
| `paseo host disable <registration-id>` | Disable a host registration without removing it.                                                                                                                                                                                        |
| `paseo host rm <registration-id>`      | Remove a saved registration. Running agents and workspaces on that host continue running.                                                                                                                                               |

```bash
paseo host add 'ssh://deploy@build-box' --label build-box --meta team=infra
paseo host ls --json
paseo host update hst_123 --connection 'ssh://deploy@new-box' --replace-identity
paseo host rm hst_123
```

:::

:::entry[`paseo access <status|enable|disable|require-relay-invites|invite|ls|revoke>` — Manage access control {#paseo-access}]
Turns access control on or off and manages accounts, signed-in devices, and single-use invites. Works against a running daemon or directly against `paseo.db` when the local daemon is stopped.

| Subcommand                           | Flags and behavior                                                                                                                                                                                                                     |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `paseo access status`                | Show whether access control is on, whether invite-only relay is on, and which account you are using.                                                                                                                                   |
| `paseo access enable`                | Require a saved sign-in, an invite, or the host password on every remote route. Also turns on invite-only relay.                                                                                                                       |
| `paseo access disable`               | Let direct connections connect with no sign-in required. Invite-only relay stays on, and a host password, if set, is still required.                                                                                                   |
| `paseo access require-relay-invites` | Turn on invite-only relay and leave direct connections as they are. Cannot be undone.                                                                                                                                                  |
| `paseo access invite`                | Create a single-use invite. `--account <name>` invites a new person; `--add-device <accountId>` adds a device to an existing account; `--role <collaborator\|owner>` (default `collaborator`); `--expires <duration>` (default `24h`). |
| `paseo access ls`                    | List accounts (with role `owner`, `collaborator`, or `service`), signed-in devices, and pending invites.                                                                                                                               |
| `paseo access revoke <id>`           | Remove an account (`acc_`), sign out a device (`cred_`), or revoke an invite (`inv_`). Disconnects active sessions immediately.                                                                                                        |

```bash
paseo access enable
paseo access invite --account Alex --role collaborator --expires 1h
paseo access invite --add-device owner
paseo access ls
paseo access revoke cred_123
```

:::

:::entry[`paseo permit <ls|allow|deny>` — Manage permission requests {#paseo-permit}]
Lists, approves, or denies pending tool-permission requests from agents.

| Subcommand                            | Flags and behavior                                                                                                                                         |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `paseo permit ls`                     | List all pending permission requests across agents.                                                                                                        |
| `paseo permit allow <agent> [req_id]` | Approve a request. `--all` approves all pending requests for `<agent>`; `--input <json>` passes modified tool input parameters.                            |
| `paseo permit deny <agent> [req_id]`  | Deny a request. `--all` denies all pending requests for `<agent>`; `--message <msg>` provides a denial reason; `--interrupt` stops the agent after denial. |

```bash
paseo permit ls
paseo permit allow abc123 --all
paseo permit deny abc123 req_456 --message "Do not push directly" --interrupt
```

:::

## Providers, usage, and plugins {#providers-usage-and-plugins}

:::entry[`paseo provider <ls|models|diagnostic>` — Inspect agent providers {#paseo-provider}]
Inspects configured agent providers, available models, and daemon runtime diagnostics.

| Subcommand                             | Flags and behavior                                                                                                               |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `paseo provider ls`                    | List configured providers and availability status.                                                                               |
| `paseo provider models <provider>`     | List models for a provider. Pass `--thinking` to include thinking option IDs per model.                                          |
| `paseo provider diagnostic <provider>` | Report configured command, daemon `PATH` and shell, matching binaries, resolved path, version, model count, and provider status. |

```bash
paseo provider ls
paseo provider models codex --thinking
paseo provider diagnostic claude --json
```

:::

:::entry[`paseo usage [ls|inspect]` — Show account usage reports {#paseo-usage}]
Shows account quotas and balances reported by the host's usage sources. Bare `paseo usage` is equivalent to `paseo usage ls`. Uses the host's five-minute cache unless `--refresh` is passed.

| Subcommand                        | Flags and behavior                                                                                                                                                                          |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `paseo usage ls`                  | List account usage reports. `--agent <id>` selects the account quota associated with that agent (not token consumption); `--refresh` bypasses the cache.                                    |
| `paseo usage inspect <report-id>` | Show the complete report for an exact opaque Report ID, including reset times, balances, plan details, and login errors. `--refresh` bypasses the cache. Cannot be combined with `--agent`. |

```bash
paseo usage
paseo usage ls --agent abc123 --refresh
paseo usage inspect claude:default --json
```

:::

:::entry[`paseo plugin <init|ls|logs|install|update|reload|enable|disable|require|unrequire|remove>` — Manage plugins {#paseo-plugin}]
Scaffolds and manages trusted, unsandboxed plugins on a daemon. `install` has the alias `add`.

| Subcommand                      | Flags and behavior                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `paseo plugin init <directory>` | Scaffold a typecheckable local plugin. `--id <id>` sets the manifest ID (defaults to directory name); `--server-only` omits client UI files and React dependencies.                                                                                                                                                                                                 |
| `paseo plugin ls [id]`          | List configured plugins (or one plugin by ID) without contacting remote sources.                                                                                                                                                                                                                                                                                    |
| `paseo plugin logs <id>`        | Show recent daemon-side stdout and stderr for a plugin.                                                                                                                                                                                                                                                                                                             |
| `paseo plugin install <source>` | Alias `add`. Trust and install from registry (`owner/slug`), local directory (`./plugin`), Git (`git:owner/repo` or URL, optional `:subdir`), or `npm:`. `--id <id>` overrides the runtime ID; `--ref <ref>` pins a Git ref; `--path <path>` sets a subdirectory. `--require` also marks the installed plugin [required](/docs/reference/plugins#required-plugins). |
| `paseo plugin update [id]`      | Review and apply updates. `--all` checks all plugins; `--check` lists updates without installing; `--yes` applies without prompting; `--ref <ref>` applies a Git ref; `--version <version>` applies an npm version, tag, or range.                                                                                                                                  |
| `paseo plugin reload <id>`      | Stop and restart a plugin, waiting behind queued plugin work.                                                                                                                                                                                                                                                                                                       |
| `paseo plugin enable <id>`      | Enable a disabled plugin.                                                                                                                                                                                                                                                                                                                                           |
| `paseo plugin disable <id>`     | Disable a plugin without removing its configuration.                                                                                                                                                                                                                                                                                                                |
| `paseo plugin require <id>`     | Mark a plugin as required for the daemon to start and stay running. Pass `--offline` to edit local `config.json` directly when the daemon is stopped.                                                                                                                                                                                                               |
| `paseo plugin unrequire <id>`   | Clear the required flag from a plugin. Pass `--offline` when the local daemon is stopped.                                                                                                                                                                                                                                                                           |
| `paseo plugin remove <id>`      | Remove a plugin's configuration from the daemon.                                                                                                                                                                                                                                                                                                                    |

```bash
paseo plugin init ./my-plugin --server-only
paseo plugin install owner/slug
paseo plugin install owner/slug --require
paseo plugin update --all --check
paseo plugin require my-plugin --offline
```

:::

:::entry[`paseo auth <ls|login|start|observe|input|cancel|disconnect|revoke>` — Manage plugin authentication sources {#paseo-auth}]
Signs in to, observes, and disconnects plugin [authentication sources](/docs/reference/plugins#authentication-sources) on the selected host. Independent of agent providers and daemon pairing. Keep the same target and `PASEO_HOME` across a sign-in journey because `PASEO_HOME/cli-client-id` owns attempt observation and input.

| Subcommand                          | Flags and behavior                                                                                                                                                                                                             |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `paseo auth ls`                     | List authentication sources, method IDs, status, and any environment variable override (`via: "env_override"`, `envKey`).                                                                                                      |
| `paseo auth login <source-id>`      | Interactive sign-in. `--method <method-id>` selects a method when more than one exists; `--no-open` keeps browser links closed and sets `isLocalClient: false` for headless or remote clients. Ctrl-C cancels and exits `130`. |
| `paseo auth start <source-id>`      | Start an attempt asynchronously and return a receipt immediately. `--method <method-id>`.                                                                                                                                      |
| `paseo auth observe <attempt-id>`   | Return the current attempt snapshot and next commands. Pass `--wait` to wait for completion (returns exit code `2` when a non-interactive caller must supply input; resumes interactive prompts on a human terminal).          |
| `paseo auth input <attempt-id>`     | Submit prompt input (max 16384 chars; one trailing line ending stripped). `--prompt <prompt-id>` (required), plus either `--file <path>` (UTF-8 file) or `--stdin` (pipe). Never pass secrets as positional arguments.         |
| `paseo auth cancel <attempt-id>`    | Request cancellation. Reports `cancelled`, `terminal`, or `too_late` (exit code `2` once the host admits a credential save).                                                                                                   |
| `paseo auth disconnect <source-id>` | Clear the local saved login for `<source-id>`. Existing sessions can keep credentials already issued to them.                                                                                                                  |
| `paseo auth revoke <source-id>`     | Available when the source supports remote revocation. Revokes remotely before clearing the local login; retains local state if remote revocation fails.                                                                        |

**Exit codes**: `0` for success or an active one-shot receipt, `1` for a failed, expired, or cancelled attempt or command error, `2` for required non-interactive input or `too_late` cancellation, and `130` for Ctrl-C during observation or method selection.

```bash
paseo auth ls
paseo auth login synthetic-auth --no-open
paseo auth start <source-id> --method <method-id> --json
secret-manager read <entry> | paseo auth input <attempt-id> --prompt <prompt-id> --stdin --json
paseo auth observe <attempt-id> --wait --json
paseo auth disconnect <source-id>
```

:::

:::entry[`paseo hooks [agent] [event]` — Deprecated no-op {#paseo-hooks}]
Retained as a silent exit-0 no-op so leftover terminal agent hook entries in uncleaned configs never fail an agent session. Terminal agent status is now reported natively via OSC 7501.

```bash
paseo hooks claude stop
```

:::

## Paseo Hub {#hub}

:::entry[`paseo hub <login|init|connect|status|disconnect|permissions|projects|export|deploy|run|logout>` — Manage Paseo Hub {#paseo-hub}]
Authenticates with Paseo Hub, enrolls daemons, manages daemon permissions, and exports, deploys, or runs Hub triggers.

| Subcommand                                    | Flags and behavior                                                                                                                                                                                                                                       |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `paseo hub login [origin]`                    | Open the Hub approval page and store an organization-scoped CLI credential under `PASEO_HOME`.                                                                                                                                                           |
| `paseo hub init`                              | Interactive TTY wizard that signs in, connects the daemon, and writes a starter trigger under `.paseo/triggers/`.                                                                                                                                        |
| `paseo hub connect [origin]`                  | Enroll the selected daemon with a Hub. `--api-key <secret>`, `--permission <permission...>` (grant daemon permissions during enrollment).                                                                                                                |
| `paseo hub status`                            | Show the selected daemon's current Hub relationship.                                                                                                                                                                                                     |
| `paseo hub disconnect`                        | Disconnect the daemon from its Hub. `--force` removes local authority without notifying the Hub.                                                                                                                                                         |
| `paseo hub permissions <list\|grant\|revoke>` | `list` shows granted daemon permissions; `grant <permission>` and `revoke <permission>` update them (for example `hub.execute`).                                                                                                                         |
| `paseo hub projects`                          | List legacy projects in the authenticated organization. `--hub <origin>`, `--api-key <secret>`.                                                                                                                                                          |
| `paseo hub export [directory]`                | Export active Hub triggers as one YAML file per trigger (default directory: `.paseo/triggers`). `--hub <origin>`, `--api-key <secret>`, `--force` (overwrite differing files).                                                                           |
| `paseo hub deploy`                            | Validate and install `.paseo/triggers/*.yml` from the repository root. `--dry-run` validates without installing; `-p, --project <slug>` deploys a legacy project bundle; `--hub <origin>`, `--api-key <secret>`.                                         |
| `paseo hub run [trigger] [prompt]`            | Dispatch a `manual.run` trigger. `-i, --input <name=value>` (repeatable), `--prompt-file <path>`, `--actor <name>` (default `paseo-cli`), `--delivery-key <key>` (idempotent retry key), `-p, --project <slug>`, `--hub <origin>`, `--api-key <secret>`. |
| `paseo hub logout`                            | Remove the stored Hub CLI login. `--disconnect-daemon` also disconnects a daemon on the same Hub; `--force` removes daemon authority without notifying the Hub.                                                                                          |

**Destination and credential precedence**: origin resolves from `[origin]` / `--hub`, then `PASEO_HUB_URL`, then the active stored login, then `https://hub.paseo.sh`. Credentials resolve from `--api-key`, then `PASEO_HUB_API_KEY`, then a stored login matching the exact origin.

```bash
paseo hub login
paseo hub connect --permission hub.execute
paseo hub deploy --dry-run
paseo hub run deploy -i environment=staging "ship the hotfix"
```

:::

## Global options {#global-options}

Global options can be placed before or after the command name.

| Flag                               | Default    | Description                                                                                                                                                   |
| ---------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-v, --version`                    | —          | Print the CLI version and exit.                                                                                                                               |
| `-o, --format <table\|json\|yaml>` | `table`    | Output format: `table`, `json`, or `yaml`.                                                                                                                    |
| `--json`                           | `false`    | Alias for `--format json`.                                                                                                                                    |
| `-q, --quiet`                      | `false`    | Minimal output (IDs only).                                                                                                                                    |
| `--no-headers`                     | `false`    | Omit table header rows.                                                                                                                                       |
| `--no-color`                       | `false`    | Disable ANSI colors in terminal output.                                                                                                                       |
| `--host <host>`                    | —          | Explicit daemon endpoint (`host:port`, `ws://`/`wss://`, Unix socket, Windows pipe, `ssh://`, or pairing offer URL). Overrides `PASEO_HOST` and `PASEO_HOME`. |
| `--home <path>`                    | `~/.paseo` | Local daemon home directory. Overrides `PASEO_HOME` and `PASEO_HOST`.                                                                                         |

Passing both `--home` and `--host`, conflicting duplicates of either flag, or setting both `PASEO_HOME` and `PASEO_HOST` without a CLI flag fails with `TARGET_AMBIGUOUS`. Local-only commands (`onboard`, `start`, `daemon run`, `daemon config`, `daemon set-password`) reject `--host` and ignore `PASEO_HOST`.
