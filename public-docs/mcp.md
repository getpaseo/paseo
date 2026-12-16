---
title: MCP reference
description: Reference for the Paseo tools agents use to manage agents, workspaces, scripts, terminals, and schedules.
nav: MCP reference
order: 34
category: Orchestration
---

# MCP reference

[Enable Paseo tools](/docs/orchestration#get-started) to give agents this catalog. Ask for an outcome in natural language, or use the tool interfaces below.

## Configuration

| Setting                              | Default | Purpose                                                       |
| ------------------------------------ | ------- | ------------------------------------------------------------- |
| `daemon.tools.enabled`               | `true`  | Give agents launched by Paseo access to its tools.            |
| `daemon.tools.groups.orchestration`  | `true`  | Hosts, workspaces, agents, providers, scripts, and terminals. |
| `daemon.tools.groups.schedules`      | `true`  | Schedules and heartbeats.                                     |
| `daemon.tools.groups.changeRequests` | `true`  | Watching pull requests and merge requests.                    |
| `daemon.tools.groups.browser`        | `false` | [Browser automation](/docs/browser).                          |

In the app, open **Settings → Host → Tools & prompts**. Turn on **Enable tools**, then expand it to turn each group on or off. Tools added by plugins follow **Enable tools**.

Depending on the provider, Paseo delivers tools through its native tool interface or MCP. The capabilities are the same. Start a new agent or reload an existing one after changing tool settings.

For Claude, Paseo delivers its built-in tools in-process through the Claude Agent SDK, so they work on older Claude Code binaries without extra configuration. External HTTP or stdio MCP servers injected by Paseo (such as custom or plugin MCP servers) require Claude Code `2.1.326` or later; on older binaries, Paseo skips those external servers with a warning in the session while keeping built-in Paseo tools and Claude Code's own `.mcp.json` working.

If `daemon.tools` is absent, Paseo reads the older `daemon.mcp.injectIntoAgents` and `daemon.browserTools.enabled` settings.

## Limit Paseo tools by provider

Use provider policies when different agent profiles should receive different Paseo tools. Keep
`daemon.tools.enabled` on, then add `paseoTools` to the exact provider IDs you launch:

```json
{
  "$schema": "https://paseo.sh/schemas/paseo.config.v1.json",
  "version": 1,
  "daemon": {
    "tools": {
      "enabled": true
    }
  },
  "agents": {
    "providers": {
      "codex-lead": {
        "extends": "codex",
        "label": "Codex Lead"
      },
      "codex-worker": {
        "extends": "codex",
        "label": "Codex Worker",
        "paseoTools": {
          "disabledTools": ["create_agent", "send_agent_prompt", "kill_agent"]
        }
      },
      "codex-isolated": {
        "extends": "codex",
        "label": "Codex Isolated",
        "paseoTools": {
          "enabled": false
        }
      }
    }
  }
}
```

Run `paseo reload` after editing `~/.paseo/config.json`, then start a new agent or reload an
existing one. A running session keeps the catalog it received at launch.

Omitting `paseoTools` enables the complete catalog. Set `enabled` to `false` to remove the catalog,
or list exact tool IDs in `disabledTools` to remove selected tools. Custom profiles do not inherit
this policy from `extends`; configure each custom provider ID separately.

An agent can narrow its provider's policy with its own `paseoTools`, set when it is created, for
example by a plugin's [`agent.create.before`](/docs/plugins/hooks#agentcreatebefore) hook. It takes
the same fields. Either policy can remove the catalog, and their `disabledTools` add up, so an agent
never gets a tool its provider removes. Paseo's own helper agents, which write commit messages, pull
request text, and workspace names, run with the catalog removed.

Browser tools still require the `browser` tool group and a connected browser host. The
voice-only `speak` tool is separate from this policy.

This setting limits the catalog presented to an agent. It is not a security boundary for an agent
that can access the host through a shell.

## Connect other MCP clients

The MCP Server gives clients outside Paseo, such as Claude Code, Codex, Cursor, or a script, the same top-level tools over HTTP. It is off by default.

1. In the app, open **Settings → Host → MCP Server** and turn on **Enable MCP Server**.
2. Choose **Connect an app**, then pick the client. The guide shows the MCP URL and the command or config entry. With **Require tokens** on, it creates a token and fills it in.

The server mounts on the daemon's HTTP address at `/mcp` (`http://127.0.0.1:6767/mcp` by default). On the daemon port, `/mcp/agents` aliases `/mcp` with the same authentication and tools for existing client configurations. Add a public HTTPS address with **Tunnel**, or set **Public URL** when your own reverse proxy forwards to the daemon. If your reverse proxy forwards its own `Host` header, add that hostname to `daemon.hostnames` in `config.json`. Tunnels expose only the MCP Server, and need **Require tokens** or **Let apps sign in** on.

A client sees only the tools its access allows:

| Access      | Adds                                                      |
| ----------- | --------------------------------------------------------- |
| Read-only   | Hosts, workspaces, and agents.                            |
| Orchestrate | Starting agents and sending them prompts.                 |
| Full        | Creating and archiving workspaces and managing schedules. |

**Enable tools** under Tools & prompts does not change this list. Tools meant only for Paseo's own agents, such as heartbeats, voice, and browser tools, never appear.

### Tokens

**Require tokens** is on by default. Each client sends a token created in Paseo, `Authorization: Bearer <token>`, and gets that token's access. Paseo shows a token once and keeps only its hash. **Revoke** ends a token's access on the next request.

Claude Code:

```bash
claude mcp add --transport http paseo http://127.0.0.1:6767/mcp --header 'Authorization: Bearer <token>'
```

Codex reads the token from an environment variable, so it never lands in `config.toml`:

```bash
export PASEO_MCP_TOKEN='<token>'
codex mcp add paseo --url http://127.0.0.1:6767/mcp --bearer-token-env-var PASEO_MCP_TOKEN
```

Set `PASEO_MCP_TOKEN` in your shell profile too. When it is missing, Codex reports only `MCP server unavailable … initialization failed`.

### Sign in

Turn on **Let apps sign in** for apps that cannot send a token you paste, such as Claude, ChatGPT, Poke, and Grok. It works alongside **Require tokens**, or on its own.

1. Add the MCP URL in the app. The app opens a Paseo sign-in page in your browser, which shows a code.
2. Paseo asks you to approve the sign-in on every device connected to the host. Check that it shows the same code, choose the access, then choose **Approve**.
3. The browser returns to the app, which can now use Paseo tools.

Settings lists each app that signed in, marked **Signed in** with the address its browser returned to. **Revoke** ends its access. If you close the prompt, the sign-in stays under **Waiting for approval** for 3 minutes, and **Review** opens it again.

No Paseo app nearby? Choose **Create approval code** in settings. On the sign-in page, choose **Enter an approval code** and type it in. A code approves one sign-in and expires after 10 minutes.

Apps that run in the cloud reach Paseo from the internet, so they need an HTTPS address. Their setup guides use **Public URL**, or the tunnel URL when no public URL is set. A tunnel that restarts gets a new address, so apps saved with the old one must connect again.

When **Require tokens** and **Let apps sign in** are both off, every client that can reach an MCP URL gets **Default access**, with or without a token. Tokens neither add to nor narrow it. **Default access** starts at None, which exposes no tools. Tunnels cannot run while both are off.

## Mental model

Workspaces decide where work happens; agent parentage decides who owns the work.

- An agent that calls `create_agent` without a `workspaceId` gets a subagent in its own workspace.
- Passing a `workspaceId` places that subagent in another workspace without detaching it from its parent.
- A top-level MCP caller without a workspace gets a new local workspace.
- Create a workspace first when you need worktree isolation, a specific branch, or a pull request checkout.

MCP does not expose an agent-detach tool. Detaching is a manual user action in the app or CLI.

## Tools

### Agents

| Tool                       | Function                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create_agent`             | Create an agent, optionally placing it in an existing workspace with `workspaceId`. Use `initialPrompt` to start work; returns without waiting for completion. Pass `detached: true` for an independent agent with no parent link; pass `subscribe` to control durable lifecycle notifications (defaults to `true` for attached subagents, `false` when detached). `background: true` hides it from tabs, default lists, your subagent track and notifications. Omission inherits your own value. |
| `send_agent_prompt`        | Send a prompt using `agentId` and `prompt`; returns without waiting for completion and leaves subscriptions untouched (reports `subscribed: true \| false`). With `activeTurnBehavior: "queue"`, ordinary prompts wait for a running turn to end. Some provider commands, such as Codex `/compact`, can run alongside an active turn.                                                                                                                                                             |
| `subscribe_agent`          | Create a durable subscription to receive updates when another agent settles (idle with no active work or PR watches), errors, needs input, or closes while active.                                                                                                                                                                                                                                                                                                                                |
| `unsubscribe_agent`        | Remove a durable subscription to another agent (idempotent).                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `list_agent_subscriptions` | List the calling agent's active durable agent subscriptions.                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `get_agent_status`         | Return the latest snapshot for an agent.                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `list_agents`              | List agents across the host as compact rows (up to `limit`, default `20`, max `100`, with `totalCount` and `hasMore`). Filter by `query`, `workspaceId`, `cwd`, `statuses`, `labels`, `includeArchived`, or `includeBackground: true`. Omitting `cwd` searches the whole host, and `sinceHours` is removed.                                                                                                                                                                                       |
| `cancel_agent`             | Abort an agent's current run but keep the agent alive.                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `archive_agent`            | Soft-delete an agent and remove it from the active list.                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `kill_agent`               | Terminate an agent session permanently.                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `update_agent`             | Update an agent name, labels, or runtime settings such as mode/model/thinking/features.                                                                                                                                                                                                                                                                                                                                                                                                           |
| `get_agent_activity`       | Return recent agent timeline entries as a curated summary.                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `set_agent_mode`           | Switch an agent's session mode.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

Attached subagents created by Paseo agents start with a durable subscription (`subscribe: true`) for settled finish, error, permission, and active-close notifications; set `subscribe: false` or call `unsubscribe_agent` to stop receiving them, and call `subscribe_agent` to watch other agents. External MCP clients use `get_agent_status` and `get_agent_activity` to check results.

### Workspaces

| Tool                | Function                                                                                                                                                                                                                                                                                                                                            |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create_workspace`  | Create a local or worktree-isolated workspace, optionally with initial `metadata`. Worktrees can branch off, check out a branch, or a PR. `background: true` hides it from default lists and the sidebar while preserving history and access by ID. Omission inherits the calling agent’s workspace setting, or defaults to false without a caller. |
| `list_workspaces`   | List active workspaces as compact rows without inline `metadata` (up to `limit`, default `20`, max `100`, with `totalCount` and `hasMore`). Filter by `query`, `projectId`, `cwd`, or `includeBackground: true`.                                                                                                                                    |
| `inspect_workspace` | Return full details for one workspace, including `metadata`, branches, labels, status, and timestamps. Omit `workspaceId` on the local host to inspect the current workspace.                                                                                                                                                                       |
| `update_workspace`  | Update the current or specified workspace's `title` (`null` clears it) and/or structured `metadata` (top-level keys replace; `null` removes a key).                                                                                                                                                                                                 |
| `rename_workspace`  | Change the user-visible name of the current or specified workspace.                                                                                                                                                                                                                                                                                 |
| `archive_workspace` | Archive a workspace and the sessions it owns.                                                                                                                                                                                                                                                                                                       |

For worktree isolation, `create_workspace` accepts the same useful choices as the app: branch off from a base, check out an existing branch, or check out a pull request. The worktree remains an implementation detail of the workspace lifecycle.

Workspace `metadata` stores arbitrary JSON values under string keys and persists across daemon restarts. Common keys include `issues` (an array of issue URLs or references) and `body`, `summary`, or `notes`, alongside any custom keys your workflow needs. Pass `null` for a key in `update_workspace` to remove it.

### Workspace scripts

These tools manage scripts configured in a workspace's `paseo.json`. Each requires an explicit `workspaceId`; start and stop also require the configured `scriptName`.

| Tool                     | Function                                                                                |
| ------------------------ | --------------------------------------------------------------------------------------- |
| `list_workspace_scripts` | List configured scripts with lifecycle, terminal, port, proxy URL, and health metadata. |
| `start_workspace_script` | Start a configured script through Paseo's managed launcher.                             |
| `stop_workspace_script`  | Stop a running script through its supervised terminal.                                  |

See [Git worktrees](/docs/worktrees#scripts-and-services) for `paseo.json` configuration.

### Terminals

| Tool                 | Function                                                                     |
| -------------------- | ---------------------------------------------------------------------------- |
| `list_terminals`     | List terminal sessions for one working directory or all working directories. |
| `create_terminal`    | Create a terminal session for a working directory.                           |
| `kill_terminal`      | Kill a terminal session.                                                     |
| `capture_terminal`   | Capture plain-text output from a terminal session.                           |
| `send_terminal_keys` | Send text or special key tokens to a terminal session.                       |

### Schedules and heartbeats

Both use the same cron engine, but they have deliberately different interfaces.

| Tool                | Function                                                                     |
| ------------------- | ---------------------------------------------------------------------------- |
| `create_schedule`   | Create a cron schedule that starts a new agent for each run.                 |
| `list_schedules`    | List new-agent schedules managed by the daemon.                              |
| `inspect_schedule`  | Inspect a schedule and its run history.                                      |
| `pause_schedule`    | Pause an active schedule.                                                    |
| `resume_schedule`   | Resume a paused schedule.                                                    |
| `update_schedule`   | Change a schedule's cron, prompt, agent settings, limits, or other settings. |
| `schedule_logs`     | Return recent runs and output for a schedule.                                |
| `run_schedule_once` | Start one new-agent schedule run without changing its cron.                  |
| `delete_schedule`   | Delete a new-agent schedule permanently.                                     |
| `create_heartbeat`  | Send a recurring cron-backed prompt into the current agent.                  |
| `delete_heartbeat`  | Delete one of the current agent's heartbeats.                                |

MCP heartbeats are ephemeral: create or delete them. To change one, delete it and create a replacement. Pause, resume, update, inspect, logs, and run-once apply to new-agent schedules only.

New-agent run workspaces are archived when each run ends by default. Pass `archiveOnFinish: false` to `create_schedule` or `update_schedule` to [keep subsequent run workspaces](/docs/schedules#keep-run-workspaces) active; it is the **Archive on finish** option in the app.

### Agent profiles

| Tool            | Function                                                                                                                                                                                                                                                                   |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_profiles` | Return the host's saved agent profiles, including notes and launch settings. When usage reporting is enabled, matching profiles reference quota and balance reports in the top-level `usage` map through `usageReportIds`. Returns an empty list when none are configured. |

Before delegating, read each profile's `notes` and choose the profile the user named or the one that fits the task. See [Agent profiles](/docs/agent-profiles) for setup and example notes.

`create_agent` has no profile parameter and requires a `provider/model` pair. If the profile has no model, call `list_models` for its provider and choose an available model for the task before launching. Apply the chosen profile's values to the launch request:

| Profile field                   | `create_agent` field                                                        |
| ------------------------------- | --------------------------------------------------------------------------- |
| `provider` and optional `model` | `provider` as `provider/model`, using the saved or discovered model ID      |
| `modeId`                        | `settings.modeId`                                                           |
| `thinkingOptionId`              | `settings.thinkingOptionId`                                                 |
| `systemPrompt`                  | `settings.systemPrompt`                                                     |
| `options`                       | `settings.features`                                                         |
| `notes`                         | Selection guidance for the orchestrator; supply the task in `initialPrompt` |

Omit absent optional settings. If no profile fits, use provider discovery to choose available settings.

### Providers

| Tool               | Function                                                          |
| ------------------ | ----------------------------------------------------------------- |
| `list_providers`   | List configured agent providers, availability, and modes.         |
| `list_models`      | List models for an agent provider.                                |
| `inspect_provider` | Inspect compact provider capabilities and draft feature settings. |

### Permissions

| Tool                       | Function                                          |
| -------------------------- | ------------------------------------------------- |
| `list_pending_permissions` | Return pending permission requests across agents. |
| `respond_to_permission`    | Approve or deny a pending permission request.     |

### Browser

Browser automation is opt-in and adds tools for opening tabs, reading pages, clicking, typing, and taking screenshots. See the [Browser tools reference](/docs/browser-tools).

### Voice

| Tool    | Function                                                                                  |
| ------- | ----------------------------------------------------------------------------------------- |
| `speak` | Speak text through daemon-managed voice output. Available only in voice-enabled sessions. |
