---
title: Agents & workspaces
description: Create, run, reuse, place, and archive agents, workspaces, and terminals with the TypeScript SDK.
nav: Agents & workspaces
order: 341
category: Automate
---

# Agents & workspaces

A workspace gives agents, terminals, browsers, and files a durable home in the Paseo app for one task. An agent handle holds a stable agent ID and manages turns without exposing daemon RPCs.

## Open a directory

```ts
const workspace = await client.workspaces.open("/Users/me/dev/storefront");

console.log(workspace.id);
console.log(workspace.directory);
```

`open()` creates the project when needed and reuses the active workspace for that exact directory. Use it when the directory is the identity you care about.

## Create a fresh workspace

`create()` always creates a new workspace, even when another workspace already uses the directory:

```ts
const workspace = await client.workspaces.create({
  source: {
    kind: "directory",
    path: "/Users/me/dev/storefront",
  },
  title: "Checkout issue 42",
});
```

Create a Paseo-owned worktree when concurrent work needs an isolated checkout:

```ts
const workspace = await client.workspaces.create({
  source: {
    kind: "worktree",
    cwd: "/Users/me/dev/storefront",
    action: "branch-off",
    refName: "main",
    branchName: "fix/checkout-42",
  },
  title: "Checkout issue 42",
});
```

Pass `agent` to create the workspace and its first agent in one call. See the [combined background workspace example](#run-work-in-a-background-workspace). Set visibility on the workspace options because `agent.background` is rejected there.

You can pass `projectId` in either source when you already have one. Most integrations should omit it because the daemon finds or creates the project from the directory.

Pass `background: true` to hide a workspace from default discovery. Its agents and terminals remain durable, with ordinary history, lifecycle hooks, archive behavior, and exact-ID access. The app sidebar offers **Show background** without dropping replicated state.

`background` is creation-only. Omitting it defaults to `false`. When `callerAgentId` identifies an agent creating a new workspace, omission inherits the caller's visibility: `true` when the caller agent or its workspace is background. An explicit `false` or `true` overrides inheritance. Agent creation that creates its own workspace applies `background` to both the workspace and the agent. To hide one agent inside an existing workspace, see [Run a helper as a background agent](#run-a-helper-as-a-background-agent).

Creation and inclusive discovery require `features.backgroundWorkspaces`. On an older host, the client rejects the call with an update-host message. See [`client.workspaces`](/docs/reference/sdk#clientworkspaces) for every creation option.

## Start an agent in a workspace

Create an agent through the workspace handle so the handle supplies both the workspace ID and its directory:

```ts
const agent = await workspace.agents.create({
  config: {
    provider: "claude/claude-sonnet-5",
  },
  prompt: "Review the checkout flow and propose one focused fix.",
  labels: { source: "checkout-review" },
});

const result = await agent.waitForFinish();
console.log(result.status, result.lastMessage);
```

For a one-off agent, you can call `client.agents.create()` directly:

```ts
const agent = await client.agents.create({
  config: {
    provider: "claude/claude-sonnet-5",
  },
  cwd: "/Users/me/dev/storefront",
  prompt: "Map the checkout flow before changing anything.",
});
```

The daemon still creates a project and a fresh workspace. Read `agent.workspaceId` when you need the generated workspace ID.

Use `config.options` and `config.toolPolicy` to configure sandboxing and unattended permission rules. See [Provider options](/docs/reference/sdk#provider-options) and [Tool policy](/docs/reference/sdk#tool-policy).

## Keep a session alive for follow-ups

Create an idle session when prompts will arrive later:

```ts
const reviewer = await client.agents.create({
  config: {
    provider: "codex/gpt-5.5",
  },
  cwd: "/Users/me/dev/storefront",
  title: "Checkout reviewer",
});

const first = await reviewer.run("Review the current diff.");

if (first.status === "idle") {
  const second = await reviewer.run("Now focus on failure recovery.");
  console.log(second.lastMessage);
}
```

Use `send()` for fire-and-forget delivery. Use `run()` when your program needs the outcome of that turn.

## Find and continue existing agents

Set `labels` at creation, then filter on them. The daemon performs the matching:

```ts
const page = await client.agents.list({
  filter: { labels: { "issue-provider": "my-tracker" } },
});

for (const { agent } of page.entries) {
  console.log(agent.id, agent.title, agent.status);
}
```

Continue an agent you already have an ID for with `ref()`:

```ts
const agent = client.agents.ref("agent_01H8X...");

const result = await agent.run("Now write the fix.");
console.log(result.lastMessage);
```

`ref()` does not contact the daemon. Call `refresh()` first when you need to confirm that the agent still exists. `refresh()` returns `null` if it does not.

## Create a subagent

Create a subagent through its workspace. The handle owns placement, so you do not repeat its directory:

```ts
if (!parent.workspaceId) throw new Error("Parent has no workspace");

const workspace = client.workspaces.ref(parent.workspaceId);
const child = await workspace.agents.create({
  config: {
    provider: "codex/gpt-5.5",
  },
  parent,
  title: "Implement checkout fix",
  prompt: "Implement the accepted checkout plan and run focused tests.",
});
```

`parent` establishes parentage. Archiving a parent cascade-archives its subagents. Call `detach()` first when a subagent should continue independently.

## Run work in a background workspace

Create a background workspace and its first agent in one call. Put `background` on the workspace options and the agent configuration under `agent`:

```ts
const cwd = "/Users/me/dev/storefront";
const workspace = await client.workspaces.create({
  source: { kind: "directory", path: cwd },
  background: true,
  agent: {
    cwd,
    config: { provider: "codex/gpt-5.5" },
    prompt: "Review the checkout flow.",
  },
});
```

The call returns a workspace handle and starts its first agent with the supplied prompt.

Background agents keep their history and survive daemon restarts. Default discovery hides them. Use `client.agents.list({ filter: { includeBackground: true } })` to include them. Exact-ID handles work normally. See [Create a fresh workspace](#create-a-fresh-workspace) for defaults and caller inheritance.

## Run a helper as a background agent

Pass `background: true` to run a helper in a workspace the user may have open. A background agent opens no tab, stays out of its parent's subagent track and the sidebar status, and raises no notifications. Default lists leave it out.

```ts
const helper = await client.workspaces.ref(workspaceId).agents.create({
  config: { provider: "codex/gpt-5.5" },
  prompt: "Summarize the last turn in one line.",
  background: true,
});
const result = await helper.waitForFinish();
console.log(result.lastMessage);
await helper.archive();
```

An agent created under a background `parent` is background unless you pass `background: false`. A parent on another host passes this on only as a handle. With a bare address, pass `background` explicitly. Placing a background agent in an existing workspace or under a parent requires `features.backgroundAgents`. On an older host, the SDK throws `"Update the host to use background agents."` before sending.

## Request structured output

```ts
const schema = {
  type: "object",
  properties: {
    summary: { type: "string" },
    risk: { type: "string", enum: ["low", "medium", "high"] },
  },
  required: ["summary", "risk"],
  additionalProperties: false,
};

const agent = await client.agents.create({
  config: {
    provider: "codex/gpt-5.5",
  },
  cwd: "/Users/me/dev/storefront",
  outputSchema: schema,
  prompt: "Assess the release risk of the current diff.",
});

const result = await agent.waitForFinish();
if (result.status !== "idle" || !result.lastMessage) {
  throw new Error(result.error ?? "Agent returned no structured output");
}

const assessment = JSON.parse(result.lastMessage) as {
  summary: string;
  risk: "low" | "medium" | "high";
};
```

Validate the parsed value in your application before using it as trusted input.

## Read agent state and commands

```ts
const agent = client.agents.ref("agent_01H8X...");
await agent.refresh();

if (agent.pendingPermissions?.length) {
  console.log(`Waiting on ${agent.pendingPermissions.length} permission request(s)`);
}
console.log(agent.lastUsage?.totalCostUsd, agent.runtimeInfo?.sessionId);
```

The [agent handle](/docs/reference/sdk#agent-handle) exposes `status`, `capabilities`, `availableModes`, `pendingPermissions`, `activeTurn`, `lastUsage`, `lastError`, `features`, `runtimeInfo`, `archivedAt`, `workspaceId`, and `cwd` as properties. All of them read the last snapshot the handle observed and never fetch.

A handle from `ref()` has observed nothing, so every property is `null` until `refresh()`, `run()`, `waitForFinish()`, a timeline refetch, or `subscribe()` delivers a snapshot. Optional values in an observed snapshot also read as `null`. Use `current()` when you need the whole snapshot or need to distinguish those states.

`subscribe()` is a local listener fed by an owned agent-directory observation. See [Providers and events](/docs/sdk/providers-and-events#follow-one-agents-status) for the full subscription contract:

```ts
const unsubscribe = agent.subscribe(() => {
  if (agent.status === "error") console.error(agent.lastError);
});
const directory = await client.agents.list({ subscribe: {} });

// When this view closes:
unsubscribe();
await directory.subscription.release();
```

To inspect the commands and skills a running session loaded, call `agent.commands()`:

```ts
const { commands, error } = await agent.commands();
if (error) throw new Error(error);

const skills = commands.filter((command) => command.kind === "skill");
```

The result comes from the running session rather than a directory scan, so it includes commands and skills built into the provider that never appear on disk. `kind` is the provider's own classification and is optional. Treat a missing `kind` as unclassified rather than assuming `"command"`. A provider that cannot produce a list reports that in `error` and returns an empty `commands` array without rejecting.

## Start a terminal in a workspace

```ts
const terminal = await workspace.terminals.create({ name: "Development" });
terminal.write("echo ready");
terminal.sendKeys(["Enter"]);

const { lines } = await terminal.capture();
const { entries } = await workspace.terminals.list();
await terminal.kill();
```

Two workspaces can share a directory. The workspace handle supplies the ID that keeps their terminals separate. To use an ID you already have, call `client.workspaces.ref(workspaceId).terminals.create()`.

See [`client.terminals`](/docs/reference/sdk#clientterminals) for command arguments, working-directory overrides, input, and capture options.

## List workspaces

```ts
let cursor: string | undefined;

do {
  const page = await client.workspaces.list({
    filter: { query: "storefront" },
    page: { limit: 50, cursor },
  });

  for (const workspace of page.entries) {
    console.log(workspace.id, workspace.name, workspace.status);
  }

  cursor = page.pageInfo.nextCursor ?? undefined;
} while (cursor);
```

Background workspaces are left out unless `filter.includeBackground` is `true`. Use `client.workspaces.list({ filter: { includeBackground: true } })` or `client.agents.list({ filter: { includeBackground: true } })`. Workspace and agent snapshots carry `background`. An agent is hidden when it or its workspace is background.

## Refresh and archive a handle

```ts
const workspace = client.workspaces.ref(savedWorkspaceId);
const snapshot = await workspace.refresh();

if (snapshot) {
  const result = await workspace.archive();
  for (const warning of result.warnings ?? []) {
    console.log(warning.message);
  }
}
```

Before archiving a workspace, Paseo checks for work the archive would lose: running agents, uncommitted changes in a worktree it would remove, files in a folder Paseo created, and warnings from plugins. Any warning blocks the archive and nothing changes. `archivedAt` is then `null` and `warnings` lists what was found. Each warning has a `message` to show as written, an optional `code`, and `plugin: { id, name }` when a plugin reported it.

To archive anyway, pass `{ force: true }`. Paseo skips the checks, including plugin checks, and deletes what they warned about. Force only when the user agreed or your integration created the work:

```ts
await workspace.archive({ force: true });
```

Workspace archive is separate from agent archive. Archive agents and detach subagents explicitly when your integration owns their lifecycle:

```ts
await agent.archive(); // Soft-deletes the agent and closes its runtime.
await agent.unarchive(); // Restores an archived agent without reloading its provider session.
await child.detach(); // Keeps the subagent alive but removes its parent relationship.
```

Closing the SDK connection does not archive agents. Archive temporary agents explicitly, preferably in `finally`. See [Recipes](/docs/sdk/recipes) for cleanup and resident-agent patterns, and [TypeScript SDK API](/docs/reference/sdk) for the complete reference.
