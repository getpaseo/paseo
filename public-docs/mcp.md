---
title: MCP server
description: Configure built-in Paseo agent tools, provider tool policies, and the external HTTP MCP server with Bearer tokens, OAuth 2.1, and isolated tunnels.
nav: MCP server
order: 33
category: Automate
---

# MCP server

Paseo exposes its automation surface in two places: built-in Paseo tools for agents running inside Paseo, and an optional external HTTP MCP server for clients outside Paseo. Use the [MCP tools reference](/docs/reference/mcp) for every tool name, scope, parameter, and permission requirement.

## Built-in Paseo tools

Agents launched by Paseo receive Paseo's built-in tool catalog automatically (`daemon.tools.enabled: true` by default). The catalog includes 71 built-in tools across four groups, plus any tools registered by installed plugins.

| Setting                              | Default | Tools included                                                                                                                          |
| ------------------------------------ | ------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `daemon.tools.enabled`               | `true`  | Master switch for built-in Paseo tools and plugin tools in Paseo-launched agents.                                                       |
| `daemon.tools.groups.orchestration`  | `true`  | Hosts, providers, profiles, [workspaces](/docs/reference/mcp#workspaces), [agents](/docs/reference/mcp#agents), scripts, and terminals. |
| `daemon.tools.groups.schedules`      | `true`  | [Schedules and heartbeats](/docs/reference/mcp#schedules-and-heartbeats).                                                               |
| `daemon.tools.groups.changeRequests` | `true`  | Pull request and merge request watches.                                                                                                 |
| `daemon.tools.groups.browser`        | `false` | [Browser tools](/docs/reference/mcp#browser-tools) (requires [browser automation](/docs/browser)).                                      |

Manage these toggles in **Settings → Host → Tools & prompts** under **Enable tools**, or under `daemon.tools` in [`config.json`](/docs/reference/configuration#configjson). If `daemon.tools` is absent, Paseo reads the older `daemon.mcp.injectIntoAgents` and `daemon.browserTools.enabled` settings. Start a new agent or reload an existing agent after changing tool settings.

Paseo delivers built-in tools natively in-process for Claude, Pi, OpenCode, and Oh My Pi. Other providers connect over the daemon's internal HTTP endpoint (`/_internal/mcp/agents`) authenticated with a per-agent 256-bit capability token. Because Claude receives built-in tools in-process through the Claude Agent SDK, built-in tools work on older Claude Code binaries without extra configuration. External HTTP or stdio MCP servers injected by Paseo (such as custom or plugin MCP servers) require Claude Code `2.1.326` or later. On older binaries, Paseo skips those external servers with a session warning while keeping built-in tools and `.mcp.json` active.

Workspaces decide where work runs, and parentage decides who owns it:

- An agent calling `create_agent` without `workspaceId` launches a subagent in its own workspace.
- Passing `workspaceId` places that subagent in another workspace without detaching it from its parent.
- An external MCP caller without `workspaceId` gets a new local workspace.

## Limit Paseo tools by provider

Use `agents.providers.<id>.paseoTools` when different provider configurations should receive different subsets of the built-in tool catalog. Keep `daemon.tools.enabled` set to `true`, then attach `paseoTools` to the exact provider IDs you launch:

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

Run `paseo reload` after editing [`config.json`](/docs/reference/configuration#configjson), then start a new agent or reload an existing agent. Running sessions keep the catalog they received at launch.

- Omitting `paseoTools` exposes the full enabled catalog.
- Setting `enabled: false` removes built-in Paseo tools for that provider ID.
- Listing exact tool IDs in `disabledTools` hides only those tools.
- Custom provider definitions do not inherit `paseoTools` through `extends`. Configure each custom provider ID separately.
- An agent can narrow its provider's policy with its own `paseoTools`, set at creation, for example by a plugin's [`agent.create.before`](/docs/reference/plugins#agentcreatebefore) hook. Either policy can remove the catalog, and their `disabledTools` add up, so an agent never gets a tool its provider hides.
- Browser tools still require `daemon.tools.groups.browser: true` and a connected browser host. The voice-only `speak` tool is separate from this policy.

This setting limits the tool catalog presented to an agent. It is not a security boundary for an agent that can access the host through a shell.

## External MCP server

The external MCP server exposes Paseo's top-level tools over stateless JSON-RPC HTTP so clients outside Paseo (such as Claude, ChatGPT, Claude Code, Codex, Cursor, or custom scripts) can read state and orchestrate agents. It is off by default (`daemon.mcpServer.enabled: false`).

When enabled, the server mounts `POST /mcp` on the daemon's HTTP address (`http://127.0.0.1:6767/mcp` by default, with `/mcp/agents` aliased to `/mcp` on the daemon port for older client configurations). Non-`POST` requests return `405`. Requests to `/mcp` carrying a browser `Origin` header are rejected with `403` even when authentication is off, so web pages cannot call the endpoint.

The external server exposes up to 40 top-level tools filtered strictly by caller permissions. It does not depend on `daemon.tools.enabled` and never exposes agent-only tools such as `browser_*`, heartbeats, durable agent subscriptions, `speak`, or plugin tools.

There is no `paseo mcp` CLI command. Configure the external server in **Settings → Host → MCP Server**, or edit `daemon.mcpServer` in [`config.json`](/docs/reference/configuration#configjson) and run `paseo reload`.

### Isolated ephemeral tunnel and custom URL

Every active URL shown under **URLs** in **Settings → Host → MCP Server** works at the same time:

- **Local and network addresses:** served directly on the daemon's `daemon.listen` address.
- **Tunnel:** select **Add tunnel** and pick a tunnel provider to publish an HTTPS URL for cloud clients. Enabling a tunnel requires **Bearer tokens** or **OAuth** to be on. Paseo starts a dedicated loopback HTTP server on `127.0.0.1:0` (an OS-assigned ephemeral port) exposing only `/mcp` and OAuth routes. Every other path returns `404`, so the web UI, `/ws`, `/api/*`, and `/_internal/*` are never exposed through the tunnel. Ephemeral tunnel URLs change when restarted, so cloud clients must reconnect after a tunnel restart.
- **Custom URL:** set `daemon.mcpServer.publicUrl` (must use `https`, or `http` for loopback) when forwarding through your own reverse proxy. Add the proxy's hostname to `daemon.hostnames` in `config.json` so DNS-rebinding checks permit it.

### Authentication

`daemon.mcpServer.auth` provides two independent authentication switches:

- **Bearer tokens** (`daemon.mcpServer.auth.bearerTokens`, default `true`): clients send `Authorization: Bearer <token>`. Tokens use the `pmcp_...` format, are displayed once when created, and are stored only as SHA-256 hashes in `$PASEO_HOME/paseo.db`. Revoking a token ends its access on the next request.
- **OAuth 2.1 with PKCE (`S256`)** (`daemon.mcpServer.auth.oauth`, default `false`): exposes OAuth discovery metadata at `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server` and stateless RFC 7591 dynamic client registration at `POST /oauth/register`. When a client opens `/oauth/authorize`, the browser displays a 6-digit verification code (`ddd-ddd`, pending for 3 minutes) that the owner matches and approves in any connected Paseo client under **Waiting for approval**. Alternatively, generate a single-use 10-character approval code (`XXXXX-XXXXX`, 10-minute TTL) from **OAuth → Create approval code** and enter it on the browser sign-in page. Token exchange issues a non-expiring Bearer token with no refresh tokens. Revoke the sign-in to end access.
- **Default access** (`daemon.mcpServer.auth.defaultPermissions`): applies only when both `bearerTokens` and `oauth` are `false`, and starts empty (exposing no tools). Presented tokens are ignored in this mode, and tunnels cannot run while both switches are off.

When either `bearerTokens` or `oauth` is on, missing, unknown, or revoked tokens return `401` and never fall back to `defaultPermissions`. A daemon stores at most 200 credentials across Bearer tokens and OAuth sign-ins combined. Turning a switch off keeps its saved credentials so they work again if you re-enable that switch.

### Access presets

Tokens, OAuth approvals, and approval codes store explicit [daemon permissions](/docs/server/access-and-permissions) expanded at creation time, so updating a preset later never widens existing credentials.

| Preset      | Key           | Permissions granted                          | Tools exposed |
| ----------- | ------------- | -------------------------------------------- | ------------- |
| Read-only   | `read`        | `daemon.read`, `workspace.read`              | 14            |
| Orchestrate | `orchestrate` | Adds `workspace.write`                       | 27            |
| Full        | `full`        | Adds `workspace.manage`, `automation.manage` | 40            |

### Connect a client

1. Open **Settings → Host → MCP Server** and turn on **Enable MCP Server**.
2. Choose **Connect a client** and pick your app. When **Bearer tokens** is on for local apps, the guide creates a token and inserts it into the setup snippet.

Supported setup guides include:

- **Cloud clients (OAuth, require a tunnel or Custom URL):** Claude, ChatGPT, Poke, and Grok Bot.
- **Local clients (Bearer token or OAuth):** Claude Code, Codex, Cursor, OpenClaw, Hermes Agent, and Other MCP client.

For Claude Code with a Bearer token:

```bash
claude mcp add --transport http paseo http://127.0.0.1:6767/mcp --header 'Authorization: Bearer <token>'
```

For Codex, store the token in an environment variable so it stays out of `config.toml` (also add `PASEO_MCP_TOKEN` to your shell profile):

```bash
export PASEO_MCP_TOKEN='<token>'
codex mcp add paseo --url http://127.0.0.1:6767/mcp --bearer-token-env-var PASEO_MCP_TOKEN
```
