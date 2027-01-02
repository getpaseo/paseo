---
title: MCP tools
description: Complete reference for all 71 built-in Paseo MCP tools, scopes, parameters, defaults, and browser error codes.
nav: MCP tools
order: 71
category: References
---

# MCP tools

Complete reference for Paseo's 71 built-in tools across two scopes:

- **`both` (40 tools)**: available to internal Paseo agents and external `/mcp` clients (subject to client access presets and daemon tool group settings).
- **`agent` (31 tools)**: available only to agents running inside Paseo (subscriptions, heartbeats, change-request watches, voice, and browser automation).

See [MCP server](/docs/mcp) for setup, provider policies, Bearer tokens, and OAuth, and [Browser](/docs/browser) for enabling browser automation.

## Hosts, providers, and profiles {#hosts-providers-and-profiles}

:::entry[`list_hosts` — Discover local and connected hosts {#list_hosts}]
**Scope**: `both` · **Group**: `orchestration` · **Permission**: `daemon.read`

Returns this host and all registered destination hosts with their `serverId` values for fleet-capable tools (`create_workspace`, `list_workspaces`, `inspect_workspace`, `update_workspace`, `create_agent`, `send_agent_prompt`, `get_agent_status`, `get_agent_activity`, `list_agents`, `subscribe_agent`, and `unsubscribe_agent`). Takes no parameters.
:::

:::entry[`list_providers` — List configured agent providers {#list_providers}]
**Scope**: `both` · **Group**: `orchestration` · **Permission**: `daemon.read`

Lists configured agent providers, availability status, and supported modes. Takes no parameters.
:::

:::entry[`list_models` — List models for a provider {#list_models}]
**Scope**: `both` · **Group**: `orchestration` · **Permission**: `daemon.read`

Lists available models and thinking options for a provider.

| Parameter  | Type     | Required | Description                                              |
| ---------- | -------- | -------- | -------------------------------------------------------- |
| `provider` | `string` | Yes      | Provider ID (for example `claude`, `codex`, `opencode`). |

:::

:::entry[`list_profiles` — List saved agent profiles {#list_profiles}]
**Scope**: `both` · **Group**: `orchestration` · **Permission**: `daemon.read`

Returns the host's saved agent profiles (`profiles`) with notes and launch settings. When host usage reporting is enabled, includes a top-level `usage` map keyed by Report ID and attaches matching `usageReportIds` to each profile. Takes no parameters.

`create_agent` has no `profile` parameter. Copy values from the selected profile into `create_agent` (call `list_models` first if the profile omits `model`):

| Profile field                   | `create_agent` field                    |
| ------------------------------- | --------------------------------------- |
| `provider` and optional `model` | `provider` as `provider/model`          |
| `modeId`                        | `settings.modeId`                       |
| `thinkingOptionId`              | `settings.thinkingOptionId`             |
| `systemPrompt`                  | `settings.systemPrompt`                 |
| `options`                       | `settings.features`                     |
| `notes`                         | Selection guidance for the orchestrator |

:::

:::entry[`inspect_provider` — Inspect provider capabilities and draft features {#inspect_provider}]
**Scope**: `both` · **Group**: `orchestration` · **Permission**: `daemon.read`

Returns compact provider capabilities, modes, and draft feature controls for a provider or `provider/model`.

| Parameter  | Type     | Required  | Description                                                                                          |
| ---------- | -------- | --------- | ---------------------------------------------------------------------------------------------------- |
| `provider` | `string` | Yes       | Provider ID or `provider/model` (for example `codex` or `codex/gpt-5.4`).                            |
| `cwd`      | `string` | Top-level | Working directory for resolving feature availability. Defaults to the caller's `cwd` in agent scope. |
| `settings` | `object` | No        | Optional draft settings: `{ modeId?, model?, thinkingOptionId?, features? }`.                        |

:::

## Workspaces {#workspaces}

:::entry[`create_workspace` — Create a workspace {#create_workspace}]
**Scope**: `both` · **Group**: `orchestration` · **Permission**: `workspace.manage`

Creates a workspace backed by an existing local directory, a new Paseo-managed git worktree, or a standalone Paseo-managed directory without a project.

| Parameter      | Type                                                 | Required    | Description                                                                                                                                                                          |
| -------------- | ---------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `isolation`    | `"local" \| "worktree" \| "managed"`                 | Yes         | Workspace backing type.                                                                                                                                                              |
| `path`         | `string`                                             | Conditional | Local directory or source git checkout. Defaults to the caller's `cwd` in agent scope; required for top-level `local` (and `worktree` without `projectId`). Forbidden for `managed`. |
| `projectId`    | `string`                                             | No          | Existing project ID to own the workspace. Forbidden for `managed`.                                                                                                                   |
| `title`        | `string`                                             | No          | User-visible workspace title.                                                                                                                                                        |
| `background`   | `boolean`                                            | No          | Hide workspace from default listings and the sidebar. Inherits caller workspace visibility when omitted; defaults to `false` without a caller.                                       |
| `mode`         | `"branch-off" \| "checkout-branch" \| "checkout-pr"` | No          | Worktree mode (requires `isolation: "worktree"`). Default: `"branch-off"`.                                                                                                           |
| `worktreeSlug` | `string`                                             | No          | Managed worktree path slug (requires `isolation: "worktree"`).                                                                                                                       |
| `branchName`   | `string`                                             | No          | New branch name for `mode: "branch-off"`.                                                                                                                                            |
| `baseBranch`   | `string`                                             | No          | Base ref for `mode: "branch-off"`. Defaults to the repo default branch. Bare names resolve remote-first (`origin/<name>`); use `refs/heads/<name>` for local commits.                |
| `branch`       | `string`                                             | Conditional | Existing branch name. Required when `mode` is `"checkout-branch"`.                                                                                                                   |
| `prNumber`     | `integer`                                            | Conditional | Positive PR/MR number. Required when `mode` is `"checkout-pr"`.                                                                                                                      |
| `forge`        | `string`                                             | No          | Forge for `mode: "checkout-pr"`. Defaults to the source checkout's forge.                                                                                                            |
| `metadata`     | `Record<string, unknown>`                            | No          | Initial JSON-serializable metadata keys (`null` values are omitted).                                                                                                                 |
| `serverId`     | `string`                                             | No          | Destination host ID from `list_hosts`. Omit for this host.                                                                                                                           |

:::

:::entry[`list_workspaces` — List active workspaces {#list_workspaces}]
**Scope**: `both` · **Group**: `orchestration` · **Permission**: `workspace.read`

Lists active workspaces as compact rows without inline `metadata`. Returns `{ workspaces, totalCount, hasMore }`.

| Parameter           | Type      | Required | Description                                                                              |
| ------------------- | --------- | -------- | ---------------------------------------------------------------------------------------- |
| `query`             | `string`  | No       | Search query ranked across name, title, branch, project, path, ID, labels, and metadata. |
| `projectId`         | `string`  | No       | Filter to an exact project ID.                                                           |
| `cwd`               | `string`  | No       | Filter to exact or descendant directory path (expands `~`).                              |
| `includeBackground` | `boolean` | No       | Include background workspaces. Default: `false`.                                         |
| `limit`             | `integer` | No       | Maximum workspaces to return (`1..100`). Default: `20`.                                  |
| `serverId`          | `string`  | No       | Destination host ID from `list_hosts`. Omit for this host.                               |

:::

:::entry[`inspect_workspace` — Inspect one workspace {#inspect_workspace}]
**Scope**: `both` · **Group**: `orchestration` · **Permission**: `workspace.read`

Returns full workspace details including `metadata`, branches, labels, status, and timestamps.

| Parameter     | Type     | Required  | Description                                                                                               |
| ------------- | -------- | --------- | --------------------------------------------------------------------------------------------------------- |
| `workspaceId` | `string` | Top-level | Workspace ID to inspect. Omit on the local host in agent scope to inspect the caller's current workspace. |
| `serverId`    | `string` | No        | Destination host ID from `list_hosts`. Omit for this host.                                                |

:::

:::entry[`update_workspace` — Update workspace title and metadata {#update_workspace}]
**Scope**: `both` · **Group**: `orchestration` · **Permission**: `workspace.manage`

Updates a workspace's `title` and/or structured `metadata`. At least one of `title` or `metadata` is required.

| Parameter     | Type                      | Required  | Description                                                                                                                          |
| ------------- | ------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `workspaceId` | `string`                  | Top-level | Workspace ID to update. Omit in agent scope to update the current workspace.                                                         |
| `title`       | `string \| null`          | No        | New title, or `null` to clear and revert to the derived name.                                                                        |
| `metadata`    | `Record<string, unknown>` | No        | Top-level JSON patch: keys replace their values; `null` removes a key. Common keys include `issues`, `body`, `summary`, and `notes`. |
| `serverId`    | `string`                  | No        | Destination host ID from `list_hosts`. Omit for this host.                                                                           |

:::

:::entry[`rename_workspace` — Rename a workspace {#rename_workspace}]
**Scope**: `both` · **Group**: `orchestration` · **Permission**: `workspace.manage`

Sets a workspace's user-visible title.

| Parameter     | Type     | Required  | Description                                                                  |
| ------------- | -------- | --------- | ---------------------------------------------------------------------------- |
| `workspaceId` | `string` | Top-level | Workspace ID to rename. Omit in agent scope to rename the current workspace. |
| `title`       | `string` | Yes       | New non-empty workspace title.                                               |

:::

:::entry[`archive_workspace` — Archive a workspace {#archive_workspace}]
**Scope**: `both` · **Group**: `orchestration` · **Permission**: `workspace.manage`

Archives a workspace and its sessions. If archiving would interrupt work or delete unrecoverable changes, returns `blocked: true` with `warnings` without changing anything unless `force: true` is passed.

| Parameter     | Type      | Required | Description                                                        |
| ------------- | --------- | -------- | ------------------------------------------------------------------ |
| `workspaceId` | `string`  | Yes      | Workspace ID to archive.                                           |
| `force`       | `boolean` | No       | Archive even when safety checks report warnings. Default: `false`. |

:::

## Agents {#agents}

:::entry[`create_agent` — Create and start an agent {#create_agent}]
**Scope**: `both` · **Group**: `orchestration` · **Permission**: `workspace.write`

Creates an agent and starts its initial turn asynchronously (returns without waiting for completion). In agent scope, omitting `workspaceId` attaches the agent as a subagent in the caller's workspace; in top-level scope, omitting `workspaceId` creates a new local workspace.

| Parameter       | Type                     | Required | Description                                                                                                                                              |
| --------------- | ------------------------ | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `title`         | `string`                 | Yes      | Short descriptive title (1–60 characters).                                                                                                               |
| `provider`      | `string`                 | Yes      | Required `provider/model` pair (for example `codex/gpt-5.4`).                                                                                            |
| `initialPrompt` | `string`                 | Yes      | First task to run immediately after creation.                                                                                                            |
| `workspaceId`   | `string`                 | No       | Existing workspace ID.                                                                                                                                   |
| `labels`        | `Record<string, string>` | No       | Labels to set on the agent.                                                                                                                              |
| `settings`      | `object`                 | No       | Initial runtime settings: `{ modeId?, thinkingOptionId?, features?, systemPrompt? }`.                                                                    |
| `background`    | `boolean`                | No       | Hide from tabs, default lists, subagent track, and notifications. Inherits caller visibility when omitted.                                               |
| `detached`      | `boolean`                | No       | Agent-scoped: create an independent agent with no parent link or archive cascade. Default: `false`. Setting `true` flips default `subscribe` to `false`. |
| `subscribe`     | `boolean`                | No       | Agent-scoped: create a durable lifecycle subscription. Default: `true` for attached subagents, `false` when `detached: true` or in top-level scope.      |
| `serverId`      | `string`                 | No       | Destination host ID from `list_hosts`. Omit for this host.                                                                                               |

:::

:::entry[`send_agent_prompt` — Send a prompt to an agent {#send_agent_prompt}]
**Scope**: `both` · **Group**: `orchestration` · **Permission**: `workspace.write`

Sends a prompt to an existing agent and returns immediately without changing subscriptions (reports `subscribed: true | false`).

| Parameter            | Type                                | Required | Description                                                                                                                                                                                                                                     |
| -------------------- | ----------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agentId`            | `string`                            | Yes      | Full agent UUID or unique ID prefix.                                                                                                                                                                                                            |
| `prompt`             | `string`                            | Yes      | Prompt text to send.                                                                                                                                                                                                                            |
| `sessionMode`        | `string`                            | No       | Optional mode ID to apply before running the prompt.                                                                                                                                                                                            |
| `activeTurnBehavior` | `"steer" \| "queue" \| "interrupt"` | No       | Delivery mode when a turn is running. Default in agent scope: `"steer"` (falls back to `"queue"` if the provider cannot steer). Default in top-level scope: `"interrupt"` (`"steer"` falls back to `"interrupt"` if the provider cannot steer). |
| `serverId`           | `string`                            | No       | Destination host ID from `list_hosts`. Omit for this host.                                                                                                                                                                                      |

:::

:::entry[`subscribe_agent` — Subscribe to agent lifecycle updates {#subscribe_agent}]
**Scope**: `agent` · **Group**: `orchestration` · **Permission**: `workspace.read`

Creates or keeps a durable subscription to another agent so the caller is notified when the target settles (idle with no active work or PR watches), errors, needs input, or closes while active. Idempotent; an agent cannot subscribe to itself.

| Parameter  | Type     | Required | Description                                                |
| ---------- | -------- | -------- | ---------------------------------------------------------- |
| `agentId`  | `string` | Yes      | Full agent UUID or unique ID prefix.                       |
| `serverId` | `string` | No       | Destination host ID from `list_hosts`. Omit for this host. |

:::

:::entry[`unsubscribe_agent` — Remove an agent subscription {#unsubscribe_agent}]
**Scope**: `agent` · **Group**: `orchestration` · **Permission**: `workspace.read`

Removes the caller's durable subscription to another agent. Idempotent; succeeds even if already unsubscribed or if the target host is offline.

| Parameter  | Type     | Required | Description                                                |
| ---------- | -------- | -------- | ---------------------------------------------------------- |
| `agentId`  | `string` | Yes      | Full agent UUID or unique ID prefix.                       |
| `serverId` | `string` | No       | Destination host ID from `list_hosts`. Omit for this host. |

:::

:::entry[`list_agent_subscriptions` — List active agent subscriptions {#list_agent_subscriptions}]
**Scope**: `agent` · **Group**: `orchestration` · **Permission**: `workspace.read`

Lists all active durable agent subscriptions owned by the calling agent across all hosts. Takes no parameters.
:::

:::entry[`get_agent_status` — Get an agent snapshot {#get_agent_status}]
**Scope**: `both` · **Group**: `orchestration` · **Permission**: `workspace.read`

Returns `{ status, snapshot }` containing lifecycle state, capabilities, background work, `waitingOn`, and pending permissions.

| Parameter  | Type     | Required | Description                                                |
| ---------- | -------- | -------- | ---------------------------------------------------------- |
| `agentId`  | `string` | Yes      | Full agent UUID or unique ID prefix.                       |
| `serverId` | `string` | No       | Destination host ID from `list_hosts`. Omit for this host. |

:::

:::entry[`get_agent_activity` — Get curated agent timeline summary {#get_agent_activity}]
**Scope**: `both` · **Group**: `orchestration` · **Permission**: `workspace.read`

Returns recent timeline entries as a curated summary (`{ agentId, updateCount?, currentModeId, content }`). Defaults to the newest 200 entries when `limit` is omitted. `updateCount` is omitted only when an older remote host returns a truncated window without reporting the total count.

| Parameter  | Type     | Required | Description                                                                                                       |
| ---------- | -------- | -------- | ----------------------------------------------------------------------------------------------------------------- |
| `agentId`  | `string` | Yes      | Full agent UUID or unique ID prefix.                                                                              |
| `limit`    | `number` | No       | Maximum number of most recent activities to include. Defaults to 200 when omitted; pass a larger number for more. |
| `serverId` | `string` | No       | Destination host ID from `list_hosts`. Omit for this host.                                                        |

:::

:::entry[`list_agents` — List agents across a host {#list_agents}]
**Scope**: `both` · **Group**: `orchestration` · **Permission**: `workspace.read`

Lists agents as compact rows ordered by attention. Returns `{ agents, totalCount, hasMore }`.

| Parameter           | Type                                                                  | Required | Description                                                                                      |
| ------------------- | --------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------ |
| `query`             | `string`                                                              | No       | Search query ranked across title, ID, path, workspace name, branch, project, and provider/model. |
| `workspaceId`       | `string`                                                              | No       | Filter to an exact workspace ID.                                                                 |
| `cwd`               | `string`                                                              | No       | Filter to exact or descendant directory path (expands `~`).                                      |
| `statuses`          | `Array<"initializing" \| "idle" \| "running" \| "error" \| "closed">` | No       | Filter by lifecycle status.                                                                      |
| `labels`            | `Record<string, string>`                                              | No       | Filter by exact label key/value pairs.                                                           |
| `includeArchived`   | `boolean`                                                             | No       | Include archived agents. Default: `false`.                                                       |
| `includeBackground` | `boolean`                                                             | No       | Include background agents and agents in background workspaces. Default: `false`.                 |
| `limit`             | `integer`                                                             | No       | Maximum agents to return (`1..100`). Default: `20`.                                              |
| `serverId`          | `string`                                                              | No       | Destination host ID from `list_hosts`. Omit for this host.                                       |

:::

:::entry[`cancel_agent` — Abort an agent's active run {#cancel_agent}]
**Scope**: `both` · **Group**: `orchestration` · **Permission**: `workspace.write`

Aborts an agent's current run while keeping the agent session alive for future prompts.

| Parameter | Type     | Required | Description                          |
| --------- | -------- | -------- | ------------------------------------ |
| `agentId` | `string` | Yes      | Full agent UUID or unique ID prefix. |

:::

:::entry[`archive_agent` — Archive an agent {#archive_agent}]
**Scope**: `both` · **Group**: `orchestration` · **Permission**: `workspace.write`

Soft-deletes an agent, interrupting an active run if needed, and removes it from active listings.

| Parameter | Type     | Required | Description                          |
| --------- | -------- | -------- | ------------------------------------ |
| `agentId` | `string` | Yes      | Full agent UUID or unique ID prefix. |

:::

:::entry[`kill_agent` — Permanently terminate an agent {#kill_agent}]
**Scope**: `both` · **Group**: `orchestration` · **Permission**: `workspace.write`

Terminates an agent session permanently.

| Parameter | Type     | Required | Description                          |
| --------- | -------- | -------- | ------------------------------------ |
| `agentId` | `string` | Yes      | Full agent UUID or unique ID prefix. |

:::

:::entry[`update_agent` — Update agent metadata and runtime settings {#update_agent}]
**Scope**: `both` · **Group**: `orchestration` · **Permission**: `workspace.write`

Updates an agent's display name, labels, and/or runtime settings. Resumes a stored agent if runtime settings are provided.

| Parameter  | Type                     | Required | Description                                                                                                                                                |
| ---------- | ------------------------ | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agentId`  | `string`                 | Yes      | Full agent UUID or unique ID prefix.                                                                                                                       |
| `name`     | `string`                 | No       | Updated display name.                                                                                                                                      |
| `labels`   | `Record<string, string>` | No       | Labels to set on the agent.                                                                                                                                |
| `settings` | `object`                 | No       | Runtime settings: `{ modeId?, model?: string \| null, thinkingOptionId?: string \| null, features? }`. Pass `null` to clear `model` or `thinkingOptionId`. |

:::

:::entry[`set_agent_mode` — Switch an agent's session mode {#set_agent_mode}]
**Scope**: `both` · **Group**: `orchestration` · **Permission**: `workspace.write`

Switches an agent's operational mode (for example `plan`, `bypassPermissions`, `read-only`, `auto`).

| Parameter | Type     | Required | Description                          |
| --------- | -------- | -------- | ------------------------------------ |
| `agentId` | `string` | Yes      | Full agent UUID or unique ID prefix. |
| `modeId`  | `string` | Yes      | Target provider mode ID.             |

:::

## Permissions {#permissions}

:::entry[`list_pending_permissions` — List pending permission requests {#list_pending_permissions}]
**Scope**: `both` · **Group**: `orchestration` · **Permission**: `workspace.read`

Returns pending tool-permission requests across visible agents (scoped to descendants for agent callers). Takes no parameters.
:::

:::entry[`respond_to_permission` — Approve or deny a permission request {#respond_to_permission}]
**Scope**: `both` · **Group**: `orchestration` · **Permission**: `workspace.write`

Approves or denies a pending permission request. Agent callers can respond only to descendant agents.

| Parameter   | Type     | Required | Description                                                                                                                                               |
| ----------- | -------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agentId`   | `string` | Yes      | Full agent UUID or unique ID prefix.                                                                                                                      |
| `requestId` | `string` | Yes      | Pending permission request ID.                                                                                                                            |
| `response`  | `object` | Yes      | Either `{ behavior: "allow", selectedActionId?, updatedInput?, updatedPermissions? }` or `{ behavior: "deny", selectedActionId?, message?, interrupt? }`. |

:::

## Workspace scripts {#workspace-scripts}

:::entry[`list_workspace_scripts` — List configured workspace scripts {#list_workspace_scripts}]
**Scope**: `both` · **Group**: `orchestration` · **Permission**: `workspace.read`

Lists scripts and services declared in a workspace's `paseo.json`, including lifecycle, supervised terminal ID, service port, active tunnel, and health.

| Parameter     | Type     | Required | Description                         |
| ------------- | -------- | -------- | ----------------------------------- |
| `workspaceId` | `string` | Yes      | Workspace ID whose scripts to list. |

:::

:::entry[`start_workspace_script` — Start a workspace script {#start_workspace_script}]
**Scope**: `both` · **Group**: `orchestration` · **Permission**: `workspace.write`

Starts a configured `paseo.json` script through Paseo's managed launcher.

| Parameter     | Type     | Required | Description                               |
| ------------- | -------- | -------- | ----------------------------------------- |
| `workspaceId` | `string` | Yes      | Workspace ID containing the script.       |
| `scriptName`  | `string` | Yes      | Configured script name from `paseo.json`. |

:::

:::entry[`stop_workspace_script` — Stop a workspace script {#stop_workspace_script}]
**Scope**: `both` · **Group**: `orchestration` · **Permission**: `workspace.write`

Stops a running workspace script through its supervised terminal.

| Parameter     | Type     | Required | Description                               |
| ------------- | -------- | -------- | ----------------------------------------- |
| `workspaceId` | `string` | Yes      | Workspace ID containing the script.       |
| `scriptName`  | `string` | Yes      | Configured script name from `paseo.json`. |

:::

## Terminals {#terminals}

:::entry[`list_terminals` — List terminal sessions {#list_terminals}]
**Scope**: `both` · **Group**: `orchestration` · **Permission**: `workspace.read`

Lists terminal sessions (`{ id, name, cwd }`) for one working directory or across all directories.

| Parameter | Type      | Required                       | Description                                                                    |
| --------- | --------- | ------------------------------ | ------------------------------------------------------------------------------ |
| `cwd`     | `string`  | Top-level (unless `all: true`) | Working directory to filter by. Defaults to the caller's `cwd` in agent scope. |
| `all`     | `boolean` | No                             | List terminals across all working directories.                                 |

:::

:::entry[`create_terminal` — Create a terminal session {#create_terminal}]
**Scope**: `both` · **Group**: `orchestration` · **Permission**: `workspace.write`

Creates a PTY terminal session in an open workspace. Returns `{ id, name, cwd }`. It never creates a workspace or project, so open one with [`create_workspace`](#create_workspace) first.

An agent's terminal always belongs to the agent's own workspace. For other callers it belongs to the workspace that covers `cwd`: the nearest one at or above it, or the main checkout's workspace when `cwd` is a linked Git worktree without its own. Background workspaces are used only when you pass their `workspaceId`.

| Parameter     | Type     | Required                            | Description                                                                        |
| ------------- | -------- | ----------------------------------- | ---------------------------------------------------------------------------------- |
| `cwd`         | `string` | Top-level                           | Working directory for the terminal. Defaults to the caller's `cwd` in agent scope. |
| `workspaceId` | `string` | When several workspaces cover `cwd` | Open workspace that owns the terminal. It must cover `cwd`.                        |
| `name`        | `string` | No                                  | Optional display name for the terminal.                                            |

:::

:::entry[`kill_terminal` — Kill a terminal session {#kill_terminal}]
**Scope**: `both` · **Group**: `orchestration` · **Permission**: `workspace.write`

Terminates an existing terminal session.

| Parameter    | Type     | Required | Description          |
| ------------ | -------- | -------- | -------------------- |
| `terminalId` | `string` | Yes      | Terminal ID to kill. |

:::

:::entry[`capture_terminal` — Capture terminal output {#capture_terminal}]
**Scope**: `both` · **Group**: `orchestration` · **Permission**: `workspace.read`

Captures lines of output from a terminal session. Returns `{ terminalId, lines, totalLines }`.

| Parameter    | Type      | Required | Description                                            |
| ------------ | --------- | -------- | ------------------------------------------------------ |
| `terminalId` | `string`  | Yes      | Terminal ID to capture.                                |
| `start`      | `number`  | No       | Starting line index. Overridden by `scrollback: true`. |
| `end`        | `number`  | No       | Ending line index.                                     |
| `scrollback` | `boolean` | No       | Capture from the beginning of scrollback (`start: 0`). |
| `stripAnsi`  | `boolean` | No       | Strip ANSI escape sequences. Default: `true`.          |

:::

:::entry[`send_terminal_keys` — Send keys or text to a terminal {#send_terminal_keys}]
**Scope**: `both` · **Group**: `orchestration` · **Permission**: `workspace.write`

Sends text or a special key token (`Enter`, `Tab`, `Escape`, `Space`, `BSpace`, `Up`, `Down`, `Left`, `Right`, `Home`, `End`, `Insert`, `Delete`, `PageUp`, `PageDown`, `F1`–`F12`, optionally prefixed with `C-`, `M-`, `S-`).

| Parameter    | Type      | Required | Description                                                              |
| ------------ | --------- | -------- | ------------------------------------------------------------------------ |
| `terminalId` | `string`  | Yes      | Target terminal ID.                                                      |
| `keys`       | `string`  | Yes      | Key token or text to send.                                               |
| `literal`    | `boolean` | No       | Send `keys` literally without interpreting key tokens. Default: `false`. |

:::

## Schedules and heartbeats {#schedules-and-heartbeats}

:::entry[`create_schedule` — Create a recurring new-agent schedule {#create_schedule}]
**Scope**: `both` · **Group**: `schedules` · **Permission**: `automation.manage`

Creates a cron schedule that starts a fresh agent on every run. Run workspaces are archived when each run ends by default; pass `archiveOnFinish: false` to [keep subsequent run workspaces](/docs/schedules#keep-run-workspaces) active (the **Archive on finish** option in the app).

| Parameter         | Type                    | Required  | Description                                                                                                                                           |
| ----------------- | ----------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prompt`          | `string`                | Yes       | Prompt sent to each scheduled run.                                                                                                                    |
| `cron`            | `string`                | Yes       | Five-field cron expression.                                                                                                                           |
| `timezone`        | `string`                | No        | IANA time zone for the cron cadence (for example `America/New_York`). Default: `UTC`.                                                                 |
| `name`            | `string`                | No        | Optional schedule name.                                                                                                                               |
| `provider`        | `string`                | Top-level | Provider or `provider/model` (for example `codex` or `codex/gpt-5.4`). Defaults to the caller's provider in agent scope.                              |
| `cwd`             | `string`                | No        | Working directory. Defaults to the caller's `cwd` in agent scope, or the daemon `cwd` in top-level scope.                                             |
| `isolation`       | `"local" \| "worktree"` | No        | Workspace isolation for scheduled runs.                                                                                                               |
| `archiveOnFinish` | `boolean`               | No        | Archive each run's workspace and agent when the run ends (**Archive on finish**). Default: `true`; pass `archiveOnFinish: false` to keep them active. |
| `maxRuns`         | `integer`               | No        | Maximum number of runs (positive integer).                                                                                                            |
| `expiresIn`       | `string`                | No        | Relative expiry duration: integer seconds (for example `"3600"`) or `s`/`m`/`h` units (for example `"30s"`, `"5m"`, `"2h30m"`).                       |

:::

:::entry[`list_schedules` — List new-agent schedules {#list_schedules}]
**Scope**: `both` · **Group**: `schedules` · **Permission**: `automation.manage`

Lists all new-agent schedules managed by the daemon. Takes no parameters.
:::

:::entry[`inspect_schedule` — Inspect a schedule {#inspect_schedule}]
**Scope**: `both` · **Group**: `schedules` · **Permission**: `automation.manage`

Returns a new-agent schedule's configuration and full run history.

| Parameter | Type     | Required | Description  |
| --------- | -------- | -------- | ------------ |
| `id`      | `string` | Yes      | Schedule ID. |

:::

:::entry[`pause_schedule` — Pause a schedule {#pause_schedule}]
**Scope**: `both` · **Group**: `schedules` · **Permission**: `automation.manage`

Pauses an active new-agent schedule.

| Parameter | Type     | Required | Description  |
| --------- | -------- | -------- | ------------ |
| `id`      | `string` | Yes      | Schedule ID. |

:::

:::entry[`resume_schedule` — Resume a paused schedule {#resume_schedule}]
**Scope**: `both` · **Group**: `schedules` · **Permission**: `automation.manage`

Resumes a paused new-agent schedule.

| Parameter | Type     | Required | Description  |
| --------- | -------- | -------- | ------------ |
| `id`      | `string` | Yes      | Schedule ID. |

:::

:::entry[`delete_schedule` — Delete a schedule {#delete_schedule}]
**Scope**: `both` · **Group**: `schedules` · **Permission**: `automation.manage`

Permanently deletes a new-agent schedule.

| Parameter | Type     | Required | Description  |
| --------- | -------- | -------- | ------------ |
| `id`      | `string` | Yes      | Schedule ID. |

:::

:::entry[`update_schedule` — Update a schedule in place {#update_schedule}]
**Scope**: `both` · **Group**: `schedules` · **Permission**: `automation.manage`

Updates fields on an existing new-agent schedule; omitted fields stay unchanged. Pass `archiveOnFinish: false` to keep later run workspaces active.

| Parameter         | Type              | Required | Description                                                                                                  |
| ----------------- | ----------------- | -------- | ------------------------------------------------------------------------------------------------------------ |
| `id`              | `string`          | Yes      | Schedule ID.                                                                                                 |
| `cron`            | `string`          | No       | New five-field cron expression.                                                                              |
| `timezone`        | `string`          | No       | IANA time zone for the cron cadence (requires `cron`).                                                       |
| `name`            | `string \| null`  | No       | New schedule name, or `null` to clear.                                                                       |
| `prompt`          | `string`          | No       | Replacement prompt text.                                                                                     |
| `maxRuns`         | `integer \| null` | No       | New positive run limit, or `null` to clear.                                                                  |
| `provider`        | `string`          | No       | New provider or `provider/model`.                                                                            |
| `model`           | `string \| null`  | No       | New model ID, or `null` to clear.                                                                            |
| `mode`            | `string \| null`  | No       | New mode ID, or `null` to clear.                                                                             |
| `cwd`             | `string`          | No       | New working directory.                                                                                       |
| `archiveOnFinish` | `boolean`         | No       | Whether to archive later runs' workspaces when each run ends (**Archive on finish**).                        |
| `expiresIn`       | `string`          | No       | New relative expiry duration (integer seconds or `s`/`m`/`h` units). Mutually exclusive with `clearExpires`. |
| `clearExpires`    | `boolean`         | No       | Pass `true` to clear any schedule expiry.                                                                    |

:::

:::entry[`schedule_logs` — Get run history for a schedule {#schedule_logs}]
**Scope**: `both` · **Group**: `schedules` · **Permission**: `automation.manage`

Returns recent runs and outputs (`{ runs }`) for a new-agent schedule.

| Parameter | Type     | Required | Description  |
| --------- | -------- | -------- | ------------ |
| `id`      | `string` | Yes      | Schedule ID. |

:::

:::entry[`run_schedule_once` — Trigger one immediate schedule run {#run_schedule_once}]
**Scope**: `both` · **Group**: `schedules` · **Permission**: `automation.manage`

Runs a new-agent schedule once immediately without altering its cron cadence.

| Parameter | Type     | Required | Description  |
| --------- | -------- | -------- | ------------ |
| `id`      | `string` | Yes      | Schedule ID. |

:::

:::entry[`create_heartbeat` — Create a heartbeat for the current agent {#create_heartbeat}]
**Scope**: `agent` · **Group**: `schedules` · **Permission**: `automation.manage`

Creates a recurring cron prompt delivered back into the calling agent's own conversation.

| Parameter   | Type      | Required | Description                                                      |
| ----------- | --------- | -------- | ---------------------------------------------------------------- |
| `prompt`    | `string`  | Yes      | Prompt delivered on each tick.                                   |
| `cron`      | `string`  | Yes      | Five-field cron expression.                                      |
| `timezone`  | `string`  | No       | IANA time zone (default `UTC`).                                  |
| `name`      | `string`  | No       | Optional heartbeat name.                                         |
| `maxRuns`   | `integer` | No       | Maximum number of ticks (positive integer).                      |
| `expiresIn` | `string`  | No       | Relative expiry duration (integer seconds or `s`/`m`/`h` units). |

:::

:::entry[`delete_heartbeat` — Delete a heartbeat {#delete_heartbeat}]
**Scope**: `agent` · **Group**: `schedules` · **Permission**: `automation.manage`

Deletes one of the calling agent's heartbeats. To change a heartbeat from MCP, delete it and create a replacement.

| Parameter | Type     | Required | Description                              |
| --------- | -------- | -------- | ---------------------------------------- |
| `id`      | `string` | Yes      | Heartbeat ID owned by the calling agent. |

:::

## Change requests {#change-requests}

:::entry[`subscribe_change_request` — Watch a pull request or merge request {#subscribe_change_request}]
**Scope**: `agent` · **Group**: `changeRequests` · **Permission**: `workspace.read`

Watches a pull request or merge request for check results, comments, reviews, approvals, merge queue removals, and closure. Returns current status and delivers future updates after the current turn. While active, keeps the caller's status as waiting so parent subscribers are not notified until the watch ends.

| Parameter | Type     | Required | Description                                             |
| --------- | -------- | -------- | ------------------------------------------------------- |
| `url`     | `string` | Yes      | Pull request or merge request URL on a supported forge. |

:::

:::entry[`unsubscribe_change_request` — Stop watching a pull request or merge request {#unsubscribe_change_request}]
**Scope**: `agent` · **Group**: `changeRequests` · **Permission**: `workspace.read`

Stops watching a change request and discards any unsent updates.

| Parameter | Type     | Required | Description                                                        |
| --------- | -------- | -------- | ------------------------------------------------------------------ |
| `url`     | `string` | Yes      | Pull request or merge request URL currently watched by the caller. |

:::

## Voice {#voice}

:::entry[`speak` — Speak text through daemon voice output {#speak}]
**Scope**: `agent` · **Group**: `voice` · **Permission**: `workspace.write`

Speaks text to the user via daemon-managed TTS and blocks until playback completes. Available only in voice-enabled sessions; independent of `daemon.tools.enabled` and provider `paseoTools` policies.

| Parameter | Type     | Required | Description                        |
| --------- | -------- | -------- | ---------------------------------- |
| `text`    | `string` | Yes      | Text to speak (1–4000 characters). |

:::

## Browser tools {#browser-tools}

All 23 `browser_*` tools are `agent`-scoped, bound to the calling agent's workspace, and opt-in via `daemon.tools.groups.browser: true`.

- **`browserId`** identifies an open tab (returned by `browser_new_tab` or `browser_list_tabs`) and is required by every tab-scoped tool.
- **`ref`** identifies an element (`@eN`, for example `@e3`) from the latest `browser_snapshot` of the same tab. Refs expire when the page changes.
- Every tool response includes any **dialogs** opened during the call (alerts are accepted; confirm, prompt, and beforeunload dialogs are dismissed).

**Common browser error codes**:

| Code                     | Meaning                                                                                           |
| ------------------------ | ------------------------------------------------------------------------------------------------- |
| `browser_disabled`       | Browser tools are turned off on this host (`daemon.tools.groups.browser` is `false`).             |
| `browser_no_host`        | No browser host is connected, or the selected host disconnected.                                  |
| `browser_host_ambiguous` | Multiple hosts can open tabs; pick one ID from the error and retry with `browserHostId`.          |
| `browser_stale_ref`      | The element ref no longer matches the page; call `browser_snapshot` again.                        |
| `browser_timeout`        | The element did not become actionable or the wait condition did not hold in time.                 |
| `browser_denied`         | Action disallowed (for example a non-`http(s)` URL, missing workspace context, or empty history). |

:::entry[`browser_list_hosts` — List connected browser hosts {#browser_list_hosts}]
**Scope**: `agent` · **Group**: `browser` · **Permission**: `workspace.read`

Lists connected Paseo browser hosts by name and `browserHostId`, including hosts with no open tabs. Takes no parameters.
:::

:::entry[`browser_list_tabs` — List workspace browser tabs {#browser_list_tabs}]
**Scope**: `agent` · **Group**: `browser` · **Permission**: `workspace.read`

Lists open browser tabs belonging to the calling agent's workspace across connected browser hosts, returning each tab's `browserId` and host. Takes no parameters.
:::

:::entry[`browser_new_tab` — Open a background browser tab {#browser_new_tab}]
**Scope**: `agent` · **Group**: `browser` · **Permission**: `workspace.write`

Opens a background tab in the agent's workspace and returns its `browserId` and host.

| Parameter       | Type     | Required | Description                                                                                |
| --------------- | -------- | -------- | ------------------------------------------------------------------------------------------ |
| `url`           | `string` | No       | `http://` or `https://` URL (scheme-less hosts default to `http://`).                      |
| `browserHostId` | `string` | No       | Destination host ID from `browser_list_hosts`. Required when multiple hosts can open tabs. |

:::

:::entry[`browser_close_tab` — Close a browser tab {#browser_close_tab}]
**Scope**: `agent` · **Group**: `browser` · **Permission**: `workspace.write`

Closes a browser tab, removes its resident webview, and unregisters it from the host.

| Parameter   | Type     | Required | Description                                           |
| ----------- | -------- | -------- | ----------------------------------------------------- |
| `browserId` | `string` | Yes      | Tab ID from `browser_new_tab` or `browser_list_tabs`. |

:::

:::entry[`browser_resize` — Resize a tab viewport {#browser_resize}]
**Scope**: `agent` · **Group**: `browser` · **Permission**: `workspace.write`

Resizes the tab's webview viewport in CSS pixels.

| Parameter   | Type      | Required | Description                             |
| ----------- | --------- | -------- | --------------------------------------- |
| `browserId` | `string`  | Yes      | Tab ID.                                 |
| `width`     | `integer` | Yes      | Positive viewport width in CSS pixels.  |
| `height`    | `integer` | Yes      | Positive viewport height in CSS pixels. |

:::

:::entry[`browser_snapshot` — Snapshot a page accessibility tree {#browser_snapshot}]
**Scope**: `agent` · **Group**: `browser` · **Permission**: `workspace.read`

Returns a model-readable accessibility tree of the tab with `@eN` element refs for subsequent interactions.

| Parameter   | Type     | Required | Description |
| ----------- | -------- | -------- | ----------- |
| `browserId` | `string` | Yes      | Tab ID.     |

:::

:::entry[`browser_screenshot` — Capture a PNG screenshot {#browser_screenshot}]
**Scope**: `agent` · **Group**: `browser` · **Permission**: `workspace.read`

Captures a PNG screenshot of the tab viewport or the full scrollable page.

| Parameter   | Type      | Required | Description                                                                 |
| ----------- | --------- | -------- | --------------------------------------------------------------------------- |
| `browserId` | `string`  | Yes      | Tab ID.                                                                     |
| `fullPage`  | `boolean` | No       | Capture the full scrollable page instead of the viewport. Default: `false`. |

:::

:::entry[`browser_logs` — Read console and network logs {#browser_logs}]
**Scope**: `agent` · **Group**: `browser` · **Permission**: `workspace.read`

Reads recent console messages and performance network entries (URL, timing, size, and HTTP status) for a tab.

| Parameter    | Type      | Required | Description                                          |
| ------------ | --------- | -------- | ---------------------------------------------------- |
| `browserId`  | `string`  | Yes      | Tab ID.                                              |
| `maxEntries` | `integer` | No       | Maximum entries to return (`1..200`). Default: `50`. |

:::

:::entry[`browser_wait` — Wait for text or URL {#browser_wait}]
**Scope**: `agent` · **Group**: `browser` · **Permission**: `workspace.read`

Waits until the tab contains `text` or reaches a `url` fragment. Exactly one of `text` or `url` must be provided.

| Parameter   | Type      | Required            | Description                                                                |
| ----------- | --------- | ------------------- | -------------------------------------------------------------------------- |
| `browserId` | `string`  | Yes                 | Tab ID.                                                                    |
| `text`      | `string`  | One of `text`/`url` | Non-empty text substring to wait for.                                      |
| `url`       | `string`  | One of `text`/`url` | Non-empty URL fragment to wait for.                                        |
| `timeoutMs` | `integer` | No                  | Timeout in milliseconds (`1..30000`). Default: `5000` on the browser host. |

:::

:::entry[`browser_click` — Click an element {#browser_click}]
**Scope**: `agent` · **Group**: `browser` · **Permission**: `workspace.write`

Clicks an element referenced from the latest `browser_snapshot`.

| Parameter     | Type                                             | Required | Description                                |
| ------------- | ------------------------------------------------ | -------- | ------------------------------------------ |
| `browserId`   | `string`                                         | Yes      | Tab ID.                                    |
| `ref`         | `string`                                         | Yes      | Element ref (`@eN`).                       |
| `button`      | `"left" \| "right" \| "middle"`                  | No       | Mouse button. Default: `"left"`.           |
| `doubleClick` | `boolean`                                        | No       | Dispatch a double-click. Default: `false`. |
| `modifiers`   | `Array<"Alt" \| "Control" \| "Meta" \| "Shift">` | No       | Held keyboard modifiers. Default: `[]`.    |

:::

:::entry[`browser_fill` — Set an input value {#browser_fill}]
**Scope**: `agent` · **Group**: `browser` · **Permission**: `workspace.write`

Sets the value of an input-like element.

| Parameter   | Type     | Required | Description          |
| ----------- | -------- | -------- | -------------------- |
| `browserId` | `string` | Yes      | Tab ID.              |
| `ref`       | `string` | Yes      | Element ref (`@eN`). |
| `value`     | `string` | Yes      | Value to assign.     |

:::

:::entry[`browser_type` — Type text {#browser_type}]
**Scope**: `agent` · **Group**: `browser` · **Permission**: `workspace.write`

Types text into an element, or into the currently focused element when `ref` is omitted.

| Parameter   | Type     | Required | Description                                  |
| ----------- | -------- | -------- | -------------------------------------------- |
| `browserId` | `string` | Yes      | Tab ID.                                      |
| `text`      | `string` | Yes      | Text to type.                                |
| `ref`       | `string` | No       | Optional element ref (`@eN`) to focus first. |

:::

:::entry[`browser_keypress` — Press a key {#browser_keypress}]
**Scope**: `agent` · **Group**: `browser` · **Permission**: `workspace.write`

Dispatches a keypress (such as `Enter`, `Escape`, `Tab`, `Space`) to an element or the focused element.

| Parameter   | Type     | Required | Description                             |
| ----------- | -------- | -------- | --------------------------------------- |
| `browserId` | `string` | Yes      | Tab ID.                                 |
| `key`       | `string` | Yes      | Non-empty key name.                     |
| `ref`       | `string` | No       | Optional element ref (`@eN`) to target. |

:::

:::entry[`browser_hover` — Hover over an element {#browser_hover}]
**Scope**: `agent` · **Group**: `browser` · **Permission**: `workspace.write`

Moves the pointer over an element, triggering real CSS `:hover` states.

| Parameter   | Type     | Required | Description          |
| ----------- | -------- | -------- | -------------------- |
| `browserId` | `string` | Yes      | Tab ID.              |
| `ref`       | `string` | Yes      | Element ref (`@eN`). |

:::

:::entry[`browser_select` — Select a dropdown option {#browser_select}]
**Scope**: `agent` · **Group**: `browser` · **Permission**: `workspace.write`

Sets the selected value on a `<select>` element.

| Parameter   | Type     | Required | Description             |
| ----------- | -------- | -------- | ----------------------- |
| `browserId` | `string` | Yes      | Tab ID.                 |
| `ref`       | `string` | Yes      | Element ref (`@eN`).    |
| `value`     | `string` | Yes      | Option value to select. |

:::

:::entry[`browser_drag` — Drag one element onto another {#browser_drag}]
**Scope**: `agent` · **Group**: `browser` · **Permission**: `workspace.write`

Drags `sourceRef` onto `targetRef`.

| Parameter   | Type     | Required | Description                 |
| ----------- | -------- | -------- | --------------------------- |
| `browserId` | `string` | Yes      | Tab ID.                     |
| `sourceRef` | `string` | Yes      | Source element ref (`@eN`). |
| `targetRef` | `string` | Yes      | Target element ref (`@eN`). |

:::

:::entry[`browser_upload` — Attach files to a file input {#browser_upload}]
**Scope**: `agent` · **Group**: `browser` · **Permission**: `workspace.write`

Sets workspace files on a file `<input>` element. All paths must reside inside the agent's workspace.

| Parameter   | Type       | Required | Description                              |
| ----------- | ---------- | -------- | ---------------------------------------- |
| `browserId` | `string`   | Yes      | Tab ID.                                  |
| `ref`       | `string`   | Yes      | File input element ref (`@eN`).          |
| `filePaths` | `string[]` | Yes      | Non-empty array of workspace file paths. |

:::

:::entry[`browser_scroll` — Scroll a page or element {#browser_scroll}]
**Scope**: `agent` · **Group**: `browser` · **Permission**: `workspace.write`

Scrolls the tab by `deltaX` and `deltaY` CSS pixels.

| Parameter   | Type     | Required | Description                                              |
| ----------- | -------- | -------- | -------------------------------------------------------- |
| `browserId` | `string` | Yes      | Tab ID.                                                  |
| `deltaX`    | `number` | Yes      | Horizontal scroll delta in CSS pixels.                   |
| `deltaY`    | `number` | Yes      | Vertical scroll delta in CSS pixels.                     |
| `ref`       | `string` | No       | Optional element ref (`@eN`) to center wheel input over. |

:::

:::entry[`browser_navigate` — Navigate to a URL {#browser_navigate}]
**Scope**: `agent` · **Group**: `browser` · **Permission**: `workspace.write`

Navigates a tab to an `http(s)` URL (scheme-less host URLs default to `http://`).

| Parameter   | Type     | Required | Description                |
| ----------- | -------- | -------- | -------------------------- |
| `browserId` | `string` | Yes      | Tab ID.                    |
| `url`       | `string` | Yes      | Destination `http(s)` URL. |

:::

:::entry[`browser_back` — Navigate back {#browser_back}]
**Scope**: `agent` · **Group**: `browser` · **Permission**: `workspace.write`

Navigates backward in tab history. Fails with `browser_denied` when there is no prior history entry.

| Parameter   | Type     | Required | Description |
| ----------- | -------- | -------- | ----------- |
| `browserId` | `string` | Yes      | Tab ID.     |

:::

:::entry[`browser_forward` — Navigate forward {#browser_forward}]
**Scope**: `agent` · **Group**: `browser` · **Permission**: `workspace.write`

Navigates forward in tab history. Fails with `browser_denied` when there is no forward history entry.

| Parameter   | Type     | Required | Description |
| ----------- | -------- | -------- | ----------- |
| `browserId` | `string` | Yes      | Tab ID.     |

:::

:::entry[`browser_reload` — Reload the current page {#browser_reload}]
**Scope**: `agent` · **Group**: `browser` · **Permission**: `workspace.write`

Reloads the page in the specified tab.

| Parameter   | Type     | Required | Description |
| ----------- | -------- | -------- | ----------- |
| `browserId` | `string` | Yes      | Tab ID.     |

:::

:::entry[`browser_evaluate` — Evaluate JavaScript in the page {#browser_evaluate}]
**Scope**: `agent` · **Group**: `browser` · **Permission**: `workspace.write`

Executes a JavaScript function in the page and returns bounded JSON. When `ref` is supplied, the resolved DOM element is passed as the first argument.

| Parameter   | Type     | Required | Description                                                |
| ----------- | -------- | -------- | ---------------------------------------------------------- |
| `browserId` | `string` | Yes      | Tab ID.                                                    |
| `function`  | `string` | Yes      | JavaScript function source to evaluate.                    |
| `ref`       | `string` | No       | Optional element ref (`@eN`) passed as the first argument. |

:::
