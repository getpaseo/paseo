---
title: TypeScript SDK
description: Connect to a Paseo daemon from TypeScript, run coding agents, and read their replies.
nav: TypeScript SDK
order: 34
category: Automate
---

# TypeScript SDK

`@getpaseo/client` drives a Paseo daemon from your own TypeScript program. You pick a provider and model, give an agent a prompt and a directory, and wait for the reply.

The daemon launches the provider CLI, keeps the session alive, and streams it to the Paseo app. Agents created through the SDK appear in Paseo beside sessions you started by hand and stay there after your program exits.

Use the SDK to:

- turn an issue, alert, or webhook into a coding task;
- run several agents in parallel and collect their replies;
- keep a session open and send follow-up prompts;
- build a custom dashboard or automation over your agents.

## Requirements

- Node.js 22 or newer.
- A running Paseo daemon. Start one locally with:

```bash
npx @getpaseo/cli
```

By default, the local daemon listens on `ws://127.0.0.1:6767/ws`.

## Install

```bash
npm install @getpaseo/client
```

## Connect

```ts
import { createPaseoClient } from "@getpaseo/client";

const client = createPaseoClient({ url: "ws://127.0.0.1:6767/ws" });
await client.connect();
```

`connect()` resolves once the daemon has identified itself. If the daemon requires a password, pass it in the client configuration:

```ts
const client = createPaseoClient({
  url: "wss://devbox.example.com/ws",
  password: "my-secret",
});
```

## Create an agent

```ts
const agent = await client.agents.create({
  config: { provider: "codex/gpt-5.5" },
  cwd: "/Users/me/dev/storefront",
  prompt: "Review the current diff and name the riskiest change.",
});
```

`config.provider` uses the `provider/model` format. See [Providers and events](/docs/sdk/providers-and-events) to discover available providers, models, modes, and controls at runtime.

`cwd` is the directory the agent works in. Paseo creates a workspace behind it. See [Agents and workspaces](/docs/sdk/agents-and-workspaces) to reuse an existing workspace or create a worktree instead.

`create()` resolves as soon as the session exists. The prompt is still running.

## Wait for the reply

```ts
const result = await agent.waitForFinish();

if (result.status === "idle") {
  console.log(result.lastMessage);
}
```

`waitForFinish()` waits up to 10 minutes by default. Pass a timeout in milliseconds to change it. It returns one of four statuses:

| Status       | Meaning                                                           |
| ------------ | ----------------------------------------------------------------- |
| `idle`       | The turn finished and the agent can accept another prompt.        |
| `permission` | The agent needs a person to answer a permission request in Paseo. |
| `error`      | The provider ended the turn with an error.                        |
| `timeout`    | The deadline elapsed. The agent is still running.                 |

A timeout does not cancel the agent.

## Disconnect

```ts
await client.close();
```

Closing the client leaves the agent running on the daemon and visible in Paseo. A later program can reach it again by ID:

```ts
const agent = client.agents.ref("agent_01H8X...");
await agent.refresh();
await agent.run("Now write the fix.");
```

## Next

- [Agents and workspaces](/docs/sdk/agents-and-workspaces): follow-up prompts, workspaces, worktrees, background runs, subagents, terminals, and archiving.
- [Providers and events](/docs/sdk/providers-and-events): discovering providers, models, modes, and controls, and subscribing to live status and timeline events.
- [Recipes](/docs/sdk/recipes): complete patterns for issue integrations, parallel review, resident agents, and temporary-agent cleanup.
- [TypeScript SDK API](/docs/reference/sdk): full reference for client methods, handles, provider options, and tool policies.
