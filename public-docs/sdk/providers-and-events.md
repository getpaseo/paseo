---
title: Providers & events
description: Discover providers, models, modes, and controls, configure agent sessions, and subscribe to live status, timeline, workspace, and catalog updates.
nav: Providers & events
order: 342
category: Automate
---

# Providers & events

Every agent configuration selects a provider and model from the daemon catalog, and owned subscriptions let you follow live status, timeline, background work, workspace, and catalog updates without maintaining a second state model.

## Configure a session

Every agent configuration names both the provider and model in `provider/model` format. The first `/` separates the provider from the model, and model IDs can contain additional slashes.

```ts
const agent = await client.agents.create({
  config: {
    provider: "codex/gpt-5.5",
    modeId: "full-access",
    thinkingOptionId: "high",
    options: {
      web_search: "disabled",
    },
  },
  cwd: process.cwd(),
  prompt: "Implement the accepted plan and run focused tests.",
});
```

| Field              | Meaning                                                                           |
| ------------------ | --------------------------------------------------------------------------------- |
| `provider`         | Required `provider/model` selection.                                              |
| `modeId`           | Provider operating or permission mode.                                            |
| `thinkingOptionId` | Provider reasoning level.                                                         |
| `options`          | Provider-native settings and values for controls from `providers.listControls()`. |
| `systemPrompt`     | Additional system or developer instructions.                                      |
| `mcpServers`       | Session-scoped MCP servers.                                                       |
| `toolPolicy`       | Preapproved tools and unattended fallback rules.                                  |

See [Provider options](/docs/reference/sdk#provider-options) for accepted sandbox and permission settings per provider, and [Tool policy](/docs/reference/sdk#tool-policy) for preapprovals and unattended runs. `featureValues` remains supported as a deprecated alias for `options`.

## Discover installed providers and models

```ts
const snapshot = await client.providers.waitForReady({
  cwd: process.cwd(),
  timeoutMs: 60_000,
});

for (const entry of snapshot.entries) {
  if (entry.status !== "ready") continue;

  for (const model of entry.models ?? []) {
    console.log(`${entry.provider}/${model.id}`);
  }
}
```

Each entry finishes as `ready`, `unavailable`, or `error`. `snapshot()` returns immediately and can include `loading` entries.

Select the default discovered model when you do not want to hardcode one:

```ts
const snapshot = await client.providers.waitForReady({ cwd: process.cwd() });
const entry = snapshot.entries.find((candidate) => candidate.status === "ready");
const model = entry?.models?.find((candidate) => candidate.isDefault) ?? entry?.models?.[0];

if (!entry || !model) throw new Error("No provider model is ready");

const agent = await client.agents.create({
  config: {
    provider: `${entry.provider}/${model.id}`,
  },
  cwd: process.cwd(),
  prompt: "Summarize this repository.",
});
```

## Discover modes, thinking levels, and controls

Use `listModels()`, `listModes()`, and `listControls(draftConfig)` to discover what a provider accepts for a given directory and draft configuration:

```ts
const models = await client.providers.listModels("codex", { cwd: process.cwd() });
const modes = await client.providers.listModes("codex", { cwd: process.cwd() });

const selectedModel = models.models[0]?.id;
const selectedMode = modes.modes[0]?.id;
if (!selectedModel) throw new Error("No Codex model is available");

const { controls, options } = await client.providers.listControls({
  provider: `codex/${selectedModel}`,
  cwd: process.cwd(),
  modeId: selectedMode,
});
```

`providers.listControls(draftConfig)` returns the option controls a draft agent would show and the effective `options` it would run with, resolved from `config.json` defaults and the draft's `providerOptions`. `listFeatures()` is deprecated in favor of `listControls()`.

Always use IDs returned by the daemon because installed providers, modes, thinking options, and configured models differ between hosts. See [`client.providers`](/docs/reference/sdk#clientproviders) for the full provider API.

To troubleshoot an unavailable provider, request its diagnostic report:

```ts
const result = await client.providers.diagnostic("codex");
console.error(result.diagnostic);
```

Host-level profiles, binaries, credentials, and custom providers are configured in [Custom providers](/docs/providers/custom).

## Subscribe to live updates

Use an owned subscription to fetch a snapshot and follow its changes. On capable daemons, connecting, plain reads, and local directory listeners do not start observation. Each observation gets a new server-issued ID, even when its filter matches another observation.

## Follow one agent's status

```ts
const directory = await client.agents.list({
  filter: { includeArchived: false },
  subscribe: {},
});

directory.subscription.subscribe({
  snapshot({ entries }) {
    const entry = entries.find(({ agent }) => agent.id === agentId);
    console.log(entry?.agent.status);
  },
  update(message) {
    if (message.type !== "agent_update") return;
    const update = message.payload;
    if (update.kind === "upsert" && update.agent.id === agentId) {
      console.log(update.agent.status);
    } else if (update.kind === "remove" && update.agentId === agentId) {
      console.log("Agent removed from this directory");
    }
  },
});

// When this view closes:
await directory.subscription.release();
```

`list({ subscribe: {} })` returns the snapshot, `subscriptionId`, and `subscription`. Omitting `subscribe` returns only a snapshot. Do not supply a subscription ID. The subscription delivers its snapshot before updates and receives a new ID and snapshot after reconnect. Releasing it leaves other observations and the underlying agents intact.

`client.agents.subscribe()` and agent-handle `subscribe()` add local listeners to observations owned by that API instance. They do not request data. Use the returned subscription's callbacks when multiple filtered views need separate updates.

## Follow an agent's background work

Background work is what an agent left running after its tool call returned: a Claude shell started with `run_in_background`, a `Monitor` watch, or another task that is not a subagent. Subagents and workflows stay in the agent's subagents.

```ts
const agent = client.agents.ref(agentId);

const unsubscribe = agent.backgroundWork.subscribe((items) => render(items));

// When this view closes:
unsubscribe();
```

`subscribe()` calls the listener with the current list once the subscription is established, again after each reconnect, and then with the whole list on every change. Use `list()` for a one-shot read. Each item has `id`, `kind` (`"shell"`, `"monitor"`, or `"other"`; treat unknown values as `"other"`), `description` (or `null`), optional `command`, and `startedAt`, the time Paseo first observed it. Inventory is scoped to the current provider session and is not persisted. When its runtime is lost, its old items are discarded. An unavailable inventory is reported as an error rather than an empty list.

Pass `subscribe(listener, { onError })` to receive setup or list errors. After a setup failure, create a new subscription. After a list failure, the list is read again on the next reconnect. Without `onError`, the error is logged.

`list()` rejects and `subscribe()` throws when the host does not advertise `features.agentBackgroundWork`; ask the user to update the host. For an item with `canStop`, call `backgroundWork.stop(item)` to wait for provider confirmation. Stopping requires `features.agentBackgroundWorkStop`.

## Follow timeline events

```ts
let entries = (await agent.timeline.refetch()).entries;

const unsubscribe = agent.timeline.subscribe((update) => {
  const { event } = update;
  if (event.type === "subscription_restored") {
    // Live delivery has resumed. Choose whether to fetch missed history.
    console.log("Reconnected; events may have been missed");
    return;
  }
  if (event.type === "error") {
    console.error("Timeline observation stopped:", event.error);
    return;
  }
  if (event.type === "replacement") {
    // Previously fetched history belongs to an old epoch. Fetch the page your UI needs.
    void agent.timeline.refetch().then((page) => console.log(page.entries));
    return;
  }
  if (event.type === "rewind") {
    // Entries that started in [retireFromSeq, seq) left the conversation. Later ones stay.
    entries = entries.filter(
      (entry) => entry.seqStart < event.retireFromSeq || entry.seqStart >= event.seq,
    );
    return;
  }
  if (event.type === "timeline" && event.item.type === "assistant_message") {
    process.stdout.write(event.item.text);
  }

  if (event.type === "turn_completed") {
    console.log("\nTurn completed");
  }
});
```

Await `unsubscribe.ready` before starting work whose events you need to observe. It waits for the initial live subscription (local listener attachment on broadcast-only hosts). Initial history is a separate [read](#fetch-timeline-history). Call `unsubscribe()` to release demand, or await `unsubscribe.release()` for teardown.

After reconnect, the same handle receives `{ agentId, subscriptionId, event: { type: "subscription_restored" } }` before subsequent live updates. This is a local SDK notification after membership acknowledgement (local attachment on broadcast-only hosts). The subscription gets a fresh ID. No history is fetched automatically, and missed events are not replayed.

Choose recovery for your consumer: continue live, request a recent page, or call `timeline.refetch({ direction: "after", cursor: { epoch, seq } })` using your saved position. Live delivery continues while your read is pending, so buffer or reconcile those events with the returned page by epoch and sequence. Follow `hasNewer` and `endCursor` to read further pages when needed. A live `replacement` invalidates the previous epoch. A live `rewind` keeps the epoch and removes the entries whose `seqStart` is at least `retireFromSeq` and below `seq`; entries from `seq` on belong to the rewound conversation. A failed explicit history read rejects that read and leaves the live subscription active.

Subscription establishment failures deliver `{ agentId, event: { type: "error", error } }` and release the observation. Establish a new subscription when ready to retry. Releasing a subscription stops its callbacks and prevents restoration after reconnect.

Assistant messages can arrive in pieces. Concatenate their text when you need a complete message, or use `run()` and read `lastMessage` when you only need the final reply.

Turn completion comes from `turn_completed`, `turn_failed`, or `turn_canceled`. Do not infer turn completion from an `agent_update` transition to `idle`. See [Timeline handle](/docs/reference/sdk#timeline-handle) for every method and option.

## Fetch timeline history

```ts
const page = await agent.timeline.refetch({
  direction: "before",
  limit: 100,
  projection: "projected",
});

for (const entry of page.entries) {
  console.log(entry.seqStart, entry.seqEnd, entry.item.type);
}
```

Use `startCursor`, `endCursor`, `hasOlder`, and `hasNewer` from the result to page without inventing offsets. A page can carry `retirements`, the rewinds whose `seq` falls inside it. When you append the page to entries you already hold, first drop held entries whose `seqStart` is at least that retirement's `retireFromSeq` and below its `seq`. Entries you hold from `seq` on stay.

## Follow workspace updates

```ts
const directory = await client.workspaces.list({ subscribe: {} });
directory.subscription.subscribe({
  snapshot({ entries }) {
    console.log(entries);
  },
  update(message) {
    if (message.type === "workspace_update") console.log(message.payload);
  },
});

// When this view closes:
await directory.subscription.release();
```

## Follow provider catalog changes

```ts
const unsubscribe = client.providers.subscribe((update) => {
  const ready = update.entries.filter((entry) => entry.status === "ready");
  console.log(
    "Ready providers:",
    ready.map((entry) => entry.provider),
  );
});
console.log(await client.providers.snapshot());

// When this view closes:
unsubscribe();
```

Provider and project `subscribe()` calls request their own updates and release that demand on unsubscribe. For an initial project cache, buffer updates while awaiting `client.projects.list()`, then apply them after the snapshot.

Call `client.close()` when your application no longer needs the connection.

## Older daemons

The same methods work on older daemons over the existing connection and legacy delivery behavior. Old directory subscriptions share a server slot, so a later filtered observation replaces that slot's filter. Handles keep local IDs and separate callbacks, but independent server filters require an updated daemon. Releasing a handle detaches its callbacks, while old daemons may continue sending broadcasts.

## Next

- [Agents and workspaces](/docs/sdk/agents-and-workspaces): workspaces, worktrees, background runs, subagents, terminals, and archiving.
- [Recipes](/docs/sdk/recipes): issue integrations, parallel reviewers, resident roles, and safe cleanup.
- [TypeScript SDK API](/docs/reference/sdk): complete API reference for every namespace and option.
