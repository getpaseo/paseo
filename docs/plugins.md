# Plugins

The author contract lives in the [plugin API reference](../public-docs/reference/plugins.md). This page holds the rules for changing the plugin host.

Plugins are trusted, unsandboxed code. Server code runs with the daemon user's access, and client code runs inside the app. Never enable plugins for a user without their explicit permission.

## Ownership

The host owns the workflow. The plugin owns its contribution.

- Layout and router mechanics never enter SDK types. Expose behavior through a facade over the module that owns it.
- To add a composer or New workspace capability, extend the owning model. Never branch on the kind of composer in the host.
- Built-in and plugin file panels share one path for reading, watching and writing. Fix it there. Do not add a host-side loading gate for one panel.

## SDK import boundaries

Classify every SDK export as shared, server or client before you add it.

- The package root is shared: plain data, Zod schemas and functions that run in both runtimes.
- Server entry points live under `server/`. Client entry points live under `client/`. Neither side imports the other.
- A type-only import is still a dependency. Shared types cannot refer to React, hooks, Node APIs or server contexts.
- Re-exports follow the same rules. Tree shaking does not create a boundary.
- React and client hooks are never reachable from the root or a server entry. Node and platform code is never reachable from the root.
- A forbidden import fails compilation. Never replace it with an empty stub.

When an author-facing import changes, update the public reference, migration guide, scaffold and examples. Keep the package export map and the host-provided module maps consistent.

## Lifecycle

- Emit hooks from the module that owns the operation, never from a client subscription.
- History replay must not fire live hooks.
- Never await a notification inside an agent mutation. The handler can prompt that agent or answer its permission, which deadlocks.
- The same applies inside an agent's lifecycle lane. An `agent.open.before` hook that awaits a write to the agent being opened waits on itself.

## Built-in plugins

A built-in can import only host modules and Node built-ins. It ships outside the desktop app archive, where no npm dependency resolves. The dist build test cannot catch this, because it resolves through the repository's `node_modules`.

## Provider protocol

Both sides ignore fields and event kinds they do not know. An input the provider must act on therefore needs a connection capability.

## Local plugin extensions

- Plugin overlays and image previews mount at the app root. The host supplies safe-area insets and chunked file reads. See the [host UI contract](../public-docs/reference/plugins.md#host-ui).
- The agent launch journal binds a launch to a device and a draft. Emptying text keeps the binding. Closing the draft tab before submission discards it.
- Settings handles serialize updates. Secrets stay in the server-side `_secrets.json` file. The presence API uses the daemon's client activity policy.
- Forge providers register per host. See [forge providers](forge-providers.md).
