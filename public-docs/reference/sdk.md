---
title: TypeScript SDK API
description: Public configuration, methods, handles, provider options, defaults, and lifecycle behavior for @getpaseo/client.
nav: TypeScript SDK API
order: 73
category: References
---

# TypeScript SDK API

Import every supported runtime value and TypeScript type from `@getpaseo/client`. For walkthroughs and patterns, see [SDK overview](/docs/sdk), [Agents and workspaces](/docs/sdk/agents-and-workspaces), [Providers and events](/docs/sdk/providers-and-events), and [Recipes](/docs/sdk/recipes).

## `createPaseoClient(config)` {#createpaseoclient}

Creates a client without opening the connection.

Required configuration:

| Field | Type     | Meaning                                     |
| ----- | -------- | ------------------------------------------- |
| `url` | `string` | Daemon WebSocket endpoint, including `/ws`. |

Common optional configuration:

| Field                   | Type          | Default        | Meaning                                          |
| ----------------------- | ------------- | -------------- | ------------------------------------------------ |
| `clientId`              | `string`      | Generated      | Stable identifier for logs and subscriptions.    |
| `password`              | `string`      | Unset          | Daemon password.                                 |
| `authHeader`            | `string`      | Unset          | Complete authorization-header value for a proxy. |
| `connectTimeoutMs`      | `number`      | Client default | Connection deadline.                             |
| `reconnect.enabled`     | `boolean`     | Client default | Reconnect after an unexpected disconnect.        |
| `reconnect.baseDelayMs` | `number`      | Client default | Initial reconnect delay.                         |
| `reconnect.maxDelayMs`  | `number`      | Client default | Maximum reconnect delay.                         |
| `logger`                | `PaseoLogger` | Unset          | Debug, info, warning, and error sink.            |

Relay E2EE clients can also pass `e2ee.enabled` and `e2ee.daemonPublicKeyB64`. `appVersion`, `runtimeGeneration`, and runtime-metrics options exist for Paseo client surfaces; ordinary integrations can omit them.

## Client lifecycle {#client-lifecycle}

| Method                 | Result            | Behavior                                                                  |
| ---------------------- | ----------------- | ------------------------------------------------------------------------- |
| `connect()`            | `Promise<void>`   | Resolves after the daemon sends its server information.                   |
| `close()`              | `Promise<void>`   | Closes the connection and disposes this client.                           |
| `ensureConnected()`    | `void`            | Throws unless the client is connected.                                    |
| `getConnectionState()` | `ConnectionState` | Returns `idle`, `connecting`, `connected`, `disconnected`, or `disposed`. |

Create a new client after `close()`.

## `client.agents` {#clientagents}

| Method                                 | Result                              | Behavior                                                                                                     |
| -------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `list(options?)`                       | `PaseoAgentListResult`              | Lists a page of agents. `scope`, `filter`, `sort`, `page`, and `subscribe` match the daemon directory query. |
| `create(options)`                      | `PaseoAgentHandle`                  | Creates an agent and a fresh workspace for `cwd`. Requires `config`.                                         |
| `ref(agentOrId)`                       | `PaseoAgentHandle`                  | Creates a local handle without fetching.                                                                     |
| `subscribe(handler)`                   | Unsubscribe function                | Local listener for this API instance. Requires an owned `list({ subscribe: {} })` observation.               |
| `listRecentProviderSessions(options?)` | `PaseoRecentProviderSessionsResult` | Lists sessions the providers hold on the host that can be imported.                                          |
| `import(options)`                      | `PaseoAgentHandle`                  | Imports a provider session as an agent.                                                                      |
| `subscribeAttention(listener)`         | Unsubscribe function                | Calls `listener` when an agent finishes, fails, or asks for permission.                                      |

`listRecentProviderSessions` filters by `cwd`, `providers`, `since` (ISO timestamp), `limit`, and `query`. The result has `entries`, `filteredAlreadyImportedCount`, and `providerErrors`, which names the providers that could not be asked. `query` requires host feature `importSessionSearch`.

`import` takes `providerId`, `providerHandleId`, and `cwd` from a listed entry. It imports into the workspace open for `cwd`, opening one if there is none. Pass `workspaceId` to pick another workspace whose directory is `cwd` (requires host feature `importSessionWorkspaceTarget`), or `newWorkspace: true` to create one. It also accepts `labels`. Hosts that predate `newWorkspace` ignore it and reuse the workspace open for `cwd`.

```ts
const { entries } = await client.agents.listRecentProviderSessions({ cwd, limit: 1 });
if (entries[0]) {
  const { providerId, providerHandleId } = entries[0];
  const agent = await client.agents.import({ providerId, providerHandleId, cwd });
}
```

`subscribeAttention` asks the host for attention events until you call the returned function or dispose the API. Each event has `agentId`, `reason` (`"finished"`, `"error"`, or `"permission"`), `timestamp`, and `shouldNotify`, which is `false` because this subscription does not volunteer to show the notification.

`list({ subscribe: {} })` also returns a `subscriptionId` and an owned `subscription`. Its `subscribe({ snapshot, update, error? })` callbacks receive the snapshot before scoped wire updates; `release()` ends that observation. Capable daemons assign the ID and keep observations independent. Older daemons use local IDs and their established shared delivery behavior. Plain lists create no observation. The same contract applies to workspace lists. See [Providers and events](/docs/sdk/providers-and-events).

Creation options include `config`, `cwd`, `parent`, `title`, `prompt`, `env`, `outputSchema`, `images`, `attachments`, `git`, `worktree`, `autoArchive`, `background`, and `labels`.

`parent` accepts a host-local agent ID, an `AgentAddress` (`{ serverId, agentId }`), or an agent handle. A handle's `address` keeps its host identity after disconnect. When creating through `hosts.client(serverId)`, pass the parent handle or complete address; the SDK carries parent metadata to the destination.

`background` creates a [background agent](/docs/sdk/agents-and-workspaces#run-a-helper-as-a-background-agent). A workspace the call creates is background too. With a `parent` and no value, the parent's own `background` applies. See [Agents and workspaces](/docs/sdk/agents-and-workspaces) for inclusive discovery.

`config` accepts:

| Field              | Type                      | Meaning                                                                                                                                   |
| ------------------ | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `provider`         | `string`                  | Required `provider/model` selection.                                                                                                      |
| `modeId`           | `string`                  | Provider operating or permission mode.                                                                                                    |
| `thinkingOptionId` | `string`                  | Provider reasoning level.                                                                                                                 |
| `options`          | JSON object               | Provider-native settings, strictly validated. See [Provider options](#provider-options).                                                  |
| `featureValues`    | `Record<string, unknown>` | Deprecated alias for `options`. Values for controls discovered through `providers.listControls` (or deprecated `providers.listFeatures`). |
| `systemPrompt`     | `string`                  | Additional system or developer instructions.                                                                                              |
| `mcpServers`       | MCP server map            | Session-scoped MCP servers.                                                                                                               |
| `toolPolicy`       | Tool policy               | Answers permission requests without asking. See [Tool policy](#tool-policy).                                                              |

### Tool policy {#tool-policy}

```ts
toolPolicy: {
  preapproved: [
    { kind: "mcp", server: "github", tool: "get_issue" },
    { kind: "tool", name: "Bash" },
  ],
  unmatched: "deny",
}
```

| Field         | Meaning                                                                                     |
| ------------- | ------------------------------------------------------------------------------------------- |
| `preapproved` | Requests to approve. `mcp` names a server and tool; `tool` is the provider's own tool name. |
| `unmatched`   | `"ask"` (default) waits for a person. `"deny"` refuses every other tool and question.       |
| `denyMessage` | What the agent is told when refused.                                                        |

The policy applies on top of `modeId` and `options`, for every provider. It answers only what the provider asks about: a tool the provider allows or blocks on its own never reaches the policy. Use `unmatched: "deny"` for agents nobody watches. Subagents of such an agent refuse too, without inheriting its approvals.

A `tool` name differs between providers (`Bash` in Claude Code, `shell` in OpenCode). It never matches an MCP tool.

### Agent handle {#agent-handle}

| Member                                                   | Result                                     | Behavior                                                                                                                                                                                                                       |
| -------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`                                                     | `string`                                   | Stable daemon agent ID.                                                                                                                                                                                                        |
| `address`                                                | `AgentAddress`                             | Complete `{ serverId, agentId }` identity; requires a connected host to establish it.                                                                                                                                          |
| `workspaceId`                                            | `string \| null`                           | Current workspace placement.                                                                                                                                                                                                   |
| `cwd`                                                    | `string \| null`                           | Current working directory.                                                                                                                                                                                                     |
| `status`                                                 | Agent status or `null`                     | Current lifecycle status.                                                                                                                                                                                                      |
| `capabilities`                                           | Capability flags or `null`                 | What the provider session supports.                                                                                                                                                                                            |
| `availableModes`                                         | Agent modes or `null`                      | Modes the session can switch to.                                                                                                                                                                                               |
| `pendingPermissions`                                     | Permission requests or `null`              | Requests waiting on an answer.                                                                                                                                                                                                 |
| `activeTurn`                                             | Active turn or `null`                      | The turn in flight, with `turnId` and `startedAt`.                                                                                                                                                                             |
| `lastUsage`                                              | Usage or `null`                            | Token counts, cost, and context-window use from the last turn.                                                                                                                                                                 |
| `lastError`                                              | `string \| null`                           | Last error the daemon recorded for the agent.                                                                                                                                                                                  |
| `options`                                                | `Record<string, unknown> \| null`          | Effective provider options (`config.json` defaults merged with this agent's own options).                                                                                                                                      |
| `controls`                                               | Provider controls or `null`                | How the provider wants its options drawn. Controls hold no values; read values from `options`.                                                                                                                                 |
| `metadata`                                               | `Record<string, JsonValue> \| null`        | Data plugins stored on the agent. Paseo never reads a key.                                                                                                                                                                     |
| `features`                                               | Agent features or `null`                   | Deprecated; use `controls` and `options`.                                                                                                                                                                                      |
| `runtimeInfo`                                            | Runtime info or `null`                     | Live provider, session ID, model, thinking option, and mode.                                                                                                                                                                   |
| `archivedAt`                                             | `string \| null`                           | Archive timestamp; `null` while the agent is active.                                                                                                                                                                           |
| `current()`                                              | `PaseoAgent \| null`                       | Current detailed value observed by this handle; never fetches.                                                                                                                                                                 |
| `refresh(requestId?)`                                    | `PaseoAgentRefetchResult \| null`          | Fetches the current agent and project placement.                                                                                                                                                                               |
| `reload(options?)`                                       | `Promise<PaseoAgentRefetchResult \| null>` | Reopens the provider session with current configuration, rerunning session-open hooks. Interrupts any running turn and returns the refreshed snapshot. Options: `requestId`.                                                   |
| `send(text, options?)`                                   | `Promise<void>`                            | Resolves when the daemon accepts the prompt.                                                                                                                                                                                   |
| `respondToPermission(options)`                           | `Promise<void>`                            | Answers a pending permission by `requestId` with an allow or deny `response`.                                                                                                                                                  |
| `setOptions(patch)`                                      | `Promise<void>`                            | Updates the agent's own provider options. Top-level keys replace; `null` removes a key so `config.json` or provider defaults apply again. Rejects if the provider cannot apply a key live.                                     |
| `setMetadata(patch)`                                     | `Promise<void>`                            | Sets top-level plugin metadata keys on the agent; `null` removes a key. Requires host feature `entityMetadata`.                                                                                                                |
| `run(text, options?)`                                    | `PaseoAgentRunResult`                      | Sends a prompt and waits for that turn. `timeoutMs` controls the wait; it defaults to 10 minutes.                                                                                                                              |
| `waitForFinish(timeoutMs?)`                              | `PaseoAgentRunResult`                      | Waits for the active turn, including an initial prompt. Default timeout: 10 minutes.                                                                                                                                           |
| `commands(options?)`                                     | `PaseoAgentCommandsResult`                 | Asks the live session for its slash commands and skills, including built-in ones. Options: `requestId`.                                                                                                                        |
| `subscribe(handler)`                                     | Unsubscribe function                       | Filters agent-directory updates to this ID and refreshes the handle properties.                                                                                                                                                |
| `archive()`                                              | `{ archivedAt }`                           | Soft-deletes the agent and closes its runtime.                                                                                                                                                                                 |
| `detach()`                                               | `Promise<void>`                            | Removes the parent relationship without stopping the agent.                                                                                                                                                                    |
| `backgroundWork.list(options?)`                          | `Promise<PaseoAgentBackgroundWorkItem[]>`  | Reads the agent's current background work once. Requires `features.agentBackgroundWork`. Options: `requestId`, `timeout`.                                                                                                      |
| `backgroundWork.stop(item, options?)`                    | `Promise<void>`                            | Stops a stoppable item and waits for provider confirmation. Pass the item returned by `list` or `subscribe`. Requires `features.agentBackgroundWorkStop`.                                                                      |
| `backgroundWork.subscribe(listener, options?)`           | `() => void`                               | Calls `listener` with the current list, again after each reconnect, then with the full list on every change. `onError` receives a failed list read. Requires `features.agentBackgroundWork`. Returns the unsubscribe function. |
| `queue.list(options?)`                                   | `Promise<PaseoAgentQueueState>`            | Reads the agent's queued follow-up messages. Options: `requestId`, `timeout`.                                                                                                                                                  |
| `queue.withdraw(messageId, options?)`                    | `Promise<PaseoAgentQueueWithdrawResult>`   | Removes a queued message before it runs. Options: `requestId`, `timeout`.                                                                                                                                                      |
| `queue.promote(messageId, activeTurnBehavior, options?)` | `Promise<PaseoAgentQueuePromoteResult>`    | Promotes a queued message immediately using the given `activeTurnBehavior`. Options: `requestId`, `timeout`.                                                                                                                   |
| `queue.subscribe(listener, options?)`                    | `() => void`                               | Calls `listener` with the current queue state and on every change. `onError` receives failed reads. Returns the unsubscribe function.                                                                                          |

`workspaceId` through `archivedAt` mirror the last snapshot the handle observed. A handle from `ref()` reads `null` for all of them until `refresh()`, `reload()`, `run()`, `waitForFinish()`, a timeline refetch, or `subscribe()` delivers a snapshot. Optional values in an observed snapshot also read as `null`. Call `current()` when you need the whole snapshot or need to distinguish those states.

`PaseoAgentRunResult` contains `status`, `final`, `error`, and `lastMessage`. `final` refreshes the handle when present.

`PaseoAgentCommandsResult` contains `agentId`, `commands`, and `error`. Each command has `name`, `description`, `argumentHint`, and an optional `kind` of `"command"` or `"skill"`. A provider that cannot answer reports it in `error` rather than rejecting; providers that expose no command list at all return an empty array.

### Timeline handle {#timeline-handle}

`agent.timeline.refetch(options?)` fetches a page. Options are `direction`, `cursor`, `limit`, `projection`, `wholeTurns`, and `requestId`. `wholeTurns: true` extends a `tail` or `before` page back to the start of the oldest turn it reaches, so `{ direction: "tail", limit: 1, wholeTurns: true }` returns the latest turn. It requires `features.wholeTurnTimeline`; older hosts ignore it and return a page of `limit` items.

`agent.timeline.subscribe(handler)` establishes network demand for this agent and restores it after reconnect. Its unsubscribe function releases that demand; await `unsubscribe.ready` for initial daemon acknowledgement before starting work. Delivery is live-only. Reconnect emits a local `subscription_restored` event; request missed history explicitly with `refetch()`. A live replacement invalidates the previous epoch; a live rewind removes a range of entries and keeps the epoch. See the callback shapes, paging, and failure behavior in [Providers and events](/docs/sdk/providers-and-events#follow-timeline-events).

## `client.projects` {#clientprojects}

| Method                                    | Result                    | Behavior                                                                                          |
| ----------------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------- |
| `list(options?)`                          | `PaseoProjectListResult`  | Lists every registered project, including projects with no active workspaces.                     |
| `subscribe(handler)`                      | Unsubscribe function      | Requests future project updates; unsubscribe releases demand. `list()` supplies initial state.    |
| `add(cwd, options?)`                      | `PaseoProject`            | Registers a directory on the host as a project. Returns the existing project if it is registered. |
| `rename(projectId, customName, options?)` | `{ customName }`          | Sets the project's name. `null` returns it to its own name.                                       |
| `remove(projectId, options?)`             | `{ removedWorkspaceIds }` | Removes the project and archives its workspaces.                                                  |

`remove` rejects with `ProjectRemoveBlockedError` when any workspace has archive warnings. `error.blocked` lists each such `workspaceId` with its `warnings`. Pass `force: true` to remove anyway. The call waits without a deadline unless you set `timeoutMs`.

```ts
import { ProjectRemoveBlockedError } from "@getpaseo/client";

try {
  await client.projects.remove(projectId);
} catch (error) {
  if (!(error instanceof ProjectRemoveBlockedError)) throw error;
  console.log(error.blocked);
}
```

In plugin code, match `error.name === "ProjectRemoveBlockedError"`.

See [Providers and events](/docs/sdk/providers-and-events#follow-provider-catalog-changes) for explicit event observation and cleanup.

## `client.workspaces` {#clientworkspaces}

| Method                             | Result                        | Behavior                                                                                                                 |
| ---------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `list(options?)`                   | `PaseoWorkspaceListResult`    | Lists, filters, pages, or subscribes to the workspace directory.                                                         |
| `open(cwd)`                        | `PaseoWorkspaceHandle`        | Reuses the active workspace for a directory or creates one.                                                              |
| `create(options)`                  | `PaseoWorkspaceHandle`        | Always creates a fresh directory-backed or Paseo-worktree workspace. `background: true` hides it from default discovery. |
| `ref(workspaceOrId)`               | `PaseoWorkspaceHandle`        | Creates a local handle.                                                                                                  |
| `archive(workspaceOrId, options?)` | `PaseoWorkspaceArchiveResult` | Archives without first creating a handle. See [Workspace archive](#workspace-archive).                                   |
| `subscribe(handler)`               | Unsubscribe function          | Local listener for this API instance. Requires an owned `list({ subscribe: {} })` observation.                           |
| `listArchived(options?)`           | `{ workspaces, hasMore }`     | Lists archived workspaces, latest archive first. See [Archived workspaces](#archived-workspaces).                        |
| `labels`                           | `PaseoWorkspaceLabelActions`  | The host's label catalog. See [Workspace labels](#workspace-labels).                                                     |

`create({ source, agent, background })` creates a workspace and its initial agent together. `agent` accepts agent creation options except `worktree`, `git`, `onEvent`, `idempotencyKey`, and `requestId`. Set `background` on the workspace options; `agent.background` is rejected. See the [combined creation example](/docs/sdk/agents-and-workspaces#run-work-in-a-background-workspace).

Workspace handles expose:

| Member                                   | Result                                  | Behavior                                                                                               |
| ---------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `id`                                     | `string`                                | Stable daemon workspace ID.                                                                            |
| `projectId`                              | `string \| null`                        | Project ID owning this workspace.                                                                      |
| `directory`                              | `string \| null`                        | Filesystem working directory.                                                                          |
| `name`                                   | `string \| null`                        | Display title or derived workspace name.                                                               |
| `status`                                 | Workspace status or `null`              | Current aggregate workspace status.                                                                    |
| `metadata`                               | `Record<string, JsonValue> \| null`     | Data plugins stored on the workspace. Paseo never reads a key.                                         |
| `agents.create(options)`                 | `Promise<PaseoAgentHandle>`             | Creates an agent in this workspace without repeating the workspace ID or directory.                    |
| `terminals`                              | `PaseoWorkspaceTerminalActions`         | Scoped `create(options?)` and `list(options?)` bound to this workspace ID.                             |
| `current()`                              | `PaseoWorkspace \| null`                | Last observed workspace snapshot; never fetches.                                                       |
| `refresh(options?)`                      | `Promise<PaseoWorkspace \| null>`       | Fetches the latest workspace snapshot. Options: `requestId`.                                           |
| `setTitle(title, requestId?)`            | `Promise<{ title: string \| null }>`    | Sets a custom title; pass `null` to restore the derived workspace name.                                |
| `setMetadata(patch)`                     | `Promise<void>`                         | Replaces top-level plugin metadata keys; `null` removes a key. Requires host feature `entityMetadata`. |
| `setPinned(pinned)`                      | `Promise<{ pinnedAt: string \| null }>` | Pins or unpins the workspace in the sidebar.                                                           |
| `setLabel(name, { assigned, color? })`   | `Promise<{ labels: string[] }>`         | Assigns or removes a label. `color` applies only to a name new to the catalog.                         |
| `setBaseBranch({ baseRef, requestId? })` | `Promise<{ baseRef: string \| null }>`  | Updates the base branch reference used for diffs and change requests.                                  |
| `archive(options?)`                      | `Promise<PaseoWorkspaceArchiveResult>`  | Archives this workspace. See [Workspace archive](#workspace-archive).                                  |
| `subscribe(handler)`                     | Unsubscribe function                    | Local listener filtering workspace-directory updates to this ID.                                       |
| `clearAttention(options?)`               | `Promise<void>`                         | Clears the attention state of the workspace's agents.                                                  |
| `markUnread(options?)`                   | `Promise<void>`                         | Marks the most recently updated read agent unread. Rejects when there is none.                         |
| `scripts`                                | `PaseoWorkspaceScriptsHandle`           | Scripts and services from `paseo.json`. See [Workspace scripts](#workspace-scripts).                   |
| `inspectRecovery(options?)`              | `Promise<PaseoWorkspaceRecoveryState>`  | Says whether an archived workspace can be restored.                                                    |
| `restore(options?)`                      | `Promise<void>`                         | Restores an archived workspace. Waits without a deadline unless `timeoutMs` is set.                    |

### Workspace archive {#workspace-archive}

`archive` takes `{ force?, requestId? }`. Without `force`, a warning blocks the archive: the result has `archivedAt: null`, `error` set to a one-line summary (the first warning, prefixed with the plugin name when a plugin reported it, and a count of the rest), and `warnings: PaseoArchiveWarning[]`. Nothing changes. With `force: true`, Paseo skips the checks, including plugin checks, and archives. See [Refresh and archive a handle](/docs/sdk/agents-and-workspaces#refresh-and-archive-a-handle).

`PaseoArchiveWarning` is `{ message, code?, params?, plugin? }`. `plugin` is `{ id, name }` when a plugin reported the warning.

The positional `archive(workspaceOrId, requestId)` and `handle.archive(requestId)` forms are deprecated. Pass `{ requestId }` instead.

### Archived workspaces {#archived-workspaces}

`listArchived` takes `{ limit?, query?, workspaceId?, includeBackground?, before?, signal?, requestId?, timeoutMs? }`. `limit` defaults to 50 and is at most 200. For the next page, pass the last row's `{ archivedAt, workspaceId }` as `before`.

`inspectRecovery()` returns `{ kind: "recoverable", action, ... }` or `{ kind: "unavailable", reason, message }`.

### Workspace labels {#workspace-labels}

| Method                               | Result                                       | Behavior                                                                        |
| ------------------------------------ | -------------------------------------------- | ------------------------------------------------------------------------------- |
| `list(options?)`                     | `Promise<{ labels }>`                        | Each label is `{ name, color }`.                                                |
| `update({ name, newName?, color? })` | `Promise<{ label, affectedWorkspaceCount }>` | Renames or recolors a label everywhere. Also takes `requestId` and `timeoutMs`. |
| `inspectDelete(name, options?)`      | `Promise<{ affectedWorkspaceCount }>`        | Counts the workspaces a delete would change.                                    |
| `delete(name, options?)`             | `Promise<{ affectedWorkspaceCount }>`        | Removes the label from the catalog and every workspace.                         |
| `subscribe(listener)`                | `PaseoWorkspaceLabelsSubscription`           | Delivers catalog changes. Call it, or `release()`, to stop.                     |

A subscription does not send the current catalog. Await `ready`, then call `list()`. `paseo.dispose()` also ends it.

| Event                                       | Meaning                                                            |
| ------------------------------------------- | ------------------------------------------------------------------ |
| `{ type: "upsert", label, previousName? }`  | A label was added or changed. `previousName` is set on a rename.   |
| `{ type: "remove", name }`                  | A label was deleted.                                               |
| `{ type: "subscription_restored", labels }` | Delivery resumed after a reconnect. `labels` is the whole catalog. |
| `{ type: "error", error }`                  | The subscription failed and was released.                          |

### Workspace scripts {#workspace-scripts}

`scripts.list(options?)` returns every script. `scripts.start(name, options?)` and `scripts.stop(name, options?)` return the changed `PaseoWorkspaceScript`. All three reject with the host's error.

## `client.terminals` {#clientterminals}

Terminal operations require a host that supports workspace terminals. An older host receives no terminal request; the SDK throws an update-host error.

| Method              | Result                             | Behavior                                                                           |
| ------------------- | ---------------------------------- | ---------------------------------------------------------------------------------- |
| `create(options)`   | `Promise<PaseoTerminalHandle>`     | Creates a terminal owned by the required `workspaceId`.                            |
| `list(options?)`    | `Promise<PaseoTerminalListResult>` | Returns `{ entries, requestId }`. Omit filters to list all terminals on this host. |
| `ref(terminalOrId)` | `PaseoTerminalHandle`              | Creates a local handle without fetching or attaching a terminal stream.            |

Creation options:

| Field             | Meaning                                                                                                                  |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `workspaceId`     | Required active workspace ID. Unknown and archived IDs fail.                                                             |
| `cwd`             | Optional absolute process working directory. Defaults to the workspace directory; changing it does not change ownership. |
| `name`            | Optional terminal name.                                                                                                  |
| `command`, `args` | Optional executable and argument array. Omit them to start the default shell.                                            |
| `size`            | Optional initial viewport: `{ rows, cols }`.                                                                             |
| `requestId`       | Optional request correlation ID.                                                                                         |

List options are `workspaceId`, `cwd`, and `requestId`. `workspaceId` selects ownership, including terminals started outside the workspace directory. When it is present, `cwd` does not restrict the results. Without an ID, `cwd` filters by workspace root directory. Each entry contains `id`, `workspaceId`, `cwd`, `name`, and, when one is set, `title`; `cwd` is the terminal's actual starting directory and `title` is the manual or shell-reported title.

Terminal handles expose:

| Method                          | Result                                | Behavior                                                                                         |
| ------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `current()`                     | `PaseoTerminal \| null`               | Last snapshot from creation, `ref(snapshot)`, or refresh. A handle made from an ID starts empty. |
| `refresh(options?)`             | `Promise<PaseoTerminal \| null>`      | Fetches the terminal snapshot, or `null` when it no longer exists. Accepts `requestId`.          |
| `write(data)`                   | `number`                              | Sends literal text without interpreting key names. Returns the input's UTF-16 length.            |
| `sendKeys(keys)`                | `number`                              | Expands key tokens and sends the combined input. Returns its UTF-16 length.                      |
| `capture(options?)`             | `Promise<PaseoTerminalCaptureResult>` | Returns `{ terminalId, lines, totalLines, requestId }`.                                          |
| `kill(requestId?)`              | `Promise<void>`                       | Waits for terminal teardown. Killing an already-removed terminal succeeds.                       |
| `rename(title, options?)`       | `Promise<void>`                       | Sets the title, trimmed, up to 200 characters. Accepts `requestId` and `timeoutMs`.              |
| `subscribe(listener, options?)` | `PaseoTerminalSubscription`           | Streams the screen and then live output. See [terminal streaming](#terminal-streaming).          |

`sendKeys()` recognizes `Enter`, `Tab`, `Escape`, `Space`, `BSpace`, `C-c`, `C-d`, `C-z`, `C-l`, `C-a`, and `C-e`. Other strings pass through literally. Input methods send without waiting for command execution or acknowledging that the terminal consumed the input.

Capture accepts optional `start`, `end`, `stripAnsi`, and `requestId`. Line bounds are zero-based and inclusive across scrollback and the viewport. Negative bounds count from the end; omitted bounds capture all lines. `stripAnsi` defaults to `true`. A missing terminal returns empty lines.

Use `workspace.terminals.create(options?)` and `workspace.terminals.list(options?)` to supply the workspace ID from a handle. Creation accepts the same options except `workspaceId`; listing accepts only `requestId`. Plugins get these methods through `usePaseo()` and the handler's `paseo` context.

### Terminal streaming {#terminal-streaming}

`subscribe(listener, options?)` returns a subscription. Call it, or `release()`, to stop. Await `ready` before you write input whose output you need.

```ts
const terminal = client.terminals.ref(terminalId);
let finish = () => {};
const finished = new Promise<void>((resolve) => {
  finish = resolve;
});

const stream = terminal.subscribe((event) => {
  if (event.type === "output") process.stdout.write(event.data);
  if (event.type === "replay" && event.replay.type === "data") {
    process.stdout.write(event.replay.data);
  }
  if (event.type === "exit" || event.type === "error") finish();
});

await stream.ready;
terminal.write("npm test; exit\r");
await finished;
await stream.release();
```

| Event                        | Meaning                                                                                                   |
| ---------------------------- | --------------------------------------------------------------------------------------------------------- |
| `{ type: "output", data }`   | Live PTY bytes as a `Uint8Array`.                                                                         |
| `{ type: "replay", replay }` | Current screen contents: `replay.type` is `begin`, then `data` chunks, then `end`.                        |
| `{ type: "exit", error? }`   | The stream ended. `error` means the host could not keep streaming; the terminal did not necessarily exit. |
| `{ type: "error", error }`   | The host refused the subscription or it failed. `ready` rejects when it was refused.                      |

`exit` and `error` release the subscription. A new replay can start at any time, for example after a reconnect, so clear your screen on `begin`. `begin` can carry `rows`, `cols`, and `retainedHistoryLines`.

| Option      | Meaning                                                                                                                                                    |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `restore`   | `{ mode, scrollbackLines? }`. `full-snapshot` (default) replays the screen and scrollback, `visible-snapshot` the screen and recent lines, `live` nothing. |
| `signal`    | Aborting it releases the subscription. An already-aborted signal throws.                                                                                   |
| `requestId` | Request correlation ID.                                                                                                                                    |

`subscribe` throws when the client is disconnected or the host does not support workspace terminals. `paseo.dispose()` and closing the client end every subscription.

## `client.providers` {#clientproviders}

| Method                                | Result                        | Behavior                                                                                                                                                 |
| ------------------------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `waitForReady(options?)`              | `PaseoProviderSnapshotResult` | Waits until no provider is loading. Default timeout: 60 seconds. Rejects with an update-host error when the daemon cannot correlate workspace snapshots. |
| `snapshot(options?)`                  | `PaseoProviderSnapshotResult` | Returns the current catalog immediately.                                                                                                                 |
| `refresh(options?)`                   | Acknowledgement               | Forces catalog refresh for all or selected providers.                                                                                                    |
| `listAvailable()`                     | Availability result           | Reports installed provider availability.                                                                                                                 |
| `listModels(provider, options?)`      | Models result                 | Discovers models for one provider and directory.                                                                                                         |
| `listModes(provider, options?)`       | Modes result                  | Discovers permission or operating modes.                                                                                                                 |
| `listControls(draftConfig, options?)` | `PaseoProviderControlsResult` | Returns the controls a draft agent would show and the options it would run with, resolved from `config.json` defaults and the draft's `providerOptions`. |
| `listFeatures(draftConfig, options?)` | `PaseoProviderFeaturesResult` | Deprecated; use `listControls`.                                                                                                                          |
| `diagnostic(provider)`                | Diagnostic result             | Returns human-readable setup diagnostics.                                                                                                                |
| `listUsage(options?)`                 | `PaseoProviderUsageResult`    | Deprecated; use [`usage.list`](#clientusage).                                                                                                            |
| `subscribe(handler)`                  | Unsubscribe function          | Requests future catalog updates; unsubscribe releases demand.                                                                                            |

## `client.usage` {#clientusage}

| Method           | Result        | Behavior                                                                     |
| ---------------- | ------------- | ---------------------------------------------------------------------------- |
| `list(options?)` | `{ reports }` | Reads one usage report per account, from providers and plugin usage sources. |

Options are `agentId` (the account that agent runs on), `reportIds` (not combined with `agentId`), `forceRefresh`, `onReport`, `requestId`, and `timeoutMs`. `onReport` receives each report as the host produces it. Older hosts call it for none, ignore `forceRefresh`, and return no reports for `agentId`.

```ts
const { reports } = await client.usage.list({
  onReport: (report) => console.log(report.sourceLabel, report.report.status),
});
```

## `client.config` {#clientconfig}

`config.get(requestId?)` returns the daemon's mutable configuration.

`config.patch(patch, requestId?)` validates, persists, and returns an updated configuration. Use this administrative surface for host configuration, not per-agent choices. A patch affects every client and future agent using that daemon.

## `client.hosts` {#clienthosts}

Manage hosts connected to the selected daemon. Both the managing daemon and destination must support connected hosts.

```ts
const directory = await client.hosts.list();
const registration = await client.hosts.add({
  connection: "ssh://deploy@build-box",
  label: "Build box",
  metadata: { team: "infra" },
  sourceKey: "build-box",
});
await client.hosts.update(registration.registrationId, { enabled: false });
await client.hosts.remove(registration.registrationId);
```

`list()` returns `{ self: { serverId, label }, hosts }`. Each host includes its registration and server IDs, label, authenticated source, string metadata, enabled state, connection status, safe target description, last-online/retry timestamps, and an actionable error. Credentials are never returned. A valid but unreachable connection is saved and retried. Invalid syntax fails without saving.

`update(registrationId, patch)` accepts `label`, `metadata`, `enabled`, `connection`, and `replaceIdentity`. Metadata replaces the whole map. Replacing a connection preserves the expected server ID unless `replaceIdentity: true` explicitly accepts a new destination.

`observe()` returns an owned subscription. Await `ready`, subscribe for snapshots and `hosts.changed` updates, then call `release()`. Observations restore a current snapshot after reconnect.

```ts
const remote = await client.hosts.client("srv_build_box");
try {
  const workspaces = await remote.workspaces.list();
  const providers = await remote.providers.listAvailable();
  await remote.agents.ref("agent_on_build_box").send("Continue the investigation");
} finally {
  await remote.dispose();
}
```

`client(serverId)` returns a caller-owned `PaseoApi` bound to that destination through the selected daemon. The ordinary APIs keep their signatures. Paths and IDs belong to the destination. Selecting the local server ID returns a local scope. Routing supports one hop.

Disposing one scope releases its observations without closing siblings or deleting the saved host. Origin disposal cascades. Observations recover through the ordinary client lifecycle. While connecting, new requests use the existing bounded send queue; disconnected requests fail. Connection loss clears old waiters and queued sends. Ordinary non-recoverable requests are not replayed; existing acknowledged/idempotent creation recovery retains its request identity. A submitted request whose response is lost rejects with `DaemonConnectionError` (`code: "DAEMON_CONNECTION_LOST"`), optional `outcome: "unknown"` and known `serverId`. Inspect before retrying a mutation.

Registration and host acquisition failures expose a stable `code`: `host_unknown`, `host_disabled`, `host_offline`, `permission_denied`, `unsupported_capability`, `authentication_failed`, `server_id_mismatch`, `self_host`, or `duplicate_host`. Ordinary RPC permission codes, including `access_denied`, pass through unchanged. Multiplexing is a transport; consumers use the same client/API operations and lifecycle. Discovery does not grant execution authority.

## Errors and cleanup {#errors-and-cleanup}

Connection, validation, rejection, and timeout failures reject their promise. Turn outcomes are returned through `PaseoAgentRunResult.status` because permission and provider errors are expected agent states.

Always close the client in `finally`. Closing a client removes its local listeners and network connection; it does not stop agents or archive workspaces.

## Provider options {#provider-options}

Provider options are an opaque `Record<string, unknown>` passed to the provider. The provider decides how to validate and apply it. Claude, Codex, and OpenCode use strict schemas: an unknown or misspelled key fails agent creation with a message naming the bad key. Providers without option handling ignore the record. Pi, OMP, ACP, and plugin providers interpret their own keys.

You set options in two places:

- **Provider defaults:** `config.json` → `agents.providers.<id>.options`.
- **One agent:** `config.options` in `client.agents.create()` (wire name `providerOptions`) or `agent.setOptions(patch)` on a running agent.

The daemon deep-merges the agent's options over the provider defaults at session launch or resume. Plain objects merge recursively; arrays, scalars, and `null` replace the base value. Only the agent's own options are stored. Changing `config.json` defaults takes effect on the next launch or resume.

For example, set Codex defaults once:

```json
{
  "agents": {
    "providers": {
      "codex": {
        "options": {
          "sandbox_mode": "read-only",
          "approval_policy": "never",
          "sandbox_workspace_write": { "network_access": false }
        }
      }
    }
  }
}
```

Then create one agent with `config.options: { sandbox_mode: "workspace-write" }`. It receives `workspace-write`, retains `approval_policy: "never"`, and retains `sandbox_workspace_write.network_access: false`. With no per-agent options it receives the defaults above.

Provider options are not a host boundary. They constrain the agent CLI, which runs as your user on your machine. For untrusted work, run the daemon in a container or on a separate machine. See [Security](/docs/security).

### Codex {#codex}

Confine writes to one directory, cut off network access, and stop approval prompts so the run is unattended:

```ts
import { createPaseoClient } from "@getpaseo/client";

const client = createPaseoClient({ url: "ws://127.0.0.1:6767/ws" });
await client.connect();

const agent = await client.agents.create({
  config: {
    provider: "codex/gpt-5.5",
    options: {
      approval_policy: "never",
      sandbox_mode: "workspace-write",
      sandbox_workspace_write: {
        writable_roots: ["/Users/me/dev/storefront"],
        network_access: false,
        exclude_slash_tmp: true,
      },
      web_search: "disabled",
    },
  },
  cwd: "/Users/me/dev/storefront",
  prompt: "Fix the failing checkout test.",
});

const result = await agent.waitForFinish();
console.log(result.status, result.lastMessage);

await client.close();
```

| Option                    | Values                                                                            |
| ------------------------- | --------------------------------------------------------------------------------- |
| `approval_policy`         | `untrusted`, `on-request`, `never`, or `{ granular: { … } }`                      |
| `sandbox_mode`            | `read-only`, `workspace-write`, `danger-full-access`                              |
| `sandbox_workspace_write` | `writable_roots`, `network_access`, `exclude_slash_tmp`, `exclude_tmpdir_env_var` |
| `web_search`              | `disabled`, `cached`, `indexed`, `live`                                           |
| `features`                | `multi_agent_v2`, `network_proxy` (boolean or a proxy/domain policy object)       |

`approval_policy: "never"` only removes the prompts. What the agent is allowed to touch is `sandbox_mode`. Setting `never` without a sandbox mode gives an unattended agent full access.

### Claude {#claude}

Turn on Claude's own sandbox, restrict writes to the project, deny reads of credential directories, and allow only two domains:

```ts
import { createPaseoClient } from "@getpaseo/client";

const client = createPaseoClient({ url: "ws://127.0.0.1:6767/ws" });
await client.connect();

const agent = await client.agents.create({
  config: {
    provider: "claude/claude-sonnet-5",
    options: {
      disallowedTools: ["WebFetch"],
      sandbox: {
        enabled: true,
        failIfUnavailable: true,
        allowUnsandboxedCommands: false,
        filesystem: {
          allowWrite: ["/Users/me/dev/storefront"],
          denyRead: ["/Users/me/.ssh", "/Users/me/.aws"],
        },
        network: {
          allowedDomains: ["registry.npmjs.org", "github.com"],
          strictAllowlist: true,
        },
      },
    },
  },
  cwd: "/Users/me/dev/storefront",
  prompt: "Install dependencies and run the focused test.",
});

const result = await agent.waitForFinish();
console.log(result.status, result.lastMessage);

await client.close();
```

| Option                  | Values                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------------- |
| `allowedTools`          | Tool names the agent may use without asking                                                             |
| `disallowedTools`       | Tool names the agent may never use                                                                      |
| `additionalDirectories` | Extra directories the agent may access                                                                  |
| `sandbox`               | `enabled`, `failIfUnavailable`, `allowUnsandboxedCommands`, `excludedCommands`, `filesystem`, `network` |
| `settings`              | `permissions` (`allow`/`ask`/`deny` rule lists) and a nested `sandbox`                                  |

`failIfUnavailable: true` makes agent startup fail when the sandbox cannot be established. Leave it off and Claude runs unsandboxed instead.

`sandbox.filesystem` takes `allowWrite`, `denyWrite`, `allowRead`, and `denyRead`. `sandbox.network` takes `allowedDomains`, `deniedDomains`, `strictAllowlist`, and proxy settings.

### OpenCode {#opencode}

Allow reads and edits, deny anything that reaches outside the project, and gate shell commands by pattern:

```ts
import { createPaseoClient } from "@getpaseo/client";

const client = createPaseoClient({ url: "ws://127.0.0.1:6767/ws" });
await client.connect();

const agent = await client.agents.create({
  config: {
    provider: "opencode/opencode/gpt-5.5",
    options: {
      permission: {
        read: "allow",
        edit: "allow",
        webfetch: "deny",
        external_directory: "deny",
        bash: {
          "git status": "allow",
          "git diff*": "allow",
          "git push*": "deny",
          "*": "ask",
        },
      },
    },
  },
  cwd: "/Users/me/dev/storefront",
  prompt: "Implement the requested change and show me the diff.",
});

const result = await agent.waitForFinish();
console.log(result.status, result.lastMessage);

await client.close();
```

Every permission is `ask`, `allow`, or `deny`. Tools that take a target (`read`, `edit`, `glob`, `grep`, `list`, `bash`, `task`, `external_directory`, `repo_clone`, `repo_overview`, `lsp`, `skill`) also accept a pattern map, where later keys act as the fallback. Tools without a target (`todowrite`, `question`, `webfetch`, `websearch`, `codesearch`, `doom_loop`) take a bare action.

`permission: "deny"` as a bare string applies to everything at once.

An `ask` resolves to a permission request in Paseo, and `waitForFinish()` returns `permission` while it is pending. Use `allow` and `deny` for unattended runs. See [Providers and events](/docs/sdk/providers-and-events) for reacting to a pending request.

### Modes and options {#modes-and-options}

`modeId` picks a Paseo mode from the provider's published list, which the daemon shows in the app and reports through [Providers and events](/docs/sdk/providers-and-events). `options` is the provider's own configuration. They are separate controls and you can set both:

```ts
config: {
  provider: "codex/gpt-5.5",
  modeId: "full-access",
  options: {
    approval_policy: "never",
    sandbox_mode: "read-only",
  },
}
```

Where the two overlap, `options` wins. Above, Codex runs read-only even though `full-access` would otherwise grant more.
