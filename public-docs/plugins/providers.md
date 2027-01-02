---
title: Provider plugins
description: Connect a coding agent to Paseo directly or adapt an ACP agent.
nav: Provider plugins
order: 51
category: Extend
---

# Provider plugins

Start with the [plugin quickstart](/docs/plugins) if you have not built a Paseo plugin before.

A provider plugin connects a coding agent to Paseo without adding it to Paseo core. [Publish the plugin](/docs/plugins/publishing) on npm or in a Git repository so users can
install it with `paseo plugin install`.

Choose one implementation path:

| Agent                                                             | Path                                                                         |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| It already implements ACP                                         | Register it with `runAcpProvider()` and add only narrow vendor transformers. |
| It has a TypeScript SDK, JSON-RPC API, or custom process protocol | Implement `ProviderRegistration` directly.                                   |

The examples are:

- [`provider-direct`](https://github.com/getpaseo/paseo/tree/main/plugin-examples/provider-direct): sessions, option controls, prompts, persistence, child sessions, and a provider-owned timeline renderer;
- [`provider-acp-transformer`](https://github.com/getpaseo/paseo/tree/main/plugin-examples/provider-acp-transformer): an ACP command template with a Zod-validated vendor edit transformer. Replace `example-acp --stdio` with an installed ACP agent before loading it;
- [`inline-thinking`](https://github.com/getpaseo/paseo/tree/main/plugin-examples/inline-thinking): a renderer-only plugin that does not implement a provider.

## Register a direct provider

Add a server entry:

```ts
// index.server.ts
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createProvider } from "./server/provider";

export default function contribute(server: PluginServerContext) {
  server.registerProvider(createProvider());
  return () => {};
}
```

`createProvider()` returns one `ProviderRegistration`:

```ts
import {
  negotiateProviderCapabilities,
  type ProviderRegistration,
} from "@getpaseo/plugin/server/provider";

const supported = ["prompt.message"] as const;

export function createProvider(): ProviderRegistration {
  return {
    id: "my-agent",
    label: "My agent",
    icon: "icon.svg",
    async connect(request) {
      const capabilities = negotiateProviderCapabilities(request.capabilities, supported);
      return createConnection(capabilities);
    },
  };
}
```

The connection has three operations:

- `send(input)` accepts work and returns. Results are events, not return values.
- `onEvent(listener)` publishes session state and complete timeline snapshots.
- `close()` stops every session and releases processes, subscriptions, and pending work.

Keep the native SDK, process, and stream inside the connection implementation. Convert its output
to `ProviderEvent` objects before publishing it.

For shared login, register an independent [authentication source](/docs/reference/plugins#authentication-sources)
and set the provider's optional `authentication: { sourceId, credentialType? }` linkage. Acquire
credentials in the provider backend for status, catalogs, and session creation, or omit
`credentialType` when linking to a login-only authentication source.

## Launch the provider CLI

Use `spawnProcess` and `execCommand` from `@getpaseo/plugin/server` for process transports
and CLI probes. Both handle Windows `.cmd`/`.bat` launchers and quote shell arguments.
Raw Node `spawn` and `execFile` reject those launchers on Windows.

The daemon supplies `request.launch` with the resolved command, argument prefix, and complete
environment. Pass that environment explicitly; the helpers do not apply daemon environment policy.
Keep the process lifecycle and protocol deadlines inside your provider. End stdin for graceful
shutdown; use `terminateProcess(child)` for a forced stop. It kills the process tree on Windows,
including the CLI behind a command-script launcher. Bound your final wait for closed streams.

```ts
import { spawnProcess, execCommand } from "@getpaseo/plugin/server";

const child = spawnProcess(launch.command, [...launch.args, "serve"], {
  env: launch.env,
  cwd,
  stdio: "pipe",
});
const { stdout } = await execCommand(launch.command, [...launch.args, "--version"], {
  env: launch.env,
  timeout: 5000,
});
```

### Run sessions behind a launch wrap

A [launch wrap](/docs/reference/plugins#launch-wraps) from `agent.open.before` reaches your provider as
`session.open`'s `config.wrap`. To support it:

1. Set `launchWrap: true` on the registration. Paseo publishes `launchWrap: true` in the provider
   snapshot, so plugins can choose your provider before it connects.
2. Add `session.launch_wrap` to the connection's supported capabilities. Paseo sends `config.wrap`
   only to a connection that negotiated it, and fails a wrapped open on any other connection.
3. Start the session's process with the `wrap` option. `spawnProcess` then starts
   `[...wrap, command, ...args]` and handles Windows launchers for the wrap's executable:

```ts
const child = spawnProcess(launch.command, [...launch.args, "serve"], {
  wrap: input.config.wrap,
  env: launch.env,
  cwd: input.config.cwd,
  stdio: "pipe",
});
```

Start every process that does the session's work behind the wrap. If one process serves several
sessions, start a separate one for a wrapped session. `runAcpProvider({ command })` does all of this
for an ACP agent.

## Return models, modes, and thinking options

Paseo requests the catalog before creating a session. Return the choices needed by the agent form:

```ts
if (input.type === "catalog") {
  emit({
    type: "catalog",
    requestId: input.requestId,
    catalog: {
      models: [
        { id: "agent-large", label: "Agent Large" },
        { id: "agent-small", label: "Agent Small" },
      ],
      modes: [
        { id: "build", label: "Build" },
        { id: "plan", label: "Plan" },
      ],
      thinkingOptions: [
        { id: "standard", label: "Standard" },
        { id: "extended", label: "Extended" },
      ],
      defaultModel: "agent-large",
      defaultMode: "build",
      defaultThinkingOption: "standard",
    },
  });
}
```

Return an empty array for a category the agent does not expose. The selected `model`, `mode`, and
`thinkingOption` arrive in the session configuration.

Each `ProviderMode` also accepts optional `permissionTier` (`"planning" | "safe" | "moderate" | "dangerous"`)
for MCP mode-ceiling checks and `isUnattended` (`boolean`) for modes that execute tools without
prompting. Set both fields explicitly whenever a mode uses a custom hex `colorTier` or when its
display color differs from its security rank or unattended warning state. When either field is
omitted, Paseo falls back to `colorTier` for compatibility with older plugins and daemons (a named
tier for ceiling rank, or `"dangerous"` for the compact mode picker warning); omitting
`permissionTier` on a hex-colored mode leaves it unclassified.

The catalog describes choices available before a session exists. Session-specific controls come
later through `session.config`.

### Stop a request Paseo cancels

Paseo gives each catalog refresh a deadline. When it stops waiting for a request, it sends
`request.cancel` with that request's `requestId`. Stop the work and release what it started, such
as a process you spawned to read the catalog. Paseo ignores any event you emit for that request
afterward. Sessions on the same connection keep running.

Add `request.cancel` to your supported capabilities. Paseo sends the input only to a connection
that offers it:

```ts
const pending = new Map<string, AbortController>();

if (input.type === "catalog") {
  const controller = new AbortController();
  pending.set(input.requestId, controller);
  void readCatalog({ signal: controller.signal })
    .then(
      (catalog) => {
        if (!controller.signal.aborted)
          emit({ type: "catalog", requestId: input.requestId, catalog });
      },
      (error) => {
        if (!controller.signal.aborted)
          emit({
            type: "request.failed",
            requestId: input.requestId,
            error: { message: String(error) },
          });
      },
    )
    .finally(() => pending.delete(input.requestId));
}
if (input.type === "request.cancel") {
  pending.get(input.requestId)?.abort();
}
```

A cancel can arrive after the request finished. Ignore a `requestId` you no longer track.
`runAcpProvider` offers the capability and stops the catalog probe's process.

## Open a session

`session.open` contains the complete launch configuration: working directory, environment, system
prompt, MCP servers, tool policy, model, mode, `providerOptions`, and persistence
preference.

`config.toolPolicy` lists MCP tools to approve without prompting. Paseo sends it only to a
connection that supports `permission.tool_policy`. Add that capability if your agent blocks tools
without asking. Otherwise leave it out: Paseo answers your permission requests from the policy
itself. Set `mcp` on a permission request for an MCP tool so the policy can match it.

For persisted host-scoped plugin settings, use the handle returned by `server.registerSettings()`.
Read it in catalog and session callbacks, and subscribe when the provider keeps in-memory
configuration. See [settings](/docs/reference/plugins#persisted-values) for the `read()` and `subscribe()`
contract.

Create the native session with the selected catalog values, then publish its effective state:

```ts
const nativeSession = await sdk.createSession({
  cwd: input.config.cwd,
  model: input.config.model,
  mode: input.config.mode,
  thinking: input.config.thinkingOption,
  systemPrompt: input.config.systemPrompt,
  env: input.config.env,
  mcpServers: input.config.mcpServers,
});

emit({
  type: "session.opened",
  requestId: input.requestId,
  sessionId: input.sessionId,
  capabilities: ["prompt.message"],
  restoration: "core",
  cwd: input.config.cwd,
});
emit({
  type: "session.config",
  sessionId: input.sessionId,
  config: {
    model: nativeSession.model,
    mode: nativeSession.mode,
    thinkingOption: nativeSession.thinking,
    models,
    modes,
    thinkingOptions,
    controls: [],
    providerOptions: {},
  },
});
emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
```

`session.config` contains the committed values. Publish what the native agent selected after
normalization, not a copy of the request.

## Complete the first prompt

Start with message prompts. Advertise `prompt.message`, pass the content to the native agent, and
publish the resulting lifecycle:

```ts
const turnId = crypto.randomUUID();

emit({
  type: "timeline.item",
  sessionId,
  item: {
    type: "user_message",
    id: `user:${turnId}`,
    text,
    clientMessageId: prompt.clientMessageId,
  },
});
emit({
  type: "session.prompt_result",
  sessionId,
  clientMessageId: prompt.clientMessageId,
  result: { type: "turn", turnId },
});
emit({ type: "session.turn", sessionId, turnId, state: "started" });

// Publish complete snapshots as native output changes.
emit({
  type: "timeline.item",
  sessionId,
  item: { type: "assistant_message", id: `assistant:${turnId}`, text: completeText },
});

emit({ type: "session.turn", sessionId, turnId, state: "completed" });
```

Publish exactly one `session.prompt_result` for each `clientMessageId`. Copy `clientMessageId` onto
the user timeline item so Paseo replaces its optimistic message. Every started turn needs one
terminal `completed`, `failed`, or `canceled` event.

At this point the provider is usable: users can select a model, open a session, send a message, and
see the response.

## Add composer controls for provider options

`providerOptions` is the provider's own configuration: one record of JSON values that Paseo
stores per agent and hands to `session.open`. It includes the defaults a user set in `config.json`
for your provider. Validate every key you read.

Add `controls` only when users should see and change some of those options in the composer. A
control draws one top-level key of `providerOptions` as a toggle or a select. It holds no value:
Paseo reads the value from `providerOptions`. Publish the controls and the values you run with in
`session.config`:

```ts
emit({
  type: "session.config",
  sessionId,
  config: {
    model: "agent-large",
    models: [{ id: "agent-large", label: "Agent Large" }],
    modes: [],
    thinkingOptions: [],
    controls: [
      { type: "toggle", key: "fast", label: "Fast mode", icon: "Zap", defaultValue: false },
      {
        type: "select",
        key: "approval",
        label: "Approvals",
        icon: "Shield",
        defaultValue: "ask",
        choices: [
          { value: "ask", label: "Ask" },
          { value: "auto", label: "Auto accept" },
        ],
      },
    ],
    providerOptions: { fast: nativeSession.fast, approval: nativeSession.approval },
  },
});
```

`icon` is a Lucide icon name. `defaultValue` is what a control shows for a key that has no value.
Paseo stores every value you report when a session opens or a change is applied, including values
at the default and values nobody set. The same controls appear in the New workspace screen, in draft
tabs, and on running agents. Offer a control only for a key you can change on a running session.
The provider may change its controls at runtime, including after a model change.

A change arrives as `session.configure` with `changes.providerOptions` holding only the keys
that changed, whether or not they have a control. Apply every key and publish the committed
`session.config` before `request.completed`. Fail the request with `request.failed` and leave
every key as it was when you cannot apply one, for example a key you read only when a session
opens. A
value of `null` returns that key to the provider's default. Publish what the session ended up
with, not a copy of the request: Paseo stores your published values so the stored options match
what runs.

If the provider changes an option on its own, for example a model switch turns Fast off, publish
a new `session.config` with the new values. Paseo stores them and does not set the old ones
back.

Not every option needs a control. A provider-specific token budget, for example, belongs in
`providerOptions` and is not a dedicated prompt field. It is delivered in `session.open`, a caller
can change it on a running agent, and your `session.configure` handler decides whether it can
apply it live. Report it in `providerOptions` so Paseo stores what runs.

## Add persistence and replay

Advertise `session.persistence` when a native session can be reopened. Open a new native session
when `session.open.persistence` is absent. Resume the identified native session when it is present.
Return an opaque persistence value in `session.opened` or `session.persistence`; Paseo stores it
without inspecting it.

When `history` is `"replay"`, publish the native session's existing `timeline.item` snapshots before
`session.ready`. Use `history: "skip"` to open without replaying old rows.

Paseo refreshes an agent by closing its current provider session and opening it again with current
configuration and persistence. Re-read credentials, environment, global configuration, and MCP
servers during `session.open`. There is no separate reload operation.

Conversation and combined rewind require a core-restored session with persistence. After a
successful rewind, Paseo closes the session and reopens its latest persistence value with
`history: "replay"`. Publish the retained native branch before `session.ready`, including its
children. File-only rewind keeps the current session and conversation history.

Use `restoration: "core"` when Paseo can reopen a session from persistence. A provider-owned child
uses `restoration: "parent"`; emit it as another `session.opened` event with `parentSessionId` and
recreate it while restoring the parent.

Advertise `session.subsession.lifecycle` alongside `session.subsession` when your provider updates
child sessions directly or shares one connection across multiple roots:

- `session.opened` accepts optional `subagentId` (a stable per-parent ID when live routing uses a
  root-scoped `sessionId`), `status` (`"running" | "completed" | "failed" | "canceled"`, default
  `"running"`), and `subtitle` (`string | null`, for example `"State unknown"`).
- `session.updated` patches an open child's `title`, `description`, `cwd`, `toolCallId`,
  `subtitle`, or `status` without reopening it. Omit any field to keep its stored value. Pass
  `null` to clear `title`, `description`, `cwd`, `toolCallId`, or `subtitle`; `status` accepts only
  a `ProviderSubsessionStatus` value (`"running" | "completed" | "failed" | "canceled"`).
- Emit replayed child history before `session.ready`, and emit live child updates after
  `session.ready` so Paseo does not treat live updates as replayed history.

## Add commands and steering

All user input arrives through `session.prompt`:

- `input.type: "message"` carries text, images, and attachments;
- `input.type: "command"` carries a selected command and its arguments;
- `delivery: "steer"` asks you to add input to the active turn;
- `delivery: "auto"` lets you start a turn or complete a command without one.

Publish `session.commands` to add structured commands to the composer. A command can start a normal
turn or finish as a side effect with a `completed` prompt result.

Advertise only capabilities you implement. If steering is unsupported, omit `prompt.steer`; Paseo
can replace the active turn instead.

## Permit idle runtime cleanup

Paseo can release an idle resumable session after one hour when its daemon baseline allows cleanup.
Add a provider-owned veto by advertising `session.can_stop_runtime` on the connection and the
session's `session.opened` capabilities. Without this capability, the same baseline and one-hour
idle period apply, and the plugin receives no safety request.

Handle the safety query in your existing `send(input)` handler. It addresses the provider's own
session ID, including when one connection serves several sessions:

```ts
case "session.can_stop_runtime": {
  try {
    const session = sessions.get(input.sessionId);
    if (!session) throw new Error("Session not found");
    emit({
      type: "session.can_stop_runtime",
      requestId: input.requestId,
      sessionId: input.sessionId,
      canStop: await session.canStopRuntime(),
    });
  } catch (error) {
    emit({
      type: "request.failed",
      requestId: input.requestId,
      error: { message: error instanceof Error ? error.message : String(error) },
    });
  }
  return;
}
```

`canStopRuntime(): Promise<boolean>` belongs to your provider's session implementation. Return
`true` only when releasing the runtime loses no background shells, monitors, native children,
queued completion reports, or pending autonomous replies. This query must not stop or mutate the
session. Return `false` while work remains. A rejected query, invalid response, or timeout also
keeps the runtime alive. Never respond with `request.completed` for this query.

Paseo always checks foreground work, permissions, queued deliveries, lifecycle operations,
working managed/native descendants, and outstanding local or remote finish subscriptions for the
caller. Subscription protection lasts through registration, recovery and notification dispatch
acknowledgment. A positive provider response never overrides these blockers. Paseo rechecks
activity before the existing `session.close` operation. After protected work finishes, a fresh
one-hour idle period starts. The saved provider persistence must resume the same conversation.
The host setting `agents.idleRuntimeCleanup: false` disables collection for every provider.

## Publish timeline items

Publish complete snapshots through `timeline.item`. Reuse an item `id` when updating streamed text,
a running tool, or a todo list. Paseo derives the live delta and keeps the normal timeline.

Built-in item types cover user and assistant messages, reasoning, tools, todos, errors,
notifications, and compaction. Use a plugin item when your provider has a presentation that those
types cannot express:

```ts
emit({
  type: "timeline.item",
  sessionId,
  item: {
    type: "plugin",
    id: "review-42",
    pluginId: "my-provider-plugin",
    kind: "review-verdict",
    version: 1,
    data: { verdict: "ship", summary: "All checks passed" },
  },
});
```

Register the renderer independently in `index.client.tsx`:

```tsx
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { z } from "zod";
import { ReviewVerdict } from "./client/review-verdict";

const reviewVerdictSchema = z.object({
  verdict: z.enum(["ship", "hold"]),
  summary: z.string(),
});

export default function contribute(client: PluginClientContext) {
  client.addTimelineRenderer({
    kind: "review-verdict",
    version: 1,
    schema: reviewVerdictSchema,
    Component: ReviewVerdict,
  });
  return () => {};
}
```

The same renderer can display items emitted by a provider, a client timeline transformer, or a
daemon timeline append. A renderer does not require a provider implementation.

### Attach image previews to tool calls

When a tool produces or captures an image, save raw raster bytes once through
`request.attachments?.saveImage({ data, mimeType })` and attach the returned host path on the
`tool_call` item's `images` array (`ToolCallImage`):

```ts
const saved = await request.attachments?.saveImage({
  data: pngBytes, // Uint8Array, never base64
  mimeType: "image/png",
});

emit({
  type: "timeline.item",
  sessionId,
  item: {
    type: "tool_call",
    id: callId,
    callId,
    name: "screenshot",
    status: "completed",
    error: null,
    detail: { type: "unknown", input: { target: "page" }, output: null },
    images: saved
      ? [{ source: saved.path, mimeType: saved.mimeType, alt: "Page screenshot" }]
      : undefined,
  },
});
```

- `data` is a raw `Uint8Array` sent over binary worker IPC (no base64 encoding on timeline events).
- Paseo deduplicates identical image bytes by SHA-256 and stores files privately under
  `<PASEO_HOME>/paseo-attachments/` (`128 MiB` max per image).
- Supported raster types are PNG, JPEG, GIF, WebP, BMP, TIFF, AVIF, HEIC, HEIF, and ICO.
  SVG (`image/svg+xml` / `.svg`) and unsafe URL schemes (`http://`, `data:`, `blob:`,
  `javascript:`) are rejected.
- You can also reference an existing host file path or `https://` URL directly in
  `ToolCallImage.source` without calling `saveImage()`.
- Providers built with `runAcpProvider()` extract ACP `ImageContent` and raster
  `BlobResourceContents` blocks automatically using `request.attachments`.

## Report metrics

Report what your provider measured as `label` and `value` pairs. Paseo shows each value as given,
so format it for reading: `12.4s`, not `12431`. You choose which metrics make sense for your agent.

Add `metrics` to the `completed` turn event. Paseo shows them from the footer of that turn:

```ts
emit({
  type: "session.turn",
  sessionId,
  turnId,
  state: "completed",
  metrics: [
    { label: "Model", value: "example-1" },
    { label: "Elapsed", value: "12.4s" },
    { label: "Tokens", value: "18.9K ↑ · 2.3K ↓" },
    { label: "Cache", value: "82%", tone: "ok" },
  ],
});
```

Publish `session.metrics` for totals that cover the whole session. Paseo shows them in the context
window details. Each event replaces the previous list, and an empty list clears it. Add
`session.metrics` to your supported capabilities and publish the event only when it was negotiated:

```ts
if (capabilities.includes("session.metrics")) {
  emit({
    type: "session.metrics",
    sessionId,
    metrics: [
      { label: "Turns", value: "7" },
      { label: "Cost", value: "$0.42" },
    ],
  });
}
```

A Paseo from before session metrics does not offer the capability and closes a connection that
sends the event. It ignores `metrics` on a turn, so turn metrics need no check.

Set `tone` to `"ok"`, `"warning"`, or `"danger"` to color a value. When a completed turn has no
`Model` metric, Paseo adds the session's model.

When `history` is `"replay"`, publish each old turn's `completed` event after that turn's items.
Paseo puts the metrics back on the turn's footer.

## Report installation and updates

Add `installation` to your registration and the provider's settings show an **Installation**
section. Users see whether your CLI is installed and which version, whether an update is
available, and an **Update** button that runs your updater and shows its output. Every member is
optional, so declare only what your CLI supports:

| Member            | Users see                                                               | Declare it when                                        |
| ----------------- | ----------------------------------------------------------------------- | ------------------------------------------------------ |
| `installUrl`      | **Install instructions**, and **Install** while not installed           | Users install a CLI                                    |
| `updateUrl`       | **Update instructions** while installed, when you declare no `update`   | Your docs say how to update                            |
| `inspect`         | **Version**, or **Not installed**                                       | The CLI reports its version                            |
| `checkForUpdates` | **Up to date**, **Update available**, or **Couldn't check for updates** | You can ask the release source your CLI's updater uses |
| `update`          | **Update** while installed, then the updater's output                   | The CLI updates itself with a command                  |

This `example-agent` prints its version, asks `self-update --check --json` for the release its
updater installs, and updates with `self-update`:

```ts
import { execCommand, spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type {
  ProviderInstallation,
  ProviderInstallationLaunch,
} from "@getpaseo/plugin/server/provider";

async function run(launch: ProviderInstallationLaunch, args: string[], signal: AbortSignal) {
  const { stdout } = await execCommand(launch.command, [...launch.args, ...args], {
    env: launch.env,
    timeout: 20_000,
    signal,
  });
  return stdout.trim();
}

export const installation: ProviderInstallation = {
  installUrl: "https://example.com/docs/install",
  updateUrl: "https://example.com/docs/update",

  async inspect({ launch, signal }) {
    if (!launch?.resolved) return { status: "not_installed" };
    // `example-agent --version` prints `1.4.2`.
    return { status: "installed", version: await run(launch, ["--version"], signal) };
  },

  async checkForUpdates({ launch, installedVersion, signal }) {
    if (!launch) return { status: "unknown" };
    // Prints `{"latest":"1.5.0"}`; `self-update` installs any release that differs.
    const { latest } = JSON.parse(
      await run(launch, ["self-update", "--check", "--json"], signal),
    ) as { latest: string };
    return latest === installedVersion
      ? { status: "current" }
      : { status: "available", versions: [latest] };
  },

  async update({ launch, signal, report }) {
    if (!launch?.resolved) return { status: "failed", message: "example-agent is not installed" };
    const child = spawnProcess(launch.command, [...launch.args, "self-update"], {
      env: launch.env,
      stdio: "pipe",
    });
    child.stdin.end();
    child.stdout.on("data", (chunk: Buffer) => report({ type: "stdout", text: chunk.toString() }));
    child.stderr.on("data", (chunk: Buffer) => report({ type: "stderr", text: chunk.toString() }));
    const stop = () => void terminateProcess(child);
    signal.addEventListener("abort", stop, { once: true });
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    }).finally(() => signal.removeEventListener("abort", stop));
    if (code !== 0) return { status: "failed", message: `self-update exited with code ${code}` };
    return { status: "succeeded", message: "New sessions use the new version." };
  },
};
```

Add it to the registration next to `command`:

```ts
export function createProvider(): ProviderRegistration {
  return {
    id: "example-agent",
    label: "Example Agent",
    command: ["example-agent"],
    installation,
    async connect(request) {
      // ...
    },
  };
}
```

Each callback receives the launch a session would use. When `launch.resolved` is `false`, Paseo did
not find the executable and `command` is the configured name, so report `not_installed` without
running it. `launch` is absent when the registration declares no `command`. `checkForUpdates` runs
only after `inspect` reports the CLI installed, and receives the `version` it reported as
`installedVersion`, so compare that instead of reading the version again. For an ACP provider,
spread `runAcpProvider()` into the registration and add `installation` beside it. Run version and
update probes with the launch's arguments before your session subcommand, such as `hoplite
--version` for a provider that runs `hoplite acp`.

Paseo treats versions as text. It shows `version` and `versions` as written and never parses
them, so your check decides what counts as newer. Ask the source your CLI's own updater asks, and
leave `checkForUpdates` out when you cannot. A check that returns `unknown`, throws, or misses its
deadline shows **Couldn't check for updates** with your message and never shows **Up to date**.

`update` runs only when a user selects **Update**, and Paseo runs one update per provider at a
time. Pass the updater's output to `report` unchanged; Paseo keeps the last 65,536 characters. Paseo adds no
verification of its own, so the update does what your command does in a terminal. Return
`succeeded` with a message that says when the new version takes effect, or `failed` with the reason.
A failed update shows until the user refreshes the provider. Without `update`, **Update instructions** opens `updateUrl` instead.

**Update** and **Update instructions** appear whenever `inspect` reports the CLI installed. The
check only says what it knows beside them, so declare `update` even when you cannot check.

Paseo calls `inspect` when the settings open and keeps the answer for 30 seconds. It keeps a
`current` or `available` answer from `checkForUpdates` for an hour while `inspect` reports the same
version, so a CLI updated outside Paseo is checked again once the inspection expires. `inspect` must answer within 20 seconds and `checkForUpdates` within 25.
`update` has no deadline. `signal` aborts when Paseo stops waiting or the daemon stops.
See the [`installation` reference](/docs/reference/plugins#provider-installation) for every field.

## Help users fix problems

A user who gets a wrong result opens the provider's settings before they ask for help. Give that
page what they need: declare `docsUrl`, and return the facts that explain a wrong result from
`status`.

```ts
export function createProvider(): ProviderRegistration {
  return {
    id: "example-agent",
    label: "Example Agent",
    command: ["example-agent"],
    docsUrl: "https://example.com/docs/paseo#troubleshooting",
    async status({ launch }) {
      if (!launch) return { available: false, diagnostic: "example-agent has no command" };
      return { available: true, diagnostic: `Profile: ${launch.env.EXAMPLE_PROFILE ?? "default"}` };
    },
    async connect(request) {
      // ...
    },
  };
}
```

**Docs** opens `docsUrl`. **Diagnostic report** shows the command, the path of the executable and
the version that Paseo found, then your `Profile` row. Report what the CLI reads from its
environment, such as the account, the profile, or the configuration file in use. Those differ
between the daemon and the user's terminal, and the user cannot see them from the app.
See the [troubleshooting reference](/docs/reference/plugins#provider-troubleshooting) for the rows
that Paseo writes and for the rules of `status`.

## Adapt an ACP agent

Use the ACP shim when the agent already speaks ACP:

```ts
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { runAcpProvider } from "@getpaseo/plugin/server/acp";

export default function contribute(server: PluginServerContext) {
  server.registerProvider(
    runAcpProvider({
      id: "vendor-agent",
      label: "Vendor agent",
      icon: "icon.svg",
      command: ["vendor-agent", "acp"],
    }),
  );
  return () => {};
}
```

The shim owns the ACP process, capability mapping, session lifecycle, prompts, permissions, and
timeline conversion. Do not copy that machinery into the plugin.

Use `transformers` for vendor differences ACP cannot describe. The
[goose model transformer](https://github.com/getpaseo/paseo/blob/main/plugins/goose-provider/server/models.ts)
uses `context.request` to read the agent's model inventory and `config` to prefix session model IDs
with the active provider. See the [ACP adapter reference](/docs/reference/plugins#providers).

Validate vendor payloads with
Zod and leave malformed or unrelated values unchanged:

```ts
import type { AcpTransformer } from "@getpaseo/plugin/server/acp";
import { z } from "zod";

const editSchema = z.object({
  path: z.string(),
  before: z.string(),
  after: z.string(),
});

export const vendorEdits: AcpTransformer = {
  toolCall(toolCall) {
    if (toolCall.name !== "vendor_file_edit") return toolCall;
    const input = editSchema.safeParse(toolCall.input);
    if (!input.success) return toolCall;
    return {
      ...toolCall,
      kind: "edit",
      input: {
        filePath: input.data.path,
        oldString: input.data.before,
        newString: input.data.after,
      },
    };
  },
};
```

Paseo builds a standard tool card from each call's ACP `kind`: Shell for `execute`, Read for `read`,
Edit for `edit` and `delete`, Search for `search`, and Fetch for `fetch`. The card reads the call's
`input` (ACP `rawInput`), `output` (`rawOutput`), `content`, and `locations`. A call of another kind
shows its raw input and output, or its text content when the agent sends neither.

Set `detail` on the returned tool call to replace the standard card. For example, an agent can
report a new file as an ACP edit, while the plugin returns a `write` detail with the file path and
contents. Return `{ type: "unknown", input, output }` to show the raw values.

`toolCall` runs on every update of a call, with the updates merged so far. An update that sends
`content` replaces the earlier content, as ACP defines. When an agent sends a value only in an
early update, read it from `context.previous`, the call as Paseo last presented it. The
[Hermes terminal transformer](https://github.com/getpaseo/paseo/blob/main/plugins/hermes-provider/server/terminal-command.ts)
keeps the command from Hermes's first update this way.

Use `toolCallTimeline` when an agent represents a non-tool timeline concept, such as a task
checklist, as an ACP tool call. It runs after all `toolCall` rewrites, and the first transformer
that returns a non-`undefined` result wins (including `{ items: [] }`). Return `{ items }` with
canonical `ProviderTimelineItem` entries to replace the tool row, `{ items: [] }` to suppress an
intermediate update without emitting anything, or `undefined` to keep the standard tool card. The
[Antigravity tool transformer](https://github.com/getpaseo/paseo/blob/main/plugins/antigravity-provider/server/tool-calls.ts)
maps `update_steps` calls into `todo` items this way.

### Handle agent extensions

An agent can ask questions, steer, and report usage through methods ACP does not define.
Transformers handle them. `context.request(method, params)` sends an extension request to the agent.

```ts
import type { AcpTransformer } from "@getpaseo/plugin/server/acp";
import { z } from "zod";

const question = z.object({ text: z.string() });

export const vendorExtensions: AcpTransformer = {
  async request({ method, params }, context) {
    if (method !== "_vendor/confirm") return { handled: false };
    const { text } = question.parse(params);
    const answer = await context.promptPermission({
      name: "vendor_confirm",
      kind: "question",
      title: text,
    });
    return { handled: true, result: { approved: answer.behavior === "allow" } };
  },
  async steer(prompt, context) {
    if (prompt.input.type !== "message") return "pass";
    const text = prompt.input.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
    await context.request("_vendor/steer", {
      sessionId: context.nativeSessionId,
      text: text.join("\n"),
    });
    return "steered";
  },
};
```

- `request` answers a request from the agent. The first transformer that returns `handled: true`
  wins, and the agent gets "method not found" when none does. `promptPermission` resolves
  `{ behavior: "deny" }` when the turn stops, the session closes, or the agent disconnects.
  `promptFormElicitation({ message, requestedSchema, title? })` shows an MCP form schema on the
  question card. It resolves `{ action: "accept", content }` with validated answers,
  `{ action: "decline" }` when the user denies, the schema is unsupported, or no turn was running as
  the request arrived, and `{ action: "cancel" }` when the turn ends or is stopped, the session
  closes, or the agent disconnects or withdraws the request. `context.nativeSessionId` is the agent's own id for the session,
  absent until the agent has opened it. Compare it with the session id in a request before you ask
  the user, so that another session's request is not shown in this one.
- `steer` delivers a follow-up into the running turn. Return `"steered"` once the agent has
  accepted it. Implementing the hook advertises `prompt.steer`.
- `notification` can return `usage` and `metrics` updates as well as commands, config, timeline
  items, and notices.
- `notification` can also return `session_state` when the agent works without a prompt, such as when
  a finished background process wakes it. See [Report work the agent starts](#report-work-the-agent-starts).
- `error` rewrites every failure before Paseo shows it. When the agent answered with a JSON-RPC
  error, `context.code` and `context.data` carry its code and data. Both are absent for other
  failures, such as the agent process exiting.
- A notification whose `sessionId` names another native session never enters the root session's
  timeline. When ACP v1 subagents are active, Paseo routes known child sessions into their own
  subsession timelines. Any other foreign-session notification is delivered only to a session
  observer's `onNotification`.

Set `acpOptions.clientCapabilities.meta` to advertise extensions on `initialize`. Set
`acpOptions.clientCapabilities.subagents` to control whether live sessions advertise ACP v1
subagent support: by default Paseo advertises `subagents: {}` when the host negotiates
`session.subsession.lifecycle` and no transformer registers `createSessionObserver`. Pass `true`
to opt in alongside an observer, or `false` to disable ACP v1 subagent advertisement. For an agent
that requires `authenticate`, set `acpOptions.selectAuthMethod`. Paseo asks it after `initialize`
and again when the agent refuses a session with `auth_required`, then retries that request once.

### Report work the agent starts

ACP has no message for a turn that no prompt asked for. When your agent announces one through its own
notifications, return `session_state` updates so that Paseo shows it as running and the user can
stop it, steer it, and answer its questions:

```ts
import type { AcpTransformer } from "@getpaseo/plugin/server/acp";
import { z } from "zod";

const work = z.object({
  phase: z.enum(["started", "finished", "cancelled"]),
  backgroundProcesses: z.number(),
});

export const vendorWakes: AcpTransformer = {
  notification({ method, params }) {
    if (method !== "_vendor/work") return null;
    const { phase, backgroundProcesses } = work.parse(params);
    const backgroundActive = backgroundProcesses > 0;
    if (phase === "started") return { type: "session_state", state: "running", backgroundActive };
    return {
      type: "session_state",
      state: "idle",
      stopReason: phase === "cancelled" ? "cancelled" : "end_turn",
      backgroundActive,
    };
  },
};
```

- `state: "running"` opens a turn, and `state: "idle"` ends it. Repeating a state changes nothing.
- On `idle`, `stopReason` says how the turn ended: `"end_turn"` (the default), `"cancelled"`, or
  `"error"`. With `"error"` you can add `error` to give the reason. `turnEnd` does not run for these
  turns.
- A turn the user's prompt opened ends only with the response to that prompt, so you can report every
  state the agent sends.
- `backgroundActive: true` tells Paseo not to stop an idle agent process, because work is still
  running in it. It lasts until you send `false`. Leave it out to keep the last value.
- Paseo applies these updates in the order the agent sent them, along with its messages and tool calls.
  It ignores them while a loaded session replays its history.

The [Grok transformer](https://github.com/getpaseo/paseo/blob/main/plugins/grok-provider/server/session-state.ts)
reports background shells and the turns they wake this way.

### Shape sessions and replies

Use `sessionOpen` when an ACP agent needs extension metadata on `session/new` or `session/load`.
The hook receives the system prompt and the agent capabilities' `_meta` from `initialize`.
Return `metadata` to add fields to the session request's `_meta`.
If your plugin previously saved a different persistence format, return its native `sessionId`.
Paseo gives its own saved session ID precedence and writes the ACP persistence format after opening.

Use `turnEnd` when an agent reports a failure as ordinary reply text and still returns a successful
stop reason. It receives the ACP `stopReason`, the prompt result's `_meta` as `resultMeta`, and
`lastAssistantMessage`, the text of the assistant message that ended the reply. `lastAssistantMessage` is absent when a tool call, tool call update,
thought, or plan came after the last message.

```ts
import type { AcpTransformer } from "@getpaseo/plugin/server/acp";

export const vendorFailures: AcpTransformer = {
  turnEnd({ stopReason, lastAssistantMessage }) {
    if (stopReason !== "end_turn") return null;
    const match = /^vendor fatal: (.+)$/.exec(lastAssistantMessage ?? "");
    return match ? { state: "failed", error: { message: match[1] } } : null;
  },
};
```

Return `{ state: "failed", error }` to fail the turn instead of completing it. `error` takes
`message`, and optionally `code` and `diagnostic`. Paseo calls `turnEnd` for every reply except one the
user stopped, including replies the agent cancels itself and replies to follow-up prompts, so it can run more than once in a turn. When a
follow-up fails while later ones are still queued, Paseo shows the failure as a notice, sends the
queued prompts, and lets the last reply decide the turn. The
[Antigravity transformer](https://github.com/getpaseo/paseo/blob/main/plugins/antigravity-provider/server/provider.ts)
uses this for executor errors.

A `configure` transformer can inspect the agent's current choices with `catalog()` and pass a
translated change to `apply(change)`. Applying a change this way uses the shared ACP configuration
mapping and skips the transformers for that change.

Set `acpOptions.loadReplayQuietPeriodMs` for an agent that streams history after its `session/load`
response. Paseo publishes the session as ready once that interval passes without a history update.
Non-history state and metadata updates (such as commands, configuration, mode, usage, and session
info) do not extend the wait.

Set `acpOptions.autoAcceptMode` to offer an unattended mode backed by a specific native mode.
The adapter selects an unambiguous ACP `allow_once` action without opening a Paseo approval.
Set `default: true` to make this the default for new sessions. The adapter requires an idle
session without pending approvals before it switches to or from this mode.

Set `acpOptions.includeToolCall` for an agent that sends tool calls on the session's stream that
are not the session's own, such as a subagent's calls relayed to ask for approval. Paseo asks the
predicate once per call, on its first update. An excluded call still gets its approval prompt, with
the input from its earlier updates, but adds no timeline row, does not split the streamed reply,
and does not keep the turn open.

Set `acpOptions.perModelThinkingOptions` for an agent that lists `thought_level` choices only for
the selected model. Catalog discovery selects each model in turn and gives it the thinking options
the agent lists for it. A model without a `thought_level` option gets no thinking picker.

Use `createSessionObserver` on an `AcpTransformer` to publish custom provider subsessions
(`session.subsession`) or companion timeline updates alongside an ACP session. The ACP adapter
always offers `session.subsession` and `session.subsession.lifecycle` on connections, and passes
the Paseo session ID, native ACP session ID, launch and wrap configuration, history mode (`replay`
only when an existing native session was loaded), and `emit` to each observer, calling
`onToolCall`, `onTurnEnd`, `onReady` (awaited after any history replay settles and before
`session.ready`), and `onClose`. Observer hook errors are isolated and logged so they never affect
the parent session. `onNotification` receives a notification after `onToolCall` has run for every
session update the agent sent before it.

To render another session's tool calls in an observer, make a presenter for it with
`context.toolCallPresenter(sessionId)`, using the ID you opened that session as. Pass each raw
`tool_call` or `tool_call_update` to `presenter.present(update)` and emit the returned `items` on
that session. Paseo merges the updates and applies your `includeToolCall`, `toolCall`, and
`toolCallTimeline` as it does for the parent. The result also carries the merged `call`, and is
`undefined` for other updates. Make one presenter per session.

## Test and publish

Test the provider against the real agent, not only mocked frames:

1. install the plugin as a directory source;
2. confirm its SVG, models, modes, and option controls appear;
3. create a session and complete a real prompt;
4. exercise permissions, steering, cancellation, persistence, and replay when supported;
5. render every custom timeline item on desktop and mobile-width layouts;
6. reload and remove the plugin while a session is active and confirm the session terminates.

Follow [Publishing plugins](/docs/plugins/publishing) to distribute the provider through npm or Git.
Keep agent compatibility and releases in the plugin project.

See the [Plugin API reference](/docs/reference/plugins#providers) for the exact runtime and SVG
rules.
