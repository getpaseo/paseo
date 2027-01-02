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

Tool-free agents (`toolPolicy: { preapproved: [], toolFree: true }`) are a third contract, and
providers fail closed by default. A provider supports them only through
`assertToolFreeLaunchable` on its `ProviderContract` in
`packages/server/src/server/agent/provider-registry.ts`, and only when it can prove that nothing
but the model sees a prompt, for as long as the model works on it. No built-in provider does
today.

The Claude adapter has the checks (`providers/claude/tool-free.ts`): it launches with no tool
sources and only the composer flags, and before each prompt it asks Claude Code for its MCP
servers, context usage and hook listing, refusing on any tool, MCP server or listed hook that can
run (rows the policy marks disabled are ignored), on a managed hook count other than 0, on a
policy that hides or cannot read managed hooks, or on a CLI that cannot answer. It refuses prompts
whose last content block, as sent, starts with `/`, binds the prompt to the process it checked,
and retires a process that fails. Claude stays unsupported anyway: Claude Code applies managed
policy changes, hooks included, while a session runs, and its `ConfigChange` gate ignores a block
for `policy_settings`. The listing is a snapshot, so no check can keep a managed hook that appears
later from seeing the prompt. A system prompt, a permission mode, a deny hook, or cancelling a
tool call after the model asked for it does not count either, because each leaves a tool or hook
that can still reach the prompt. Codex and OpenCode keep their tool registries in a user-installed
server Paseo cannot query that way.

The daemon owns the rest of the contract in `tool-free.ts`: no Paseo MCP server or native tools;
a launch refused when a plugin hook attaches MCP servers or tools; options patches judged by the
provider contract before they apply; a create request that carries no prompt, attachments,
images or output schema, since naming helpers read those before the agent runs; no tool-free
first agent on workspace creation or Hub executions; and the mode fixed at creation across
reloads and resumes.

Clients gate on `server_info.features.toolFreeAgents` and never send the policy to a host without
it, then send the prompt only after the created agent reports `toolFree: true`. A provider that
can run them reports `supportsToolFree: true` in the provider snapshot, and the field is omitted
otherwise; the daemon enforces support regardless, and no provider reports
`supportsToolFree: true` today. Older hosts can discard unknown policy fields. Do not downgrade a host that stores tool-free agents.

## Processes

Record every helper process that can outlive a session in the managed-process registry, as soon as you spawn it. Cleanup starts from those records. Never sweep by process name.

## Installation and updates

An update runs the vendor's own command. Paseo adds no release lookup, verification or rollback. An update does exactly what the same command does in a terminal.

Never run a real updater in development, because it replaces your CLI. Use fake executables.

## Fixtures

Capture Pi extension fixtures from the real extension. Record the package, version, source commit, Pi version and capture date.
