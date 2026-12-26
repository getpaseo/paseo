---
title: Orchestration
description: Coordinate agents across providers and machines, delegate work in parallel worktrees, and keep tasks moving with schedules and heartbeats.
nav: Orchestration
order: 31
category: Automate
---

# Orchestration

Paseo lets your coding agents coordinate other agents, split work across providers and machines, and keep tasks moving automatically.

You can also supervise each task directly in the app. [Run parallel tasks in separate worktrees](/docs/workspaces), inspect their diffs, and test each branch in a terminal and browser before choosing what to merge.

## Get started

Agents orchestrate other agents through built-in Paseo tools or [The CLI](/docs/cli). Both routes let a parent agent launch subagents, create workspaces, send prompts, and track results.

### Built-in Paseo tools

Built-in Paseo tools are on by default so agents running inside Paseo can manage workspaces and agents on their host directly.

1. Open **Settings → Host → Tools & prompts**.
2. Confirm that **Enable tools** is on.
3. Start a new agent, or reload an existing agent so it receives the tool catalog.
4. Ask your agent to delegate work:

> Use Paseo to launch a second agent to review this branch. Have it report potential bugs without changing files, then summarize its findings.

The worker appears in the **Subagents track** near the composer. Attached subagents created with [`create_agent`](/docs/reference/mcp#create_agent) start with a durable notification subscription (`subscribe: true`), so your main agent receives an update when the worker finishes while you keep talking.

Configure tool groups and provider policies on the [MCP server](/docs/mcp) page, or install [agent skills](/docs/skills) for reusable orchestration prompts.

### CLI

Agents with shell access can use [The CLI](/docs/cli) without enabling built-in tools. With Paseo installed, a running daemon, and Codex configured:

```bash
paseo run --provider codex --no-wait \
  "Review this branch without changing files"
paseo ls -a
```

The first command starts a worker and returns immediately. The second lists archived and background agents as well. When an agent inside Paseo runs `paseo run` against its own daemon, Paseo validates `PASEO_AGENT_ID` and creates the worker as a subagent in the same workspace. From your own terminal, `paseo run` starts in a new local workspace.

## Pick settings once with agent profiles

Save a provider, model, thinking level, mode, optional system prompt, and feature settings as an [agent profile](/docs/agent-profiles). Add **When to use** notes so an orchestrating agent can pick the right profile for UI work, planning, or independent review before calling [`create_agent`](/docs/reference/mcp#create_agent).

## Send work to a different model

Keep planning in your main chat and delegate implementation to a specialist model:

> Use Paseo to check my agent profiles and their notes. Choose one for implementation, create a workspace with worktree isolation, and launch a subagent there to implement the parser change. Have it run the focused tests and report back.

The worker edits files in its own worktree. If no profile fits, the agent can inspect your configured providers and models and tell you which combination it selected.

## Fan out research

Split independent questions between read-only workers in the same workspace:

> Create three Paseo subagents in this workspace. Have one trace the request path, one inspect the tests, and one look for related regressions. Do not edit files. Synthesize their findings when all three report back.

The workers share your files and appear in the **Subagents track**. Your main agent collects all three reports into one answer.

## Parallelize edits without collisions

Give each independent change its own worktree-isolated workspace:

> Split these two issues between two Paseo subagents. Create a separate workspace with worktree isolation from main for each issue. Check my profiles for suitable implementation settings, and have each agent run the focused checks for its change. Summarize both diffs when done.

Each worker edits a separate git worktree so changes do not collide. You receive two diffs to inspect along with their test results.

## Implement, then review

Use separate agents to write and review a change:

> Check my Paseo profiles and their notes for implementation and review. Create a workspace with worktree isolation and launch an implementation worker there. When it finishes, launch an independent reviewer in that workspace to check correctness, missing tests, and unnecessary complexity. Bring the review back here.

The reviewer inspects the worker's files in a fresh conversation. Use profiles from different providers when you want another model family's judgment.

## Send a prompt to another agent

Agents can prompt each other by **agent ID**, including agents in other workspaces on the same host that they did not launch.

1. Right-click the receiving agent's tab and select **Copy agent id**.
2. Paste that ID into your conversation with the sending agent and ask:

> Use Paseo to send this prompt to agent [paste agent ID here]: "Review the parser changes in your workspace and report any missing test cases."

The receiving agent gets the prompt in its existing conversation. Underneath, the sending agent calls [`send_agent_prompt`](/docs/reference/mcp#send_agent_prompt) or [`paseo send`](/docs/reference/cli#paseo-send). Agents can also discover IDs with `list_agents` or `paseo ls`.

When an agent sends a prompt to a recipient that is currently running a turn (via `send_agent_prompt` or `paseo send` with `PASEO_AGENT_ID` set), Paseo defaults to `steer`. Pass MCP `activeTurnBehavior` or CLI `--behavior` to override how an active turn handles the prompt:

| Value       | Behavior when the receiving agent is mid-turn                                                                         |
| ----------- | --------------------------------------------------------------------------------------------------------------------- |
| `steer`     | Adds the prompt to the running turn. Default for agent senders, falling back to `queue` if the provider cannot steer. |
| `queue`     | Holds the prompt until the current turn finishes.                                                                     |
| `interrupt` | Stops the running turn and starts a new turn with the prompt. Default for `paseo send` from a human shell.            |

**Warning:** If you use `queue`, a later `steer` from an agent can carry your message into the running turn. If the turn stops or is interrupted before the recipient reads the steer, both messages can be lost. Wait for the turn to finish before steering again. For immediate delivery, use `interrupt`.

The response tells the sending agent which behavior occurred. To have the recipient send a separate prompt back, include the sender's agent ID in the message.

## Check, redirect, or continue work

Send follow-up instructions to your lead agent as subagents run:

> Summarize what the subagents are doing and flag anything blocked.

Your lead agent inspects subagent status and reports progress in the main conversation.

> Tell the parser worker to add the malformed-input case and rerun its test file.

The worker continues in its existing conversation.

> Cancel the UI worker's current turn, but keep the agent so I can redirect it.

The current turn stops while the worker remains alive for a new prompt.

## Work on another machine

You can coordinate work on remote machines in two ways:

- **Connected hosts (built-in tools):** register remote daemons on your local daemon as [connected hosts](/docs/server/connected-hosts). Agents on your local daemon discover remote hosts with `list_hosts` and pass `serverId` to fleet-capable tools such as `create_workspace` and `create_agent`.
- **CLI `--host`:** target any reachable remote daemon directly from a shell-capable agent using [The CLI](/docs/cli#context-and-targets) and `--host`.

> Use Paseo to list my connected hosts, pick the build box, and launch an agent in the backend workspace to investigate the failing build without changing files. Summarize its findings here.

The repository and chosen provider must be available on the destination host. When creating a remote agent session, specify the destination workspace along with an explicit provider and model.

## Keep an agent working with a heartbeat

A heartbeat sends a recurring cron-backed prompt back into the same agent, preserving its conversation context:

> Use Paseo to create a heartbeat every 10 minutes. Continue this migration in small steps, run the focused checks after each step, and delete the heartbeat when the migration is complete. Set it to expire after two hours.

The agent resumes on that cadence until it deletes the heartbeat or the expiration time arrives. To launch a fresh agent on each run instead, [create a schedule](/docs/schedules).

## Where the work appears

Open the **Subagents track** near the composer to inspect delegated work.

|              | Paseo subagents                                | Native provider subagents                      |
| ------------ | ---------------------------------------------- | ---------------------------------------------- |
| Provider     | Any configured provider                        | Chosen within the parent provider's own system |
| Workspace    | Current or explicitly selected workspace       | Managed by the provider                        |
| Conversation | Full agent session you can talk to             | Read-only timeline                             |
| Controls     | Follow up, change settings, archive, or detach | Lifecycle managed by the provider              |

A Paseo subagent placed in another workspace still belongs to its parent's track and also opens as a tab in its own workspace. To make a subagent a top-level agent without stopping it, detach it in the app or run [`paseo agent detach <id>`](/docs/reference/cli#paseo-agent).
