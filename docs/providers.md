# Providers

Write new providers as [plugins](../public-docs/plugins/providers.md). The adapters under `packages/server/src/server/agent/providers/` are existing integrations.

## Core and plugin

- A plugin owns the CLI transport, session state, catalog and capabilities. It needs no core manifest entry, factory or app icon map.
- The daemon owns executable resolution and applies the configured `command` and `env`.
- Keep vendor RPCs and SDK types inside the provider. Callers never learn which adapter they got.

## Turn lifecycle

- Close every loading timeline row before the turn's terminal event. A vendor can end a turn without completing its own items.
- A provider that accepts steering must discard unread steers on interrupt, or one of them resumes the stopped turn.
- A failed steer has an unknown outcome. Surface the error. Do not interrupt or retry.
- `AgentManager` serializes option, model, thinking and mode changes. Providers add no queue of their own.
- Never dedupe the transcript by text, or invent an ID that the provider owns.

## Cancellation

Some providers cancel a whole session, not one turn. A cancel still in flight then kills the next run. Own the stop boundary inside the provider.

- Track the cancel on the session, and let it outlive the stop that issued it.
- Hold the daemon's new prompts until the cancel settles. Leave permission and question answers outside that gate, or an auto-approve deadlocks the stop.
- If the cancel fails, refuse new runs. Nothing proved that the old one stopped.

## Tool policy

Never refuse an agent because its provider cannot take the tool policy. `AgentManager` answers the permission requests. A native hint to the provider only adds approvals. Narrowing what the provider offers belongs to `providerOptions`.

## Catalog

- A draft metadata lookup must not create a provider session. It shows up as an empty session in import history.
- A catalog failure never erases or replaces the user's saved provider or model.

## Harness-managed voice

Hang up the call independently of the coding turn. A client can disconnect before the offer is answered, so bind the stop operation before sending the offer. Codex acknowledges the request and returns SDP separately. Oh My Pi returns both in `live_connect`.

The [ACP live voice proposal](https://github.com/agentclientprotocol/agent-client-protocol/pull/2995) defers WebRTC. Its message IDs and transcript updates can share the call lifecycle. A harness-local WebSocket may be unreachable from a remote client, so a streaming audio adapter needs a reachable endpoint or a daemon relay.

## Processes

Record every helper process that can outlive a session in the managed-process registry, as soon as you spawn it. Cleanup starts from those records. Never sweep by process name.

## Installation and updates

An update runs the vendor's own command. Paseo adds no release lookup, verification or rollback. An update does exactly what the same command does in a terminal.

Never run a real updater in development, because it replaces your CLI. Use fake executables.

## Fixtures

Capture Pi extension fixtures from the real extension. Record the package, version, source commit, Pi version and capture date.
