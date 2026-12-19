---
name: paseo
description: Paseo reference for managing hosts, projects, workspaces, workspace scripts, agents, schedules, and heartbeats.
---

Paseo is a remote daemon that manages coding agents, terminals. Control it through MCP tools or the CLI.

## Connected hosts

Call `list_hosts` to discover the calling daemon (`self`) and its registered destinations (`hosts`). Use a destination's `serverId` for tool calls; labels are display names.

`create_workspace`, `list_workspaces`, `inspect_workspace`, `update_workspace`, `create_agent`, `send_agent_prompt`, `subscribe_agent`, `unsubscribe_agent`, `get_agent_status`, `get_agent_activity`, and `list_agents` accept `serverId`. Omit it for the calling daemon. Other MCP tools operate on the calling daemon.

Keep an agent's `{ serverId, agentId }` together. For example, call `send_agent_prompt` with:

```json
{ "serverId": "srv_build", "agentId": "agent_123", "prompt": "Continue" }
```

Remote paths and workspace IDs belong to the destination. `list_agents` searches the whole target host unless you pass `cwd` or `workspaceId`.

Manage registrations through the CLI; use the returned `registrationId` for updates and removal:

```bash
paseo --host localhost:6768 host add localhost:6779 --label build
paseo --host localhost:6768 host ls --json
```

## Projects

Manage the daemon's project registry through the CLI:

```bash
paseo project create [path]
paseo project ls
paseo project rename <project-id> <name>
paseo project rename <project-id> --reset
paseo project delete <project-id> [--force]
```

For a local daemon, `project create` defaults to the current directory and resolves relative paths on the CLI machine. With `--host` or `PASEO_HOST`, always provide a path; the target daemon interprets it on its own machine. Deleting a project archives its active workspaces, disposes Paseo-managed worktrees, and removes the project from Paseo without deleting the project directory. If any workspace warns (such as uncommitted changes, a running agent, or a plugin guard), `project delete` exits `1` with `PROJECT_REMOVE_BLOCKED` without changing anything — report the warnings to the user and pass `--force` only when the user agreed or the work is known to be disposable.

## Workspaces

**`create_workspace`** — create a workspace independently of any agent. Required: `isolation` (`local`, `worktree`, or `managed`). `managed` creates a standalone directory without a project (`path` and `projectId` must be omitted). Worktree isolation supports `mode: "branch-off" | "checkout-branch" | "checkout-pr"`: use `branchName`/`baseBranch` for a new branch, `branch` for an existing branch, or `prNumber` plus optional `forge` for a change request. Use `path` for a local directory or source checkout and `projectId` for the owning project; when no path is supplied, a worktree may resolve its source from `projectId`. `worktreeSlug` controls the managed path, and `metadata` attaches initial structured JSON metadata. Returns the workspace descriptor centered on `workspaceId` (including `metadata`).

`background` hides the workspace from the UI. It inherits your visibility when omitted. Omit it unless the user asks for a specific value.

Choose `baseBranch` explicitly: `origin/main` selects the remote-tracking branch; `refs/heads/main` selects local main. Bare `main` prefers local main when it exists, otherwise origin/main. Paseo retains the resolved ref for workspace comparisons, even after rebasing the branch or changing its PR target.

**`list_workspaces`** — list active workspaces as compact rows without inline `metadata` (up to `limit`, default `20`, max `100`, with `totalCount` and `hasMore`). Filter by `query`, `projectId`, or `cwd` (expands `~`); set `includeBackground: true` to include background workspaces.

**`inspect_workspace`** — `{ workspaceId?, serverId? }`. Inspect one active workspace in full detail, including `metadata`, branches, labels, status, and timestamps. Omit `workspaceId` on the calling daemon to inspect your current workspace.

**`update_workspace`** — `{ workspaceId?, title?, metadata? }`. Update a workspace's user-visible title (`null` clears it back to the derived name) and/or patch its structured metadata. Omit `workspaceId` to update your current workspace on the calling daemon (pass `workspaceId` when targeting a remote `serverId`). `metadata` is a top-level JSON patch: keys replace their values, and `null` removes a key. Common keys include `issues` (array of issue URLs or refs) and `body`/`summary`/`notes`, alongside any custom JSON keys.

**`archive_workspace`** — `{ workspaceId, force? }`. Archives the workspace, its agents, and its terminals. Local directories remain; Paseo removes an owned worktree only after its final active workspace reference is archived. If archiving would delete or interrupt something (such as uncommitted changes or another running agent), the call fails and lists the warnings without changing anything — report them to the user and pass `force: true` only when the user agreed or the work is known to be disposable.

**`rename_workspace`** — `{ workspaceId?, title }`. Rename workspace (kept for backward compatibility; prefer `update_workspace` when also updating metadata).

## Workspace scripts

Configured `paseo.json` scripts use the same supervised lifecycle from tools and the CLI.

**`list_workspace_scripts`** — `{ workspaceId }`. Lists configured scripts with lifecycle, service port, proxy URLs, health, exit code, and terminal ID.

**`start_workspace_script`** — `{ workspaceId, scriptName }`. Starts one configured script through Paseo's managed workspace-script launcher and returns its status metadata.

**`stop_workspace_script`** — `{ workspaceId, scriptName }`. Stops a running script through its supervised terminal and returns the stopped status metadata.

The matching CLI surface accepts either an explicit workspace ID or resolves the current directory:

```bash
paseo script ls [--cwd <path> | --workspace <workspace-id>]
paseo script start <name> [--cwd <path> | --workspace <workspace-id>]
paseo script stop <name> [--cwd <path> | --workspace <workspace-id>]
```

## Agents

**`create_agent`** — required: `title`, `provider` (`<provider>/<model>`), `initialPrompt`. Optional: `workspaceId`, `detached`, `subscribe`, `settings`, `labels`. Returns `{ agentId, workspaceId, detached, subscribed, guidance, … }`.

Choose a model available in the target workspace. `list_profiles` reads the calling daemon’s profiles. `list_models` uses the calling agent’s working directory, even when you plan to pass a different `workspaceId` to `create_agent`. For workspace-specific models, call `list_models` from an agent in the target workspace.

For remote launches, `paseo --host <endpoint> provider models <provider>` lists the destination daemon’s global catalog. This requires direct CLI access to the endpoint. A registered `serverId` alone is insufficient. The global list can omit workspace models or include models unavailable there.

Initial runtime settings live under `settings`: `modeId`, `thinkingOptionId`, and provider-specific `features`. Agent profiles are the preferred source for these values. For Codex fast mode, pass `settings: { features: { "fast_mode": true } }` when creating the agent.

Agent-scoped creation creates your subagent by default (`detached: false`). Pass `detached: true` to create an independent agent with no parent link, UI nesting, or archive cascade. On your own host, omit `workspaceId` to use your current workspace. On another host, first list or create a workspace with that `serverId`, then pass its `workspaceId` and the same `serverId` to `create_agent`. Placement never changes parentage.

Detach on an existing subagent is an explicit user action in the subagents track, not an agent tool; detaching also clears parent-bound subscriptions. A cross-workspace child remains your subagent even though it also appears as a normal tab in its workspace.

Agent-scoped `create_agent` defaults `subscribe` to `true` when attached (`detached: false`) and `false` when `detached: true`. Pass `subscribe` explicitly to override either default. Subscriptions are durable across turns and restarts.

**`subscribe_agent`** — `{ agentId, serverId? }`. Create a durable subscription to receive updates when an agent settles (idle with no active work or PR watches), errors, needs input, or closes while active.

**`unsubscribe_agent`** — `{ agentId, serverId? }`. Remove a durable subscription (idempotent).

**`list_agent_subscriptions`** — `{}`. List your active durable agent subscriptions.

**`update_agent`** — `{ agentId, name?, labels?, settings? }`. Use `settings` for runtime changes on an existing agent: `modeId`, `model`, `thinkingOptionId`, and provider-specific `features`. For Codex fast mode, pass `settings: { features: { "fast_mode": true } }`.

**`list_agents`** — list compact agent rows across the host (up to `limit`, default `20`, max `100`, with `totalCount` and `hasMore`). Filter by `query`, `workspaceId`, `cwd` (expands `~`), `statuses`, `labels`, `includeArchived`, or `includeBackground`. Omitting `cwd` searches the whole host, and `sinceHours` is removed.

**`archive_agent`** — `{ agentId }`. Interrupts if running, removes from active list.

### Agent delegation

- Create a managed child from its intended Paseo parent using agent-scoped `create_agent`. Use `workspaceId` to place the child in another workspace. If a provider-native child cannot confirm its Paseo caller scope, have the intended parent make the call.
- Before delegating with the CLI, verify that `PASEO_AGENT_ID` identifies the intended parent on the target daemon. If the ID is missing or differs, have the intended parent make an agent-scoped call. User-initiated top-level launches can run without a caller.
- Read the created child on its host. Compare `get_agent_status` → `snapshot.labels["paseo.parent-agent-id"]` or `paseo agent inspect <child-id> --json` → `ParentAgentId` with the intended parent ID. If the relationship cannot be verified, report the child ID and observed state and pause creation retries until the existing child is accounted for.

## Sending prompts to agents

**`send_agent_prompt`** — `{ agentId, prompt, activeTurnBehavior? }`. Sends a follow-up to an existing agent and returns at once.

Leave `activeTurnBehavior` out unless you want non-default handling when the agent is mid-turn:

- `steer` (default): the agent reads the message at its next step and keeps working. If its provider cannot steer (or refuses steering mid-turn), the message waits until the turn ends instead of interrupting it.
- `queue`: wait until the running turn ends.
- `interrupt`: stop the running turn and start a new turn with the message.

Read `guidance` in the response. If your message is waiting for turn end and cannot wait, send a short `interrupt` follow-up instead of resending (agent follow-ups carry earlier agent-queued messages ahead of them).

A steer the agent has not read is lost if its turn stops or is interrupted, along with the messages it carried. For a message that must arrive, use `queue` or `interrupt`.

## Agent profiles and provider discovery

**`list_profiles`** — named launch bundles configured by the human. Before choosing how to launch a delegated agent, call this tool and read every profile's `notes`. When usage reporting is enabled, matching profiles reference the top-level `usage` map through `usageReportIds`; consider quota, balances, reset times, and staleness when choosing. Pick a named profile the user requested, or the profile whose notes best match the work.

There is no `profile` parameter on `create_agent`. Materialize the selected profile into the call:

- combine `provider` and `model` as the `provider/model` value for `create_agent.provider`
- copy `modeId` to `settings.modeId`
- copy `thinkingOptionId` to `settings.thinkingOptionId`
- copy `systemPrompt` to `settings.systemPrompt`
- copy `options` to `settings.features`

Omit absent values. Do not remember a selected profile or infer drift later; a profile is only launch configuration.

If no profile fits, or no profiles are configured, use the provider discovery tools below rather than guessing. Tell the user when you fall back because no configured profile fits.

### Recover from provider exhaustion

1. Identify the failed launch's provider and account from its status and failure details. Read the matching profile's usage report in `list_profiles`. Note the usage, reset time and report freshness. If those details are missing, keep the account or reset time unknown.
2. For the retry, exclude the exhausted account and all profiles that use it. Use the next eligible profile in your configured fallback order and follow its retry limit. If none is eligible, record the exhausted account and its next known reset or the event that makes an eligible route available.
3. On the destination host, read the returned agent ID with `get_agent_status` or `paseo agent inspect <agent-id>`. Confirm the replacement is in the intended workspace, uses the selected provider and model, and started successfully. If launch returned no ID, check for the existing launch in that workspace before retrying.

**`list_providers`** — compact provider availability and modes.

**`list_models`** — full model list for one provider. Use only when you need model IDs or thinking options; the list can be large.

**`inspect_provider`** — compact provider capability and feature inspection. Required: `provider`; pass `cwd` when you are not in an agent-scoped session. Optional: `settings` with draft `model`, `modeId`, `thinkingOptionId`, and `features`.

Only set feature IDs returned by `inspect_provider`. For Codex fast mode, look for `fast_mode` and pass `settings: { features: { "fast_mode": true } }` to `create_agent` or `update_agent`.

## Schedules and heartbeats

**`create_schedule`** — starts a new agent on a cron cadence. Required: `prompt`, `cron`, `provider`. Optional: `timezone`, `name`, `cwd`, `archiveOnFinish`, `maxRuns`, `expiresIn`. Use when the recurring work should live in fresh agents. Runs archive their workspace when they end; pass `archiveOnFinish: false` when someone reads or answers the run afterward.

**`create_heartbeat`** — sends you a prompt on a cron cadence. Required: `prompt`, `cron`. Optional: `timezone`, `name`, `maxRuns`, `expiresIn`. Use for reminders, PR/build babysitting, and status checks that should return to this conversation.

**`delete_heartbeat`** stops it. MCP intentionally exposes no heartbeat update tool; delete and recreate when its task or cadence changes.

Schedules have the full list/inspect/update/pause/resume/run-once/log/delete surface. Heartbeats deliberately do not.

## Waiting

Attached subagents created with `create_agent` start with a durable subscription (`subscribe: true`) that notifies you when they settle (idle with no active work or PR watches), error, need input, or close while active — including across hosts.
`send_agent_prompt` never changes subscriptions and returns `subscribed: true | false`; call `subscribe_agent` if you want updates from an unsubscribed agent, and `unsubscribe_agent` to stop receiving them.
Finish your turn and wait for notifications instead of polling.

## CLI semantics

The CLI and tools use the same ownership semantics even where their syntax differs:

```bash
paseo workspace create --isolation worktree --mode branch-off --new-branch fix-x --base origin/main
paseo workspace create --isolation worktree --mode checkout-branch --branch existing-work
paseo workspace create --isolation worktree --mode checkout-pr --pr-number 42
# Choose a model from a configured profile or `paseo provider models <provider>`.
# For workspace-specific models, call list_models from an agent in the target workspace.
paseo run --provider <provider>/<model> --workspace <workspace-id> "<prompt>"
paseo run --provider <provider>/<model> --new-workspace worktree --worktree-mode branch-off --new-branch fix-x --base origin/main "<prompt>"
# If the provider chooses its own model, omit the model ID.
paseo run --provider <provider> --workspace <workspace-id> "<prompt>"
paseo send <agent-id> "<follow-up>"
paseo send <agent-id> --behavior steer "<follow-up that cannot wait>"
paseo ls
paseo schedule create --cron "*/15 * * * *" "ping main build"
paseo heartbeat create --cron "*/15 * * * *" "check the build"
```

Discover with `paseo --help` and `paseo <cmd> --help`.

For product questions, setup, logs, version problems, or troubleshooting, use the **paseo-help** skill.
